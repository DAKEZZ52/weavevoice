# -*- coding: utf-8 -*-
"""基础包音频 / PYWorld 工具（不依赖 librosa / torch）。
- load_audio: soundfile 读取 + scipy 重采样；读不了时用 ffmpeg 解码兜底
- f0_pyworld: harvest（离线质量好）/ dio+stonemask（快）
"""
import os
import subprocess
import sys
import tempfile

import numpy as np


def find_ffmpeg(explicit='', payload=None):
    cands = [explicit, os.environ.get('WEAVEVOICE_FFMPEG', '')]
    if payload:
        cands.append(os.path.join(payload, 'runtime', 'ffmpeg.exe'))
    try:
        base = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(sys.executable))))
        cands.append(os.path.join(base, 'runtime', 'ffmpeg.exe'))
    except Exception:
        pass
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return ''


def resample(x, sr_in, sr_out):
    if int(sr_in) == int(sr_out):
        return x
    try:
        from scipy.signal import resample_poly
        from math import gcd
        g = gcd(int(sr_in), int(sr_out))
        return resample_poly(x, int(sr_out) // g, int(sr_in) // g, axis=0).astype(np.float32)
    except Exception:
        n = int(round(len(x) * float(sr_out) / float(sr_in)))
        idx = np.linspace(0, max(0, len(x) - 1), num=max(1, n))
        i0 = np.floor(idx).astype(np.int64)
        i1 = np.minimum(i0 + 1, len(x) - 1)
        w = (idx - i0).astype(np.float32)
        if getattr(x, 'ndim', 1) == 2:
            w = w[:, None]
        return (x[i0] * (1 - w) + x[i1] * w).astype(np.float32)


def load_audio(path, sr, mono=True, max_seconds=None, ffmpeg=''):
    """读音频并重采样到 sr。返回 float32 一维（mono）或 [N,2]。"""
    import soundfile as sf
    data = None
    in_sr = 0
    tmp = ''
    try:
        info = sf.info(path)
        in_sr = int(info.samplerate)
        frames = int(info.frames)
        if max_seconds:
            frames = min(frames, int(float(max_seconds) * in_sr))
        data, in_sr = sf.read(path, dtype='float32', always_2d=True, frames=frames)
    except Exception:
        if not ffmpeg:
            raise
        fd, tmp = tempfile.mkstemp(prefix='wv_audio_', suffix='.wav')
        os.close(fd)
        try:
            cmd = [ffmpeg, '-v', 'error', '-y', '-i', path]
            if max_seconds:
                cmd += ['-t', str(max_seconds)]
            cmd += ['-ac', '1' if mono else '2', '-ar', str(sr), '-f', 'wav', tmp]
            r = subprocess.run(cmd, capture_output=True, timeout=300)
            if r.returncode != 0:
                raise RuntimeError((r.stderr or b'').decode('utf-8', 'replace')[-200:])
            data, in_sr = sf.read(tmp, dtype='float32', always_2d=True)
        finally:
            if tmp and os.path.isfile(tmp):
                try:
                    os.remove(tmp)
                except Exception:
                    pass
    if data is None or len(data) == 0:
        raise RuntimeError('empty audio')
    if mono:
        x = data.mean(axis=1).astype(np.float32)
    else:
        x = data[:, :2].astype(np.float32)
        if x.shape[1] == 1:
            x = np.repeat(x, 2, axis=1)
    if int(in_sr) != int(sr):
        x = resample(x, in_sr, sr)
    return x


def f0_pyworld(x, sr, fmin=65.0, fmax=1000.0, method='dio', frame_period_ms=10.0):
    """返回 f0（Hz，0=无声）float64 数组。method: harvest（离线）/ dio（快速，带 stonemask）。"""
    import pyworld as pw
    x64 = np.asarray(x, dtype=np.float64)
    if x64.ndim > 1:
        x64 = x64.mean(axis=1)
    if len(x64) < max(64, int(int(sr) * 0.02)):
        n = int(round(len(x64) * 1000.0 / (int(sr) * float(frame_period_ms)))) + 1
        return np.zeros(max(1, n), dtype=np.float64)
    try:
        if method == 'harvest':
            f0, t = pw.harvest(x64, int(sr), f0_floor=float(fmin), f0_ceil=float(fmax), frame_period=float(frame_period_ms))
        else:
            f0, t = pw.dio(x64, int(sr), f0_floor=float(fmin), f0_ceil=float(fmax), frame_period=float(frame_period_ms))
            try:
                f0 = pw.stonemask(x64, f0, t, int(sr))
            except Exception:
                pass
        return np.asarray(f0, dtype=np.float64)
    except Exception:
        n = int(round(len(x64) * 1000.0 / (int(sr) * float(frame_period_ms)))) + 1
        return np.zeros(max(1, n), dtype=np.float64)
