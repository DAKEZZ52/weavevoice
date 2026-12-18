# -*- coding: utf-8 -*-
"""人声/伴奏分离（基础包 ONNX 版）：UVR MDX-Net（KARA_2，2-stem 伴奏+人声）。
不再依赖 torch / librosa；模型从 payload/onnx 或 --mdx-onnx 读取。
用法: python uvr_separate.py --input song.wav --outdir dir --payload <payload> [--ffmpeg ffmpeg.exe] [--mdx-onnx model.onnx]
输出 stdout JSON 行：{"type":"done","vocal":...,"inst":...} 或 {"type":"error","message":...}
"""
import argparse
import json
import os
import sys
import time
import wave

import numpy as np

N_FFT = 4096
HOP = 1024
DIM_F = 2048
DIM_T = 256
CHANNELS = 2


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def find_model(payload, explicit):
    cands = []
    if explicit:
        cands.append(explicit)
    if os.environ.get('WEAVEVOICE_MDX_ONNX'):
        cands.append(os.environ['WEAVEVOICE_MDX_ONNX'])
    if payload:
        cands += [
            os.path.join(payload, 'onnx', 'mdx-net', 'UVR_MDXNET_KARA_2.onnx'),
            os.path.join(payload, 'onnx', 'UVR_MDXNET_KARA_2.onnx'),
            os.path.join(payload, 'onnx', 'mdx', 'UVR_MDXNET_KARA_2.onnx'),
        ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return ''


def read_audio(path, ffmpeg, target_sr=44100):
    """读音频 -> float32 [T,2] @ target_sr。优先 soundfile，失败用 ffmpeg 解到临时 wav。"""
    import tempfile
    tmp = ''
    errors = []
    data = None
    sr = 0
    try:
        import soundfile as sf
        info = sf.info(path)
        sr = int(info.samplerate)
        x, _ = sf.read(path, dtype='float32', always_2d=True)
        data = x
    except Exception as e:
        errors.append(str(e)[:80])
        if ffmpeg and os.path.isfile(ffmpeg):
            try:
                fd, tmp = tempfile.mkstemp(prefix='wv_sep_', suffix='.wav')
                os.close(fd)
                import subprocess
                r = subprocess.run([ffmpeg, '-v', 'error', '-y', '-i', path, '-ac', '2', '-ar', str(target_sr), '-f', 'wav', tmp], capture_output=True, timeout=180)
                if r.returncode == 0 and os.path.isfile(tmp) and os.path.getsize(tmp) > 44:
                    import soundfile as sf
                    data, sr = sf.read(tmp, dtype='float32', always_2d=True)
                else:
                    errors.append('ffmpeg: ' + r.stderr.decode('utf-8', 'replace')[-120:] if r.stderr else 'ffmpeg decode failed')
            except Exception as e2:
                errors.append(str(e2)[:80])
            finally:
                if tmp and os.path.isfile(tmp):
                    try:
                        os.remove(tmp)
                    except Exception:
                        pass
    if data is None or len(data) == 0:
        raise RuntimeError('无法读取音频（' + '; '.join(errors)[:160] + '）')
    x = np.asarray(data, dtype=np.float32)
    if x.ndim == 1:
        x = np.stack([x, x], axis=1)
    elif x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    elif x.shape[1] > 2:
        x = x[:, :2]
    if sr != target_sr:
        try:
            from scipy.signal import resample_poly
            from math import gcd
            g = gcd(int(sr), int(target_sr))
            x = resample_poly(x, target_sr // g, sr // g, axis=0).astype(np.float32)
        except Exception:
            # 兜底：线性插值
            n = int(round(len(x) * target_sr / float(sr)))
            idx = np.linspace(0, max(0, len(x) - 1), num=max(1, n))
            i0 = np.floor(idx).astype(np.int64)
            i1 = np.minimum(i0 + 1, len(x) - 1)
            w = (idx - i0).astype(np.float32)[:, None]
            x = (x[i0] * (1 - w) + x[i1] * w).astype(np.float32)
        sr = target_sr
    return x, sr


def stft(x):
    """x: [T,2] float32 -> spec complex64 [2, DIM_F, frames]"""
    pad = N_FFT // 2
    win = np.hanning(N_FFT).astype(np.float32)
    xp = np.pad(x, ((pad, pad), (0, 0)), mode='reflect')
    frames = 1 + (len(xp) - N_FFT) // HOP
    out = []
    for ch in range(2):
        # sliding_window_view: [n_win, N_FFT]，步进 HOP
        sw = np.lib.stride_tricks.sliding_window_view(xp[:, ch], N_FFT)[::HOP][:frames]
        sp = np.fft.rfft(sw * win, n=N_FFT, axis=1)[:, :DIM_F]  # [frames, DIM_F]
        out.append(sp.T)  # [DIM_F, frames]
    return np.stack(out, axis=0).astype(np.complex64)


def istft(spec, length):
    """spec: [2, DIM_F, frames] complex -> [T,2] float32"""
    pad = N_FFT // 2
    win = np.hanning(N_FFT).astype(np.float32)
    _, dim_f, frames = spec.shape
    full = np.zeros((N_FFT // 2 + 1, frames, 2), dtype=np.complex64)
    full[:dim_f] = np.transpose(spec, (1, 2, 0))
    out = np.zeros((frames * HOP + N_FFT, 2), dtype=np.float32)
    wsum = np.zeros(frames * HOP + N_FFT, dtype=np.float32)
    for i in range(frames):
        seg = np.fft.irfft(full[:, i, :], n=N_FFT, axis=0) * win[:, None]
        out[i * HOP: i * HOP + N_FFT] += seg
        wsum[i * HOP: i * HOP + N_FFT] += win ** 2
    wsum[wsum < 1e-8] = 1e-8
    out /= wsum[:, None]
    return out[pad: pad + length]


def write_wav(path, data, sr):
    pcm = np.clip(data, -1.0, 1.0)
    pcm = (pcm * 32767.0).astype('<i2')
    with wave.open(path, 'wb') as w:
        w.setnchannels(data.shape[1])
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm.tobytes())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--outdir', required=True)
    ap.add_argument('--payload', default='')
    ap.add_argument('--ffmpeg', default='')
    ap.add_argument('--model', default='')
    ap.add_argument('--mdx-onnx', default='')
    ap.add_argument('--device', default='cpu')
    args = ap.parse_args()
    t0 = time.time()
    try:
        import onnxruntime as ort
    except Exception as e:
        emit({'type': 'error', 'message': '缺少 onnxruntime：' + repr(e)[:160]})
        return

    model = find_model(args.payload, args.mdx_onnx)
    if not model:
        emit({'type': 'error', 'message': '缺少 ONNX 人声分离模型（payload/onnx/mdx-net/UVR_MDXNET_KARA_2.onnx），可稍后重试或在设置里下载共享模型'})
        return
    try:
        mix, sr = read_audio(args.input, args.ffmpeg, 44100)
    except Exception as e:
        emit({'type': 'error', 'message': '读取音频失败：' + str(e)[:200]})
        return
    total = len(mix)
    if total < 4410:
        emit({'type': 'error', 'message': '输入音频太短'})
        return
    try:
        mean = float(np.mean(mix))
        std = float(np.std(mix)) or 1.0
        x = (mix - mean) / std
        spec = stft(x)  # [2, DIM_F, frames]
        _, dim_f, frames = spec.shape
        so = ort.SessionOptions()
        so.log_severity_level = 3
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        # 基础包只有 CPUExecutionProvider；若安装了 DirectML/其它 provider 也只用 CPU（不依赖 CUDA）
        providers = ['CPUExecutionProvider']
        sess = ort.InferenceSession(model, so, providers=providers)
        inp_name = sess.get_inputs()[0].name
        step = max(1, int(DIM_T * 0.75))
        acc = np.zeros_like(spec)
        weight = np.zeros(frames, dtype=np.float32)
        ramp = np.ones(DIM_T, dtype=np.float32)
        fade = int(DIM_T * 0.15)
        ramp[:fade] = np.linspace(0, 1, fade, dtype=np.float32)
        ramp[-fade:] = np.linspace(1, 0, fade, dtype=np.float32)
        pos = 0
        while pos < frames:
            end = min(pos + DIM_T, frames)
            n = end - pos
            chunk = spec[:, :, pos:end]
            if n < DIM_T:
                chunk = np.pad(chunk, ((0, 0), (0, 0), (0, DIM_T - n)))
            arr = np.stack([chunk[0].real, chunk[0].imag, chunk[1].real, chunk[1].imag])[None].astype(np.float32)
            out = sess.run(None, {inp_name: arr})[0][0]
            o = out[:, :, :n]
            oc = np.stack([o[0] + 1j * o[1], o[2] + 1j * o[3]]).astype(np.complex64)
            acc[:, :, pos:end] += oc * ramp[:n]
            weight[pos:end] += ramp[:n]
            pos += step
        weight[weight < 1e-6] = 1
        acc /= weight[None, None, :]
        inst = istft(acc, total) * std + mean
        # KARA_2 输出为伴奏；人声 = 原混音 - 伴奏（时域相减）
        vocal = mix - inst
        os.makedirs(args.outdir, exist_ok=True)
        vocal_path = os.path.join(args.outdir, 'vocal.wav')
        inst_path = os.path.join(args.outdir, 'inst.wav')
        write_wav(vocal_path, vocal, sr)
        write_wav(inst_path, inst, sr)
        emit({
            'type': 'done', 'vocal': vocal_path, 'inst': inst_path, 'engine': 'mdx-onnx',
            'model': model, 'sample_rate': sr, 'seconds': round(total / sr, 2),
            'elapsed': round(time.time() - t0, 1), 'device': 'cpu'
        })
    except Exception as e:
        emit({'type': 'error', 'message': 'MDX ONNX 分离失败：' + repr(e)[:220]})


if __name__ == '__main__':
    main()
