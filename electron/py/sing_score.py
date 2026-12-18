# -*- coding: utf-8 -*-
"""跟唱评分：对齐「目标 F0 曲线」与「录音 F0 曲线」
用法:
  python sing_score.py --target target_f0.json --rec rec.wav \
      [--lines lines.json] [--offset-ms 0] [--difficulty standard]
lines.json: [{"t":0.0,"text":"..."}, ...]（可省略）
输出一行 JSON（stdout）:
  {"ok":true,"total":86.5,"grade":"A","pitch":..,"rhythm":..,"completeness":..,"stability":..,
   "lines":[{"t":..,"end":..,"text":"..","score":..,"pitch":..,"complete":..,"ok":true}],...}
  权重：音准 60%、节奏 20%、完整度 15%、稳定度 5%
  偏移 offsetMs：正值表示录音相对播放延后 N 毫秒（录音往前对齐）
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


# 难度档位：音分容差（完全命中区间）与等级阈值（S/A/B/C）
DIFF = {
    'loose': {'tol': 50.0, 'S': 85.0, 'A': 75.0, 'B': 65.0, 'C': 55.0},
    'standard': {'tol': 35.0, 'S': 90.0, 'A': 80.0, 'B': 70.0, 'C': 60.0},
    'strict': {'tol': 25.0, 'S': 93.0, 'A': 85.0, 'B': 75.0, 'C': 65.0},
}


def grade_of(total, diff):
    d = DIFF[diff]
    if total >= d['S']:
        return 'S'
    if total >= d['A']:
        return 'A'
    if total >= d['B']:
        return 'B'
    if total >= d['C']:
        return 'C'
    return 'D'


def frame_pitch_score(cents, tol):
    err = abs(cents)
    if err > 600.0:
        return 0.0
    if err <= tol:
        return 100.0
    if err <= tol * 3.0:
        return 100.0 * (1.0 - (err - tol) / (tol * 2.0))
    return 0.0


def segment_metrics(tf0, uf0, tol):
    """返回 (pitch, rhythm, completeness, stability)，输入为对齐后的 0.. 曲线（0=无声）
    注意：只对有声帧（f0>0）计算。"""
    import numpy as np

    tv = tf0 > 0
    uv = uf0 > 0
    n_tv = int(tv.sum())
    tp = int((tv & uv).sum())
    fp = int((~tv & uv).sum())
    fn = int((tv & ~uv).sum())

    # 音准：目标有声帧上算（用户无声记 0 分）
    pitch = 0.0
    if n_tv > 0:
        both = tv & uv
        if both.sum() > 0:
            cents = 1200.0 * np.log2(uf0[both] / tf0[both])
            sc = np.array([frame_pitch_score(float(c), tol) for c in cents])
            pitch = float(sc.mean()) * (both.sum() / n_tv)
        else:
            pitch = 0.0

    # 完整度：目标有声帧中用户有声的比例
    completeness = (tp / n_tv * 100.0) if n_tv > 0 else 0.0

    # 节奏：有声区域重合的 F1
    precision = (tp / (tp + fp)) if (tp + fp) > 0 else 0.0
    recall = (tp / (tp + fn)) if (tp + fn) > 0 else 0.0
    rhythm = (2 * precision * recall / (precision + recall) * 100.0) if (precision + recall) > 0 else 0.0

    # 稳定度：用户有声帧相邻帧的音分抖动
    stability = 0.0
    idx = np.where(uv)[0]
    if len(idx) > 8:
        f = uf0[idx]
        cents_series = 1200.0 * np.log2(f / 440.0)
        vals = []
        for k in range(1, len(idx)):
            if idx[k] - idx[k - 1] == 1:
                vals.append(abs(float(cents_series[k] - cents_series[k - 1])))
        if vals:
            jitter = float(np.mean(vals))
            stability = max(0.0, min(100.0, 100.0 * (1.0 - jitter / 200.0)))

    return (round(pitch, 1), round(rhythm, 1), round(completeness, 1), round(stability, 1))


def score_words(words, a, b, tf0, uf0, hop, tol, thresh_c):
    """KRC 字级：每个字在其时间窗内单独算音准/完整度（与整行同口径，时间窗取整、可落在行外则跳过）"""
    out = []
    for w in words:
        try:
            wt = float(w.get('t') or 0.0)
            wd = float(w.get('d') or 0.0)
            wtext = str(w.get('w') or '')
        except Exception:  # noqa: BLE001
            continue
        wa = max(a, int(round(wt / hop)))
        wb = min(b, int(round((wt + wd) / hop)))
        if wb <= wa:
            out.append({'w': wtext, 't': round(wt, 2), 'd': round(wd, 2), 'score': None, 'ok': True})
            continue
        sw_t = tf0[wa:wb]
        sw_u = uf0[wa:wb]
        if not (sw_t > 0).any():
            out.append({'w': wtext, 't': round(wt, 2), 'd': round(wd, 2), 'score': None, 'ok': True})
            continue
        pw, rw, cw, _ = segment_metrics(sw_t, sw_u, tol)
        ws_ = round(0.75 * pw + 0.15 * cw + 0.10 * rw, 1)
        out.append({'w': wtext, 't': round(wt, 2), 'd': round(wd, 2), 'score': ws_, 'ok': bool(ws_ >= thresh_c)})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--target', required=True)
    ap.add_argument('--rec', required=True)
    ap.add_argument('--lines', default='')
    ap.add_argument('--offset-ms', type=float, default=0.0)
    ap.add_argument('--start-ms', type=float, default=0.0)
    ap.add_argument('--tempo', type=float, default=1.0)
    ap.add_argument('--difficulty', default='standard')
    ap.add_argument('--f0-method', choices=['harvest', 'dio'], default='harvest')
    args = ap.parse_args()

    t0 = time.time()
    try:
        import numpy as np
        from audio_util import load_audio, f0_pyworld
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '缺少依赖：' + repr(e)[:160]})
        return

    diff = args.difficulty if args.difficulty in DIFF else 'standard'
    tol = DIFF[diff]['tol']

    try:
        with open(args.target, 'r', encoding='utf-8') as f:
            tj = json.load(f)
        tf0 = np.asarray(tj.get('f0') or [], dtype=np.float32)
        hop = float(tj.get('hop') or 0.01)
        fmin = float(tj.get('fmin') or 65.0)
        fmax = float(tj.get('fmax') or 1000.0)
        dur = float(tj.get('duration') or (len(tf0) * hop))
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '读目标曲线失败：' + repr(e)[:160]})
        return

    if len(tf0) < 5:
        emit({'ok': False, 'error': '目标音高曲线为空'})
        return

    sr = 16000
    try:
        y = load_audio(args.rec, sr, mono=True)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '读取录音失败：' + repr(e)[:200]})
        return
    if len(y) / sr < 0.5:
        emit({'ok': False, 'error': '录音太短（至少唱 2 秒）'})
        return

    hop_len = max(1, int(round(sr * hop)))
    try:
        rf0 = f0_pyworld(y, sr, fmin, fmax, method=args.f0_method, frame_period_ms=1000.0 * hop_len / sr)
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': 'pyworld 失败：' + repr(e)[:200]})
        return
    rf0 = np.asarray(rf0, dtype=np.float32)

    # 对齐：offsetMs>0 表示麦克风延迟（录音延后）；startMs 是录音开始时的歌曲时间；
    # tempo<1 表示慢速跟唱（录音按 1/tempo 实时延长），把录音时间换算回歌曲时间
    start_sec = max(0.0, float(args.start_ms) / 1000.0)
    tempo = float(args.tempo) if (args.tempo and float(args.tempo) > 0) else 1.0
    off_sec = float(args.offset_ms) / 1000.0
    n = len(tf0)
    uf0 = np.zeros(n, dtype=np.float32)
    rec_len = len(rf0)
    for i in range(n):
        t = i * hop
        j = int(round((((t - start_sec) / tempo) + off_sec) / hop))
        if 0 <= j < rec_len:
            uf0[i] = rf0[j]

    # 只评估录音覆盖的歌曲区间（中途开始唱/慢速时不会把没唱的部分算进来）
    win_a = min(n, max(0, int(round(start_sec / hop))))
    win_b = min(n, win_a + int(round(rec_len * hop * tempo / hop)))
    seg_t_all = tf0[win_a:win_b]
    seg_u_all = uf0[win_a:win_b]

    pitch, rhythm, completeness, stability = segment_metrics(seg_t_all, seg_u_all, tol)
    total = round(0.60 * pitch + 0.20 * rhythm + 0.15 * completeness + 0.05 * stability, 1)
    grade = grade_of(total, diff)

    # 逐句
    lines_out = []
    lines = []
    if args.lines:
        try:
            with open(args.lines, 'r', encoding='utf-8') as f:
                lines = json.load(f) or []
        except Exception:  # noqa: BLE001
            lines = []
    if isinstance(lines, list) and lines:
        thresh_c = DIFF[diff]['C']
        def make_line(st, en, text, words_in, score=None, p=None, c=None, ok=True):
            d0 = {'t': round(st, 2), 'end': round(en, 2), 'text': text, 'score': score, 'pitch': p, 'complete': c, 'ok': ok}
            if isinstance(words_in, list) and words_in:
                d0['words'] = words_in
            return d0
        for idx, ln in enumerate(lines):
            try:
                st = float(ln.get('t') or 0.0)
                en = float(lines[idx + 1].get('t')) if idx + 1 < len(lines) else max(dur, len(uf0) * hop)
            except Exception:  # noqa: BLE001
                continue
            text0 = str(ln.get('text') or '')
            line_words = ln.get('words') if isinstance(ln.get('words'), list) else []
            a = max(0, int(st / hop))
            b = min(len(tf0), int(en / hop))
            a = max(a, win_a)
            b = min(b, win_b)
            if b <= a:
                wsc = score_words(line_words, 0, 0, tf0, uf0, hop, tol, thresh_c) if line_words else []
                lines_out.append(make_line(st, en, text0, wsc))
                continue
            seg_t = tf0[a:b]
            seg_u = uf0[a:b]
            wsc = score_words(line_words, a, b, tf0, uf0, hop, tol, thresh_c) if line_words else []
            if not (seg_t > 0).any():
                lines_out.append(make_line(st, en, text0, wsc))
                continue
            p2, r2, c2, _ = segment_metrics(seg_t, seg_u, tol)
            ls = round(0.70 * p2 + 0.15 * c2 + 0.15 * r2, 1)
            lines_out.append(make_line(st, en, text0, wsc, score=ls, p=p2, c=c2, ok=bool(ls >= thresh_c)))

    emit({
        'ok': True,
        'total': total,
        'grade': grade,
        'pitch': pitch,
        'rhythm': rhythm,
        'completeness': completeness,
        'stability': stability,
        'difficulty': diff,
        'lines': lines_out,
        'detail': {
            'frames': int(n), 'targetVoiced': int((tf0 > 0).sum()), 'userVoiced': int((uf0 > 0).sum()),
            'offsetMs': args.offset_ms, 'startMs': args.start_ms, 'tempo': tempo, 'recSec': round(len(y) / sr, 2), 'hop': hop
        },
        'sec': round(time.time() - t0, 1)
    })


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': repr(e)[:300]})
