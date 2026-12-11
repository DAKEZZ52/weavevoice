# -*- coding: utf-8 -*-
"""估算一段音频的音高范围，给出变调建议（用于翻唱换声部）。"""
import argparse
import json
import math
import sys

import numpy as np


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--seconds', type=float, default=45.0)
    args = ap.parse_args()

    try:
        import librosa
    except Exception as e:  # pragma: no cover
        print(json.dumps({'ok': False, 'error': 'librosa import failed: %s' % e}))
        return

    try:
        y, sr = librosa.load(args.input, sr=22050, mono=True, duration=args.seconds)
        if y.size == 0:
            print(json.dumps({'ok': False, 'error': 'empty audio'}))
            return
        f0, voiced_flag, _ = librosa.pyin(
            y, fmin=65.0, fmax=1000.0, sr=sr, frame_length=2048
        )
        f0v = f0[np.isfinite(f0)]
        if f0v.size < 20:
            print(json.dumps({'ok': False, 'error': 'too few voiced frames'}))
            return
        med = float(np.median(f0v))
        p10 = float(np.percentile(f0v, 10))
        p90 = float(np.percentile(f0v, 90))
        # 粗略声部判断：中位音高 < 165Hz 视为男声，> 200Hz 视为女声
        if med < 165:
            voice = 'male'
            shift = 12
        elif med > 235:
            voice = 'female_high'
            shift = -12
        else:
            voice = 'mid'
            shift = 0
        print(json.dumps({
            'ok': True,
            'median': round(med, 1),
            'p10': round(p10, 1),
            'p90': round(p90, 1),
            'voice': voice,
            'shift': shift
        }, ensure_ascii=False))
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)}))


if __name__ == '__main__':
    main()
