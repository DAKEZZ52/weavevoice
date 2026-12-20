# -*- coding: utf-8 -*-
"""基础包 ONNX RVC 推理（不依赖 torch）：ContentVec ONNX + 生成器 ONNX + faiss 检索索引 + librosa F0。

参数：
  --model-onnx <model.onnx> --contentvec-onnx <contentvec.onnx> --input <vocals.wav> --output <out.wav>
  --index <xxx.index> --index-rate 0..1 --index-k 8 --protect 0..0.5 --pitch 半音 --sid 0 --f0-method pyin|yin
  --version v1|v2（可选，默认按 contentvec 输出维度推断） --sample-rate（可选，默认从模型元数据/签名推断）
输出一行 JSON（stdout）：{ok, out, sample_rate, duration, engine:'onnx', index_used, index_k, index_rate, protect, warnings[]}
"""
import argparse
import json
import os
import sys
import time
import warnings

warnings.filterwarnings('ignore')


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--model-onnx', required=True)
    ap.add_argument('--contentvec-onnx', default='')
    ap.add_argument('--input', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--index', default='')
    ap.add_argument('--index-rate', type=float, default=0.75)
    ap.add_argument('--index-k', type=int, default=8)
    ap.add_argument('--protect', type=float, default=0.33)
    ap.add_argument('--pitch', type=int, default=0)
    ap.add_argument('--sid', type=int, default=0)
    ap.add_argument('--f0-method', choices=['harvest', 'dio', 'pyin', 'yin'], default='harvest')
    ap.add_argument('--version', choices=['v1', 'v2'], default='')
    ap.add_argument('--sample-rate', type=int, default=0)
    ap.add_argument('--meta', default='')
    ap.add_argument('--seed', type=int, default=-1, help='随机种子；<0 时由输入文件 hash + 参数派生稳定值')
    ap.add_argument('--noise', choices=['seeded', 'zero'], default='seeded', help='带 rnd 输入的生成器：seeded=按 seed 喂噪声；zero=零噪声')
    args = ap.parse_args()

    t0 = time.time()
    wns = []
    # 稳定 seed：输入文件 hash + 关键参数（同一输入+参数两次推理一致）
    import hashlib
    try:
        hseed = hashlib.sha1()
        with open(args.input, 'rb') as _hf:
            while True:
                _b = _hf.read(1 << 20)
                if not _b:
                    break
                hseed.update(_b)
        hseed.update(('|' + str(args.pitch) + '|' + str(args.index_rate) + '|' + str(args.index_k) + '|' + str(args.protect) + '|' + str(args.sid)).encode('utf-8'))
        seed = int(args.seed) if args.seed >= 0 else int(hseed.hexdigest()[:8], 16)
    except Exception:
        seed = 0
    try:
        import numpy as np
        import soundfile as sf
        import onnxruntime as ort
        from scipy import signal as sps
        from audio_util import load_audio, f0_pyworld, find_ffmpeg
    except Exception as e:
        emit({'ok': False, 'error': '基础包缺少依赖：' + repr(e)[:200]})
        return
    rng = np.random.default_rng(seed)

    meta = {}
    if args.meta and os.path.isfile(args.meta):
        try:
            meta = json.load(open(args.meta, 'r', encoding='utf-8'))
        except Exception:
            meta = {}

    # ---- 定位 ContentVec ----
    contentvec = args.contentvec_onnx or meta.get('contentvec_onnx') or ''
    if not contentvec or not os.path.isfile(contentvec):
        # 常见默认位置：onnx 目录下 contentvec-768.onnx / contentvec-256.onnx
        base_dir = os.path.dirname(os.path.abspath(args.model_onnx))
        cands = [os.path.join(base_dir, 'contentvec-768.onnx'), os.path.join(base_dir, 'contentvec-256.onnx'),
                 os.path.join(base_dir, 'contentvec.onnx')]
        for c in cands:
            if os.path.isfile(c):
                contentvec = c
                break
    if not contentvec or not os.path.isfile(contentvec):
        emit({'ok': False, 'error': '缺少 ContentVec ONNX（--contentvec-onnx 或同目录 contentvec-768.onnx）'})
        return

    # ---- 加载模型 ----
    try:
        providers = ['CPUExecutionProvider']
        try:
            avail = ort.get_available_providers()
            if 'CUDAExecutionProvider' in avail:
                providers = ['CUDAExecutionProvider', 'CPUExecutionProvider']
        except Exception:
            pass
        so = ort.SessionOptions()
        so.log_severity_level = 3
        gen = ort.InferenceSession(args.model_onnx, so, providers=providers)
        cv = ort.InferenceSession(contentvec, so, providers=providers)
    except Exception as e:
        emit({'ok': False, 'error': '加载 ONNX 模型失败：' + repr(e)[:250]})
        return

    gen_inputs = {i.name: i for i in gen.get_inputs()}
    cv_in = cv.get_inputs()[0].name
    cv_out_name = cv.get_outputs()[0].name

    def run_cv(wav):
        out = cv.run([cv_out_name], {cv_in: wav.astype(np.float32)[None, :]})[0]
        f = np.asarray(out, dtype=np.float32)
        if f.ndim != 3:
            raise RuntimeError('ContentVec 输出形状异常：%s' % (f.shape,))
        return f

    # 维度 / 版本推断
    probe = run_cv(np.zeros(1600, dtype=np.float32))
    dim = int(probe.shape[2])
    version = args.version or ('v1' if dim == 256 else 'v2')
    sr = int(args.sample_rate or meta.get('sample_rate') or meta.get('sr') or 0)
    if not sr:
        # 从生成器输出签名/元数据无法直接得 sr；RVC 常见 40k/48k → 尝试从文件名猜
        base = os.path.basename(args.model_onnx).lower()
        sr = 40000 if ('40k' in base or '40000' in base) else 48000
    if_f0 = 'pitch' in gen_inputs and 'pitchf' in gen_inputs
    has_rnd = ('rnd' in gen_inputs) or ('noise' in gen_inputs)
    rnd_name = 'rnd' if 'rnd' in gen_inputs else ('noise' if 'noise' in gen_inputs else '')

    # ---- 读取输入音频（16k mono，soundfile + scipy 重采样，ffmpeg 兜底；不依赖 librosa）----
    try:
        y = load_audio(args.input, 16000, mono=True, ffmpeg=find_ffmpeg(''))
    except Exception as e:
        emit({'ok': False, 'error': '读取音频失败：' + repr(e)[:200]})
        return
    if y is None or y.size < 3200:
        emit({'ok': False, 'error': '输入音频太短'})
        return
    y = np.asarray(y, dtype=np.float32)
    mx = float(np.abs(y).max() / 0.95) if y.size else 0.0
    if mx > 1.0:
        y = y / mx

    # ---- 索引 ----
    idx = None
    idx_vecs = None
    idx_rate = max(0.0, min(1.0, float(args.index_rate)))
    idx_k = max(1, int(args.index_k))
    if args.index and os.path.isfile(args.index) and idx_rate > 0:
        try:
            import faiss
            try:
                idx = faiss.read_index(args.index)
            except Exception:
                # faiss Windows 对中文路径不友好：复制到 ASCII 临时文件再读
                import tempfile, shutil
                tmp_idx = os.path.join(tempfile.gettempdir(), 'wv_read_' + str(abs(hash(args.index)) & 0xfffffff) + '.index')
                shutil.copyfile(args.index, tmp_idx)
                idx = faiss.read_index(tmp_idx)
                try:
                    os.remove(tmp_idx)
                except Exception:
                    pass
            if int(idx.d) != dim:
                wns.append('索引维度 %d 与模型特征维度 %d 不匹配，已跳过检索' % (int(idx.d), dim))
                idx = None
            else:
                idx_vecs = idx.reconstruct_n(0, idx.ntotal)
                if int(idx.ntotal) == 0:
                    wns.append('索引为空，已跳过检索')
                    idx = None
        except Exception as e:
            wns.append('索引加载失败，已跳过检索：' + str(e)[:100])
            idx = None
    index_used = idx is not None

    # ---- 常量（与 RVC Pipeline 一致）----
    window = 160
    x_pad, x_query, x_center, x_max = 3, 10, 60, 65
    t_pad = 16000 * x_pad
    t_pad_tgt = sr * x_pad
    t_pad2 = t_pad * 2
    t_query = 16000 * x_query
    t_center = 16000 * x_center
    t_max = 16000 * x_max

    # 高通滤波（与 RVC pipeline 相同）
    try:
        bh, ah = sps.butter(N=5, Wn=48, btype='high', fs=16000)
        y = sps.filtfilt(bh, ah, y).astype(np.float32)
    except Exception:
        pass

    def f0_of(x_audio, p_len):
        f0_min, f0_max = 50.0, 1100.0
        f0_mel_min = 1127.0 * np.log(1.0 + f0_min / 700.0)
        f0_mel_max = 1127.0 * np.log(1.0 + f0_max / 700.0)
        method = 'harvest' if args.f0_method == 'harvest' else 'dio'
        f0 = f0_pyworld(x_audio, 16000, f0_min, f0_max, method=method, frame_period_ms=10.0)
        f0 = np.asarray(f0, dtype=np.float64)
        f0 = np.nan_to_num(f0, nan=0.0, posinf=0.0, neginf=0.0)
        if len(f0) < p_len:
            pad_size = (p_len - len(f0) + 1) // 2
            f0 = np.pad(f0, [[max(0, pad_size), max(0, p_len - len(f0) - pad_size)]], mode='constant')
        elif len(f0) > p_len:
            f0 = f0[:p_len]
        try:
            uv = f0 == 0
            if np.any(~uv) and np.any(uv):
                f0[uv] = np.interp(np.where(uv)[0], np.where(~uv)[0], f0[~uv])
        except Exception:
            pass
        f0 = f0 * (2.0 ** (float(args.pitch) / 12.0))
        f0bak = f0.copy()
        f0_mel = 1127.0 * np.log(1.0 + f0 / 700.0)
        f0_mel[f0_mel > 0] = (f0_mel[f0_mel > 0] - f0_mel_min) * 254.0 / (f0_mel_max - f0_mel_min) + 1.0
        f0_mel[f0_mel <= 1] = 1.0
        f0_mel[f0_mel > 255] = 255.0
        return np.rint(f0_mel).astype(np.int32), f0bak.astype(np.float32)

    protect = max(0.0, min(0.5, float(args.protect)))

    def synth_window(audio_win, pitch_s, pitchf_s):
        feats = run_cv(audio_win)
        feats0 = feats.copy() if protect < 0.5 else None
        if idx is not None and idx_rate != 0:
            try:
                k = max(1, min(idx_k, int(idx.ntotal)))
                npy = feats[0].astype(np.float32)
                if not np.all(np.isfinite(npy)):
                    npy = np.nan_to_num(npy, nan=0.0, posinf=0.0, neginf=0.0)
                score, ix = idx.search(npy, k)
                w = np.square(1.0 / np.maximum(np.abs(score), 1e-6))
                w = w / np.maximum(w.sum(axis=1, keepdims=True), 1e-12)
                repl = np.sum(idx_vecs[ix].astype(np.float32) * np.expand_dims(w, axis=2), axis=1)
                feats = (repl[None, :, :].astype(np.float32) * idx_rate + (1.0 - idx_rate) * feats).astype(np.float32)
            except Exception as e:
                wns.append('索引检索异常，本窗跳过：' + str(e)[:80])
        feats = np.repeat(feats, 2, axis=1)
        if feats0 is not None:
            feats0 = np.repeat(feats0, 2, axis=1)
        p_len = len(audio_win) // window
        if feats.shape[1] < p_len:
            p_len = int(feats.shape[1])
        pitch = pitch_s[:p_len]
        pitchf = pitchf_s[:p_len]
        feats = feats[:, :p_len, :]
        if protect < 0.5 and feats0 is not None:
            pf = np.where(pitchf < 1, protect, 1.0).astype(np.float32)[None, :, None]
            feats = feats * pf + feats0[:, :p_len, :] * (1.0 - pf)
        # 生成器按固定帧数（导出时的 frames）分块推理，块间 40ms 交叉淡入淡出
        gshape = gen_inputs['phone'].shape
        F = int(gshape[1]) if len(gshape) > 1 and isinstance(gshape[1], int) and gshape[1] > 0 else p_len
        hop = max(1, sr // 100)
        ov = min(4, max(0, F // 4)) * hop
        step = max(1, F - (ov // hop if hop else 0))
        acc = np.zeros(p_len * hop + ov * 2, dtype=np.float32)
        s = 0
        while s < p_len:
            blen = min(F, p_len - s)
            fb = feats[:, s:s + blen, :]
            pb = pitch[s:s + blen] if pitch is not None else None
            pfb = pitchf[s:s + blen] if pitchf is not None else None
            if blen < F:
                fb = np.pad(fb, ((0, 0), (0, F - blen), (0, 0)))
                if pb is not None:
                    pb = np.pad(pb, (0, F - blen), constant_values=1)
                if pfb is not None:
                    pfb = np.pad(pfb, (0, F - blen))
            feeds = {}
            feeds[gen_inputs['phone'].name] = fb.astype(np.float32)
            if has_rnd:
                rshape = gen_inputs[rnd_name].shape
                rch = int(rshape[1]) if len(rshape) > 2 and isinstance(rshape[1], int) else 192
                if args.noise == 'zero':
                    feeds[gen_inputs[rnd_name].name] = np.zeros((1, rch, F), dtype=np.float32)
                else:
                    feeds[gen_inputs[rnd_name].name] = rng.standard_normal(size=(1, rch, F)).astype(np.float32)
            feeds[gen_inputs['phone_lengths'].name] = np.array([F], dtype=np.int64)
            feeds[gen_inputs['ds'].name] = np.array([int(args.sid)], dtype=np.int64)
            if if_f0:
                feeds[gen_inputs['pitch'].name] = pb[None, :].astype(np.int64)
                feeds[gen_inputs['pitchf'].name] = pfb[None, :].astype(np.float32)
            out = np.asarray(gen.run(None, feeds)[0], dtype=np.float32)[0, 0]
            seg = out[: blen * hop].copy()
            if s > 0 and ov > 0:
                seg[:min(ov, len(seg))] *= np.linspace(0.0, 1.0, min(ov, len(seg)), dtype=np.float32)
            if s + blen < p_len and ov > 0 and len(seg) > ov:
                seg[-ov:] *= np.linspace(1.0, 0.0, ov, dtype=np.float32)
            acc[s * hop: s * hop + len(seg)] += seg
            s += step
        return acc[: p_len * hop]

    # ---- 分窗（与 RVC pipeline 一致）----
    audio_pad_small = np.pad(y, (window // 2, window // 2), mode='reflect')
    opt_ts = []
    try:
        if audio_pad_small.shape[0] > t_max:
            audio_sum = np.zeros_like(y, dtype=np.float32)
            for i in range(window):
                seg = audio_pad_small[i:i + len(y)]
                audio_sum += np.abs(seg[:len(y)])
            for t in range(t_center, len(y), t_center):
                lo, hi = t - t_query, t + t_query
                if lo < 0 or hi > len(audio_sum):
                    continue
                opt_ts.append(int(t - t_query + np.where(audio_sum[lo:hi] == audio_sum[lo:hi].min())[0][0]))
    except Exception:
        opt_ts = []

    audio_pad = np.pad(y, (t_pad, t_pad), mode='reflect').astype(np.float32)
    p_len_all = audio_pad.shape[0] // window
    pitch_all, pitchf_all = None, None
    if if_f0:
        pitch_all, pitchf_all = f0_of(audio_pad, p_len_all)
        pitch_all = pitch_all[:p_len_all]
        pitchf_all = pitchf_all[:p_len_all]

    audio_opt = []

    def do_window(s_idx, e_idx, t_off):
        # audio slice [s_idx : e_idx]，pitch 从 t_off 开始
        win = audio_pad[s_idx:e_idx]
        if if_f0:
            ps = pitch_all[t_off:]
            pf = pitchf_all[t_off:]
        else:
            ps = pf = None
        a = synth_window(win, ps, pf)
        return a[t_pad_tgt:-t_pad_tgt] if len(a) > 2 * t_pad_tgt else a

    s = 0
    t = None
    try:
        for t in opt_ts:
            t = int(t // window * window)
            audio_opt.append(do_window(s, t + t_pad2 + window, s // window))
            s = t
        audio_opt.append(do_window(s, len(audio_pad), s // window))
    except Exception as e:
        emit({'ok': False, 'error': 'ONNX 推理失败：' + repr(e)[:250], 'warnings': wns})
        return
    audio1 = np.concatenate(audio_opt).astype(np.float32) if audio_opt else np.zeros(1, dtype=np.float32)
    if audio1.size == 0:
        emit({'ok': False, 'error': 'ONNX 推理输出为空', 'warnings': wns})
        return
    # int16 写入
    try:
        audio_max = float(np.abs(audio1).max()) / 0.99 if audio1.size else 0.0
        max_int16 = 32768.0
        if audio_max > 1:
            max_int16 = max_int16 / audio_max
        pcm = np.clip(audio1 * max_int16, -32768, 32767).astype(np.int16)
        os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
        sf.write(args.output, pcm, sr, subtype='PCM_16')
    except Exception as e:
        emit({'ok': False, 'error': '写出音频失败：' + repr(e)[:200], 'warnings': wns})
        return
    emit({
        'ok': True, 'out': os.path.abspath(args.output), 'sample_rate': sr, 'duration': round(len(audio1) / sr, 2),
        'engine': 'onnx', 'version': version, 'dim': dim, 'index_used': index_used, 'index_k': idx_k if index_used else 0,
        'index_rate': idx_rate, 'protect': protect, 'pitch': int(args.pitch),
        'elapsed': round(time.time() - t0, 1), 'seed': seed, 'noise': (args.noise if has_rnd else 'zero'), 'deterministic': (not has_rnd) or args.noise == 'zero', 'warnings': wns
    })


if __name__ == '__main__':
    main()
