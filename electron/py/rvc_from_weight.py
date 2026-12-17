# -*- coding: utf-8 -*-
"""把「最终权重 .pth」（只有 weight/config/info，没有优化器状态检查点）转成 train.train 的 -pg 预训练生成器完整检查点。
用法: python rvc_from_weight.py <final_weight.pth> <out_g_full.pth> <pretrained_v2_dir>
思路：读入已有最终权重（只含推理用 weight 字典），与同采样率的官方底模 f0G{sr}.pth 合并成一个完整
      {"model": state_dict, "iteration": 0, "optimizer": None, "learning_rate": 1e-4}；
      train.train 在没有 logs 检查点时会走 load_pretrained_generator(-pg) 分支，从而“从最终模型继续训练”。
输出一行 JSON（stdout）: {"ok":true,"sr":48000,"f0":1,"version":"v2","keys":..,"updated":..,"out":..}
"""
import sys
import json
import os


def emit(o):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(o, ensure_ascii=False), flush=True)


def main():
    weight_path, out_path, pre_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    import torch

    w = torch.load(weight_path, map_location='cpu', weights_only=False)
    if not isinstance(w, dict):
        emit({'ok': False, 'error': '权重文件格式不对'}); return
    sd = w.get('weight') or w.get('model') or None
    if not sd:
        emit({'ok': False, 'error': '权重文件里没有 model/weight 字段'}); return
    sr = 48000
    raw_sr = w.get('sr')
    if isinstance(raw_sr, str):
        s = raw_sr.strip().lower().replace('hz', '').replace('_', '')
        if s in ('40k', '40000'):
            sr = 40000
        elif s in ('48k', '48000'):
            sr = 48000
        elif s.isdigit():
            sr = int(s)
    elif raw_sr:
        try:
            sr = int(raw_sr)
        except Exception:
            sr = 48000
    if sr not in (40000, 48000):
        sr = 48000
    raw_f0 = w.get('f0')
    try:
        f0 = int(raw_f0) if raw_f0 is not None and str(raw_f0).strip() != '' else 1
    except Exception:
        f0 = 0 if str(raw_f0).lower() in ('false', '0') else 1
    version = str(w.get('version') or 'v2')
    base_path = os.path.join(pre_dir, 'f0G40k.pth' if sr == 40000 else 'f0G48k.pth')
    if not os.path.isfile(base_path):
        emit({'ok': False, 'error': '缺少底模 ' + base_path}); return
    base = torch.load(base_path, map_location='cpu', weights_only=False)
    base_sd = base.get('model', base)
    merged = {k: v for k, v in base_sd.items()}
    updated = 0
    for k, v in sd.items():
        if k in merged and tuple(merged[k].shape) == tuple(v.shape):
            merged[k] = v
            updated += 1
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    torch.save({'model': merged, 'iteration': 0, 'optimizer': None, 'learning_rate': 1e-4}, out_path)
    emit({'ok': True, 'sr': sr, 'f0': f0, 'version': version, 'keys': len(sd), 'updated': updated, 'out': out_path})


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': repr(e)[:300]})
