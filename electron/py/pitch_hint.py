# -*- coding: utf-8 -*-
"""估算音频的音高范围，给出变调建议（用于翻唱换声部 / 智能推荐半音数）。
用法:
  python pitch_hint.py --input song_vocal.wav [--ref voice_ref.wav|目录] [--seconds 45]
  - 只有 --input：按歌曲中位音高粗略判断声部给 ±12 / 0（原有逻辑）
  - 有 --ref：分析目标音色参考音频（目录取第一个音频），
    推荐半音数 = round(12 * log2(ref_median / song_median))，夹在 ±12 内
输出一行 JSON: {"ok":true,"median":..,"p10":..,"p90":..,"shift":N,"ref_median":..,"reason":"..."}
"""
import argparse
import json
import math
import os
import sys

EXTS = ('.wav', '.mp3', '.flac', '.m4a', '.ogg')


def emit(o):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(o, ensure_ascii=False), flush=True)


def analyze(path, seconds):
    import numpy as np
    from audio_util import load_audio, f0_pyworld
    y = load_audio(path, 22050, mono=True, max_seconds=seconds)
    if y.size == 0:
        raise RuntimeError('empty audio')
    f0 = f0_pyworld(y, 22050, 65.0, 1000.0, method='dio', frame_period_ms=10.0)
    f0v = f0[f0 > 0]
    if f0v.size < 20:
        raise RuntimeError('too few voiced frames')
    return float(np.median(f0v)), float(np.percentile(f0v, 10)), float(np.percentile(f0v, 90))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--ref', default='')
    ap.add_argument('--seconds', type=float, default=45.0)
    args = ap.parse_args()
    try:
        import numpy  # noqa: F401
        import pyworld  # noqa: F401
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': 'pyworld import failed: %s' % e})
        return
    try:
        med, p10, p90 = analyze(args.input, args.seconds)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': str(e)})
        return

    ref_file = ''
    if args.ref:
        if os.path.isdir(args.ref):
            cands = [os.path.join(args.ref, n) for n in sorted(os.listdir(args.ref))
                     if os.path.isfile(os.path.join(args.ref, n)) and n.lower().endswith(EXTS)]
            ref_file = cands[0] if cands else ''
        elif os.path.isfile(args.ref):
            ref_file = args.ref
    if ref_file:
        try:
            rmed, rp10, rp90 = analyze(ref_file, min(20.0, args.seconds))
            shift = int(round(12.0 * math.log2(rmed / med))) if med > 0 and rmed > 0 else 0
            shift = max(-12, min(12, shift))
            reason = '按音色参考音高中位 %.1f Hz 与歌曲 %.1f Hz 的差距计算' % (rmed, med)
            emit({'ok': True, 'mode': 'voice', 'median': round(med, 1), 'p10': round(p10, 1), 'p90': round(p90, 1),
                  'ref_median': round(rmed, 1), 'ref_p10': round(rp10, 1), 'ref_p90': round(rp90, 1),
                  'shift': shift, 'reason': reason})
            return
        except Exception as e:  # noqa: BLE001
            # 参考分析失败：退回启发式
            pass

    # 没有参考音色：按歌曲中位音高粗略判断声部（保留原逻辑）
    if med < 165:
        voice = 'male'
        shift = 12
    elif med > 235:
        voice = 'female_high'
        shift = -12
    else:
        voice = 'mid'
        shift = 0
    emit({'ok': True, 'mode': 'heuristic', 'median': round(med, 1), 'p10': round(p10, 1), 'p90': round(p90, 1),
          'voice': voice, 'shift': shift, 'reason': '未找到音色参考音频，按歌曲中位音高粗判声部'})


if __name__ == '__main__':
    main()
