# -*- coding: utf-8 -*-
"""导出 RVC 生成器 / ContentVec 到 ONNX（需要训练包里的 torch + RVC 代码；导出后的 ONNX 供基础包 onnxruntime 使用）。

参数：
  --rvc <RVC根目录> --model <xxx.pth> --out <model.onnx>
  --contentvec-version v1|v2 --contentvec-out <contentvec.onnx>   （可选，导出 ContentVec/HuBERT ONNX）
  --opset 17
输出一行 JSON：{ok, out, version, sr, sr_tag, if_f0, dim, n_spk, contentvec?}
"""
import argparse
import json
import os
import sys


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--rvc', required=True)
    ap.add_argument('--model', default='')
    ap.add_argument('--out', default='')
    ap.add_argument('--opset', type=int, default=17)
    ap.add_argument('--frames', type=int, default=200)
    ap.add_argument('--stochastic', action='store_true', help='保留随机噪声（默认导出确定性 zero-noise，保证同输入两次推理一致）')
    ap.add_argument('--contentvec-version', choices=['v1', 'v2'], default='')
    ap.add_argument('--contentvec-out', default='')
    args = ap.parse_args()

    rvc = os.path.abspath(args.rvc)
    if not os.path.isdir(os.path.join(rvc, 'infer')):
        emit({'ok': False, 'error': 'RVC 目录无效：' + rvc})
        return
    sys.path.insert(0, rvc)
    os.chdir(rvc)
    try:
        import torch
        from infer.module.models import (
            SynthesizerTrnMs256NSFsid, SynthesizerTrnMs256NSFsid_nono,
            SynthesizerTrnMs768NSFsid, SynthesizerTrnMs768NSFsid_nono,
        )
    except Exception as e:
        emit({'ok': False, 'error': '加载 RVC 代码/torch 失败：' + repr(e)[:200]})
        return

    info = {'ok': True}

    # ---- 导出 RVC 生成器 ----
    if args.model and args.out:
        try:
            ckpt = torch.load(args.model, map_location='cpu')
            config = list(ckpt['config'])
            config[-3] = int(ckpt['weight']['emb_g.weight'].shape[0])
            version = ckpt.get('version', 'v1')
            if_f0 = int(ckpt.get('f0', 1))
            sr = int(config[-1])
            dim = 256 if version == 'v1' else 768
            n_spk = int(config[-3])
            cls = {
                ('v1', 1): SynthesizerTrnMs256NSFsid,
                ('v1', 0): SynthesizerTrnMs256NSFsid_nono,
                ('v2', 1): SynthesizerTrnMs768NSFsid,
                ('v2', 0): SynthesizerTrnMs768NSFsid_nono,
            }[(version, if_f0)]
            try:
                net_g = cls(*config, is_half=False)
            except TypeError:
                net_g = cls(*config)
            net_g.load_state_dict(ckpt['weight'], strict=False)
            net_g.eval()

            CH = int(config[2])  # inter_channels / hidden_channels

            class GenONNX(torch.nn.Module):
                def __init__(self, net, f0, ch):
                    super().__init__()
                    self.net = net
                    self.f0 = int(f0)
                    self.ch = int(ch)

                def forward(self, phone, phone_lengths, pitch, pitchf, ds, rnd):
                    orig = torch.randn_like
                    def _fake(t, *a, **k):
                        if tuple(t.shape) == tuple(rnd.shape):
                            return rnd
                        return torch.zeros_like(t)
                    torch.randn_like = _fake
                    try:
                        if self.f0 == 1:
                            o, _, _ = self.net.infer(phone, phone_lengths, pitch, pitchf, ds)
                        else:
                            o, _, _ = self.net.infer(phone, phone_lengths, ds)
                    finally:
                        torch.randn_like = orig
                    return o

            wrapper = GenONNX(net_g, if_f0, CH).eval()
            T = int(args.frames)
            phone = torch.randn(1, T, dim)
            lengths = torch.tensor([T], dtype=torch.long)
            ds = torch.tensor([0], dtype=torch.long)
            pitch = torch.randint(1, 256, (1, T), dtype=torch.long)
            pitchf = (torch.rand(1, T) * 300 + 60).float()
            rnd = torch.zeros(1, CH, T, dtype=torch.float32)
            inputs = (phone, lengths, pitch, pitchf, ds, rnd) if if_f0 == 1 else (phone, lengths, ds, rnd)
            input_names = ['phone', 'phone_lengths', 'pitch', 'pitchf', 'ds', 'rnd'] if if_f0 == 1 else ['phone', 'phone_lengths', 'ds', 'rnd']
            # RVC 的 Encoder 有基于长度的 reshape，动态 frames 会导出静态残留；这里按固定帧数导出，推理端按帧数分块
            dyn = None
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            orig_randn_like = torch.randn_like
            if not args.stochastic:
                # 把生成器内部的 torch.randn_like 导出为确定性 zero 噪声，保证 ONNX 推理可复现
                torch.randn_like = lambda t, *a, **k: torch.zeros_like(t)
            try:
                with torch.no_grad():
                    try:
                        torch.onnx.export(wrapper, inputs, args.out, input_names=input_names, output_names=['audio'],
                                          opset_version=args.opset, do_constant_folding=True, dynamo=False)
                    except TypeError:
                        torch.onnx.export(wrapper, inputs, args.out, input_names=input_names, output_names=['audio'],
                                          dynamic_axes=dyn, opset_version=args.opset, do_constant_folding=True)
            finally:
                torch.randn_like = orig_randn_like
            # 导出后校验 ONNX 输入签名（phone 维度 / 采样率 / 维度）
            try:
                import onnxruntime as _ort
                _so = _ort.SessionOptions(); _so.log_severity_level = 3
                _sess = _ort.InferenceSession(args.out, _so, providers=['CPUExecutionProvider'])
                _ins = {i.name: i.shape for i in _sess.get_inputs()}
                _phone_shape = _ins.get('phone') or []
                _last = _phone_shape[-1] if len(_phone_shape) else None
                if isinstance(_last, int) and int(_last) != dim:
                    emit({'ok': False, 'error': 'ONNX 输入签名校验失败：phone 特征维度 %s 与模型版本 %s(%d) 不一致' % (_last, version, dim)})
                    return
                if sr not in (32000, 40000, 48000):
                    emit({'ok': False, 'error': '暂不支持的采样率 %d（支持 32k/40k/48k）' % sr})
                    return
                if dim not in (256, 768):
                    emit({'ok': False, 'error': '暂不支持的模型维度 %d（仅 v1 256 / v2 768）' % dim})
                    return
                if 'rnd' not in _ins:
                    emit({'ok': False, 'error': 'ONNX 输入签名校验失败：缺少 rnd 输入'})
                    return
                sig_ok = True
            except Exception as _se:
                emit({'ok': False, 'error': 'ONNX 导出后校验失败：' + repr(_se)[:160]})
                return
            info.update({
                'onnx_inputs': {k: [str(d) for d in v] for k, v in _ins.items()}, 'signature_ok': sig_ok,
                'out': os.path.abspath(args.out), 'format': 'rvc-onnx', 'version': version, 'sr': sr,
                'sr_tag': ('%sk' % (sr // 1000)) if sr % 1000 == 0 else str(sr),
                'sample_rate': sr, 'if_f0': if_f0, 'dim': dim, 'n_spk': n_spk, 'input_names': input_names, 'frames': T, 'stochastic': bool(args.stochastic), 'noise_input': True
            })
        except Exception as e:
            emit({'ok': False, 'error': '导出 RVC ONNX 失败：' + repr(e)[:300]})
            return

    # ---- 导出 ContentVec / HuBERT ----
    if args.contentvec_out:
        try:
            from transformers import HubertModel

            class HubertModelWithFinalProj(HubertModel):
                def __init__(self, config):
                    super().__init__(config)
                    self.final_proj = torch.nn.Linear(config.hidden_size, config.classifier_proj_size)

            hdir = os.path.join(rvc, 'assets', 'hubert_base')
            if not os.path.isfile(os.path.join(hdir, 'config.json')):
                emit({'ok': False, 'error': '缺少 HuBERT 模型：assets/hubert_base'})
                return
            cv = args.contentvec_version or (info.get('version') or 'v2')
            model = HubertModelWithFinalProj.from_pretrained(hdir, local_files_only=True, torch_dtype=torch.float32)
            model.eval()

            class HubertONNX(torch.nn.Module):
                def __init__(self, m, version):
                    super().__init__()
                    self.m = m
                    self.version = version
                    self.fp = getattr(m, 'final_proj', None)

                def forward(self, input_values):
                    if self.version == 'v1':
                        out = self.m(input_values=input_values, attention_mask=None, output_hidden_states=True, return_dict=True)
                        return self.fp(out.hidden_states[9])
                    out = self.m(input_values=input_values, attention_mask=None, output_hidden_states=False, return_dict=True)
                    return out.last_hidden_state

            wrapper = HubertONNX(model, cv).eval()
            x = torch.randn(1, 4000)
            os.makedirs(os.path.dirname(os.path.abspath(args.contentvec_out)), exist_ok=True)
            with torch.no_grad():
                try:
                    torch.onnx.export(wrapper, (x,), args.contentvec_out, input_names=['input_values'], output_names=['features'],
                                      dynamic_axes={'input_values': {0: 'batch', 1: 'samples'}, 'features': {0: 'batch', 1: 'frames'}},
                                      opset_version=args.opset, do_constant_folding=True, dynamo=False)
                except TypeError:
                    torch.onnx.export(wrapper, (x,), args.contentvec_out, input_names=['input_values'], output_names=['features'],
                                      dynamic_axes={'input_values': {0: 'batch', 1: 'samples'}, 'features': {0: 'batch', 1: 'frames'}},
                                      opset_version=args.opset, do_constant_folding=True)
            info['contentvec'] = {'out': os.path.abspath(args.contentvec_out), 'version': cv, 'dim': 256 if cv == 'v1' else 768}
        except Exception as e:
            emit({'ok': False, 'error': '导出 ContentVec ONNX 失败：' + repr(e)[:300], 'out': info.get('out', '')})
            return

    emit(info)


if __name__ == '__main__':
    main()
