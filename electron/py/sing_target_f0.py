# -*- coding: utf-8 -*-
"""提取目标音高曲线（pyworld harvest/dio，16k 单声道，hop≈10ms；不依赖 librosa）
用法: python sing_target_f0.py --input vocal.wav --output target_f0.json [--hop 0.01] [--fmin 65] [--fmax 1000]
输出一行 JSON（stdout）: {"ok":true,"output":...,"frames":N,"duration":..,"voicedRatio":..,"sec":..}
曲线文件内容: {"hop":0.01,"fmin":65,"fmax":1000,"duration":..,"f0":[Hz或0(无声)], ...}
"""
import argparse
import json
import sys
import time


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--hop', type=float, default=0.01)
    ap.add_argument('--fmin', type=float, default=65.0)
    ap.add_argument('--fmax', type=float, default=1000.0)
    ap.add_argument('--method', choices=['harvest', 'dio'], default='harvest')
    args = ap.parse_args()

    t0 = time.time()
    try:
        import numpy as np
        from audio_util import load_audio, f0_pyworld
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '缺少依赖：' + repr(e)[:160]})
        return

    sr = 16000
    try:
        y = load_audio(args.input, sr, mono=True)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '读取音频失败：' + repr(e)[:200]})
        return

    dur = float(len(y)) / sr
    if dur < 0.2:
        emit({'ok': False, 'error': '音频太短'})
        return
    hop_len = max(1, int(round(sr * args.hop)))
    try:
        f0 = f0_pyworld(y, sr, args.fmin, args.fmax, method=args.method, frame_period_ms=1000.0 * hop_len / sr)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': 'pyworld 失败：' + repr(e)[:200]})
        return

    voiced = float(np.mean(f0 > 0)) if len(f0) else 0.0
    f0 = np.asarray(f0, dtype=np.float64)
    out = {
        'ok': True,
        'hop': hop_len / sr,
        'sr': sr,
        'duration': round(dur, 3),
        'fmin': args.fmin,
        'fmax': args.fmax,
        'frames': int(len(f0)),
        'voicedRatio': round(voiced, 4),
        'f0': [round(float(v), 1) for v in f0]
    }
    try:
        with open(args.output, 'w', encoding='utf-8') as f:
            json.dump(out, f, ensure_ascii=False)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '写文件失败：' + repr(e)[:160]})
        return
    emit({'ok': True, 'output': args.output, 'frames': out['frames'], 'duration': out['duration'],
          'voicedRatio': out['voicedRatio'], 'sec': round(time.time() - t0, 1)})


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': repr(e)[:300]})
