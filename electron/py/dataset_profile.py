# -*- coding: utf-8 -*-
"""训练素材体检：递归扫描素材目录（或单个音频），支持 mp3/flac/m4a/ogg/opus/wma/aac 等；
soundfile 读不了的格式用 ffmpeg / ffprobe 兜底解码与探测时长。
分析时长 / 有声帧占比 / 噪声 / 音量 / 音域 / 平均音高 / 音高稳定性 / 高音占比 / 总分与中文评价、建议。
用法: python dataset_profile.py --input <目录或音频> [--max-seconds 180] [--ffmpeg ffmpeg.exe]
输出一行 JSON（stdout）。
"""
import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

EXTS = ('.wav', '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.wma', '.aif', '.aiff', '.ape', '.mka', '.mp4', '.webm', '.m4b')
MAX_DEPTH = 6
SKIP_DIRS = {'node_modules', '$recycle.bin', 'system volume information', '__macosx'}


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def clamp01(v):
    try:
        v = float(v)
    except Exception:
        return 0.0
    if v != v:  # NaN
        return 0.0
    return max(0.0, min(1.0, v))


def find_ffmpeg_tools(explicit_ffmpeg):
    ffmpeg = explicit_ffmpeg if (explicit_ffmpeg and os.path.isfile(explicit_ffmpeg)) else None
    if not ffmpeg:
        envp = os.environ.get('WEAVEVOICE_FFMPEG') or ''
        if envp and os.path.isfile(envp):
            ffmpeg = envp
    if not ffmpeg:
        w = shutil.which('ffmpeg')
        if w:
            ffmpeg = w
    if not ffmpeg:
        try:
            base = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(sys.executable))))
            cand = os.path.join(base, 'runtime', 'ffmpeg.exe')
            if os.path.isfile(cand):
                ffmpeg = cand
        except Exception:
            pass
    ffprobe = None
    if ffmpeg:
        sibling = os.path.join(os.path.dirname(ffmpeg), 'ffprobe.exe' if ffmpeg.lower().endswith('.exe') else 'ffprobe')
        if os.path.isfile(sibling):
            ffprobe = sibling
    if not ffprobe:
        w = shutil.which('ffprobe')
        if w:
            ffprobe = w
    return ffmpeg, ffprobe


def looks_like_audio(full, name):
    if name.lower().endswith(EXTS):
        return True
    # 扩展名不认识时按文件头判断（有些歌曲缓存没有扩展名或扩展名奇怪）
    try:
        with open(full, 'rb') as f:
            head = f.read(12)
        if len(head) < 4:
            return False
        if head[:4] in (b'RIFF', b'fLaC', b'OggS'):
            return True
        if head[:3] == b'ID3':
            return True
        if head[4:8] == b'ftyp':
            return True
        if head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:
            return True
    except Exception:
        pass
    return False


def collect_files(inp):
    """递归收集音频文件（最多 6 层子目录），避免只扫顶层/一层导致“目录里明明有歌”却找不到。"""
    if os.path.isfile(inp):
        return [inp]
    out = []
    origin = os.path.abspath(inp)
    for root, dirs, names in os.walk(inp):
        try:
            rel = os.path.relpath(root, origin)
        except Exception:
            rel = '.'
        depth = 0 if rel == '.' else rel.count(os.sep) + 1
        dirs[:] = [d for d in dirs if not d.startswith('.') and d.lower() not in SKIP_DIRS]
        if depth >= MAX_DEPTH:
            dirs[:] = []
        for name in sorted(names):
            full = os.path.join(root, name)
            try:
                if not os.path.isfile(full):
                    continue
            except Exception:
                continue
            if looks_like_audio(full, name):
                out.append(full)
    out.sort()
    return out


def ff_probe(path, ffprobe=None, ffmpeg=None):
    """用 ffprobe / ffmpeg 探测时长与采样率，返回 (duration, samplerate) 或 None。"""
    if ffprobe:
        try:
            r = subprocess.run(
                [ffprobe, '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
                capture_output=True, text=True, timeout=20, encoding='utf-8', errors='replace')
            if r.returncode == 0 and r.stdout:
                j = json.loads(r.stdout)
                dur = 0.0
                try:
                    dur = float((j.get('format') or {}).get('duration') or 0)
                except Exception:
                    dur = 0.0
                sr = 0
                for st in (j.get('streams') or []):
                    if st.get('codec_type') == 'audio':
                        try:
                            sr = int(st.get('sample_rate') or 0)
                        except Exception:
                            sr = 0
                        try:
                            if dur <= 0:
                                dur = float(st.get('duration') or 0)
                        except Exception:
                            pass
                        break
                if dur > 0:
                    return (dur, sr)
        except Exception:
            pass
    if ffmpeg:
        try:
            r = subprocess.run([ffmpeg, '-hide_banner', '-i', path], capture_output=True, text=True,
                               timeout=20, encoding='utf-8', errors='replace')
            txt = r.stderr or ''
            m = re.search(r'Duration:\s*(\d+):(\d+):([\d.]+)', txt)
            if m:
                dur = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                sm = re.search(r'(\d+)\s*Hz', txt)
                sr = int(sm.group(1)) if sm else 0
                if dur > 0:
                    return (dur, sr)
        except Exception:
            pass
    return None


def decode_audio(path, dur, remain, ffmpeg=None):
    """返回 22050Hz 单声道 float32 波形；librosa 失败时用 ffmpeg 转临时 wav 再读。"""
    import numpy as np
    target = 22050
    lim = min(float(dur), float(remain) + 1.0) if dur and dur > 0 else None
    tmp = ''
    try:
        import librosa
        try:
            y, _ = librosa.load(path, sr=target, mono=True, duration=lim)
            if y is not None and y.size > 0:
                return y.astype(np.float32)
        except Exception:
            pass
        if ffmpeg:
            fd, tmp = tempfile.mkstemp(prefix='wv_prof_', suffix='.wav')
            os.close(fd)
            cmd = [ffmpeg, '-v', 'error', '-y', '-i', path]
            if lim:
                cmd += ['-t', str(round(lim + 0.5, 2))]
            cmd += ['-ac', '1', '-ar', str(target), '-f', 'wav', tmp]
            r = subprocess.run(cmd, capture_output=True, timeout=120)
            if r.returncode == 0 and os.path.isfile(tmp) and os.path.getsize(tmp) > 44:
                try:
                    import soundfile as sf
                    wav, _ = sf.read(tmp, dtype='float32')
                    if wav.ndim > 1:
                        wav = wav.mean(axis=1)
                    if wav.size > 0:
                        return wav.astype(np.float32)
                except Exception:
                    try:
                        y, _ = librosa.load(tmp, sr=target, mono=True)
                        if y is not None and y.size > 0:
                            return y.astype(np.float32)
                    except Exception:
                        pass
    except Exception:
        pass
    finally:
        if tmp:
            try:
                os.remove(tmp)
            except Exception:
                pass
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--max-seconds', type=float, default=180.0)
    ap.add_argument('--max-files', type=int, default=80)
    ap.add_argument('--ffmpeg', default='')
    args = ap.parse_args()

    t0 = time.time()
    try:
        import numpy as np
        import soundfile as sf
        import librosa
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': '缺少依赖：' + repr(e)[:160]})
        return

    ffmpeg, ffprobe = find_ffmpeg_tools(args.ffmpeg)
    files = collect_files(args.input)
    if not files:
        total = 0
        sample = []
        if os.path.isdir(args.input):
            for root, dirs, names in os.walk(args.input):
                for n in names:
                    total += 1
                    if len(sample) < 5:
                        sample.append(n)
                if total > 5000:
                    break
        emit({
            'ok': False,
            'error': '目录里没有找到可识别的音频文件（已递归查找子文件夹；支持 wav/mp3/flac/m4a/ogg/aac/wma/opus 等）。'
                     '共看到 ' + str(total) + ' 个文件'
                     + ('，例如：' + '、'.join(sample) if sample else '')
                     + '。请确认选择的是存放音频的目录'
        })
        return

    total_duration = 0.0
    sr_votes = {}
    failed = []
    for f in files:
        dur = 0.0
        sr = 0
        try:
            info = sf.info(f)
            dur = float(info.frames) / float(info.samplerate or 1)
            sr = int(info.samplerate or 0)
        except Exception:
            p2 = ff_probe(f, ffprobe, ffmpeg)
            if p2:
                dur, sr = p2
        if dur > 0:
            total_duration += dur
            if sr:
                sr_votes[sr] = sr_votes.get(sr, 0) + 1
        else:
            failed.append(f)
    if total_duration <= 0:
        exts = {}
        for f in files[:50]:
            e = (os.path.splitext(f)[1] or '(无扩展名)').lower()
            exts[e] = exts.get(e, 0) + 1
        txt = '、'.join(k + '×' + str(v) for k, v in sorted(exts.items(), key=lambda kv: -kv[1])[:5])
        emit({
            'ok': False,
            'error': '找到 ' + str(len(files)) + ' 个候选文件，但都读不到音频时长（可能不是真实音频、加密格式或缺少解码器）'
                     + ('；类型：' + txt if txt else '')
                     + '。示例：' + '、'.join(os.path.basename(x) for x in files[:3])
                     + '。可先转成 mp3/wav/flac 再试' + ('' if ffmpeg else '（未找到 ffmpeg，解码兜底不可用）')
        })
        return
    sample_rate = max(sr_votes.items(), key=lambda kv: kv[1])[0] if sr_votes else 0

    analyzed = []
    used = 0.0
    for f in files[:args.max_files]:
        if used >= args.max_seconds:
            break
        dur = 0.0
        try:
            info = sf.info(f)
            dur = float(info.frames) / float(info.samplerate or 1)
        except Exception:
            p2 = ff_probe(f, ffprobe, ffmpeg)
            if p2:
                dur = p2[0]
        if dur <= 0:
            continue
        remain = args.max_seconds - used
        y = decode_audio(f, dur, remain, ffmpeg)
        if y is None or y.size < 2000:
            continue
        analyzed.append(y[: int(22050 * (remain + 1.0))])
        used += min(dur, remain)
    if not analyzed:
        emit({'ok': False, 'error': '找到 ' + str(len(files)) + ' 个音频文件，但解码都失败了（文件损坏或缺少解码器）。示例：' + '、'.join(os.path.basename(x) for x in files[:3])})
        return
    y = np.concatenate(analyzed)

    sr = 22050
    if y.size < sr * 2:
        emit({'ok': False, 'error': '可分析音频太短（不足 2 秒）'})
        return

    # ---- 能量 / 音量 ----
    hop = 512
    frame = 2048
    rms = librosa.feature.rms(y=y, frame_length=frame, hop_length=hop)[0]
    rms_db = 20.0 * np.log10(np.maximum(rms, 1e-8))
    silent_thr = -45.0
    non_silent = rms_db > silent_thr
    silence_ratio = float(np.mean(~non_silent))
    if non_silent.any():
        mean_db = float(np.mean(rms_db[non_silent]))
    else:
        mean_db = -80.0
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    clip_ratio = float(np.mean(np.abs(y) >= 0.999)) if y.size else 0.0
    # -30 dBFS → 0.0, -12 dBFS → 1.0
    volume_score = clamp01((mean_db + 30.0) / 18.0)
    if clip_ratio > 0.002:
        volume_score = clamp01(volume_score - min(0.4, clip_ratio * 20.0))
    volume_db = round(mean_db, 1)
    clipping = bool(np.any(np.abs(y) > 0.999))

    # ---- 音高（pyin 65~1000Hz）----
    f0, voiced_flag, _ = librosa.pyin(y, fmin=65.0, fmax=1000.0, sr=sr, frame_length=frame, hop_length=hop)
    f0 = np.asarray(f0, dtype=np.float64)
    valid = np.isfinite(f0) & (f0 > 0)
    voiced_frames = int(valid.sum())
    vocal_ratio = float(voiced_frames) / float(max(len(f0), 1))
    if voiced_frames >= 20:
        fv = f0[valid]
        p5 = float(np.percentile(fv, 5))
        p95 = float(np.percentile(fv, 95))
        avg_pitch = float(np.median(fv))
        octaves = math.log2(max(p95, 1.0) / max(p5, 1.0))
        high_ratio = float(np.mean(fv >= 440.0))
        # 相邻有声帧音分抖动
        idx = np.where(valid)[0]
        cents = 1200.0 * np.log2(fv / 440.0)
        diffs = []
        for k in range(1, len(idx)):
            if idx[k] - idx[k - 1] == 1:
                diffs.append(abs(cents[k] - cents[k - 1]))
        if diffs:
            jitter = float(np.mean(diffs))
            stability = clamp01(1.0 - jitter / 220.0)
        else:
            jitter = 0.0
            stability = 0.5 if voiced_frames < 5 else 0.0
    else:
        p5 = p95 = avg_pitch = 0.0
        octaves = 0.0
        high_ratio = 0.0
        jitter = 0.0
        stability = 0.0

    # ---- 噪声：谱平坦度（均值/90 分位）+ 底噪与语音的 SNR ----
    flat = librosa.feature.spectral_flatness(y=y, n_fft=frame, hop_length=hop)[0]
    flat_mean = float(np.mean(flat)) if flat.size else 0.0
    flat_p90 = float(np.percentile(flat, 90)) if flat.size else 0.0
    snr_db = float(np.percentile(rms_db, 90) - np.percentile(rms_db, 10))
    f_mean_score = clamp01((flat_mean - 0.04) / 0.22)
    f_p90_score = clamp01((flat_p90 - 0.12) / 0.30)
    snr_score = clamp01((32.0 - snr_db) / 24.0)
    noise_score = clamp01(0.40 * f_mean_score + 0.35 * f_p90_score + 0.25 * snr_score)

    # ---- 总分与中文评价 ----
    duration_score = clamp01(total_duration / 600.0)  # 10 分钟素材记满分
    quality = clamp01(
        0.22 * vocal_ratio
        + 0.20 * (1.0 - noise_score)
        + 0.18 * volume_score
        + 0.14 * stability
        + 0.16 * duration_score
        + 0.10 * clamp01(octaves / 1.0)
    )
    quality = round(quality, 3)

    items = []
    issues = []
    suggestions = []

    def add_item(key, label, score01, value_text, comment, ok):
        items.append({'key': key, 'label': label, 'score': round(clamp01(score01), 3),
                      'value': value_text, 'comment': comment, 'ok': bool(ok)})

    dur_min = total_duration / 60.0
    if dur_min < 1:
        add_item('duration', '时长', duration_score, '%.0f 秒' % total_duration,
                 '时长严重不足，建议至少 5~10 分钟、理想 10~40 分钟干净人声', False)
        issues.append('时长不足（当前 %.0f 秒）' % total_duration)
        suggestions.append('补充更多干净人声素材（建议总时长 10~40 分钟）')
    elif dur_min < 5:
        add_item('duration', '时长', duration_score, '%.1f 分钟' % dur_min,
                 '偏短：够训练但泛化一般，建议补到 10 分钟以上', False)
        issues.append('时长偏短（当前 %.1f 分钟）' % dur_min)
        suggestions.append('再补充一些干净人声素材（目标 10~40 分钟）')
    else:
        add_item('duration', '时长', duration_score, '%.1f 分钟' % dur_min,
                 '时长充足', duration_score >= 0.8)

    add_item('vocal_ratio', '有声占比', vocal_ratio, '%.0f%%' % (vocal_ratio * 100),
             '人声帧占比正常' if vocal_ratio >= 0.55 else ('有声帧偏少，素材里可能有较多静音/伴奏' if vocal_ratio >= 0.3 else '有声帧很少，可能选错了素材或大部分不是人声'),
             vocal_ratio >= 0.55)
    if vocal_ratio < 0.55:
        if vocal_ratio < 0.3:
            issues.append('人声占比过低（%.0f%%）' % (vocal_ratio * 100))
        suggestions.append('检查素材是否已分离干净人声、去掉纯伴奏/纯静音片段')

    noise_ok = noise_score <= 0.35
    add_item('noise', '噪声', 1.0 - noise_score, '评分 %.2f' % noise_score,
             '背景干净' if noise_ok else ('噪声略高，建议去噪或换更干净的素材' if noise_score <= 0.55 else '噪声偏高，会影响音色干净度'),
             noise_ok)
    if not noise_ok:
        issues.append('噪声偏高（谱平坦度 %.2f，SNR %.0f dB）' % (flat_mean, snr_db))
        suggestions.append('先做降噪/分离（翻唱页「去噪」或 UVR 分离），再用干净人声训练')

    vol_ok = volume_score >= 0.55
    add_item('volume', '音量', volume_score, '%.1f dBFS' % volume_db,
             '音量正常' if vol_ok else ('音量偏低，训练前建议统一响度' if volume_score >= 0.35 else '音量太低，素材可能录得太小声'),
             vol_ok and not clipping)
    if not vol_ok:
        if volume_score < 0.35:
            issues.append('音量太低（平均 %.1f dBFS）' % volume_db)
        suggestions.append('在音频软件/翻唱页里把素材响度提到 -18~-14 dBFS 左右（不要削波）')
    if clipping:
        issues.append('存在削波失真')
        suggestions.append('素材有削波，尽量换未失真录音或降低增益')

    if voiced_frames >= 20:
        range_ok = octaves >= 0.45
        add_item('range', '音域', clamp01(octaves / 1.2), '%.0f–%.0f Hz（%.1f 个八度）' % (p5, p95, octaves),
                 '音域正常' if range_ok else '音域太窄（可能主要是说话/哼唱，唱歌时高音会不足）',
                 range_ok)
        if not range_ok:
            issues.append('音域太窄（%.1f 个八度）' % octaves)
            suggestions.append('补充带高音和不同音高的演唱素材（或换更完整的唱歌素材）')
        stab_ok = stability >= 0.5
        add_item('stability', '音高稳定', stability, '抖动 %.0f 音分' % jitter,
                 '音高较稳' if stab_ok else '音高抖动偏大（可能有跑调或噪声干扰）', stab_ok)
        if not stab_ok:
            issues.append('音高稳定性偏低')
            suggestions.append('素材尽量选音准稳定的清唱段落')
        add_item('high_ratio', '高音占比', clamp01(high_ratio), '%.0f%%（≥440Hz）' % (high_ratio * 100),
                 '高音素材占比 %.0f%%' % (high_ratio * 100), True)
    else:
        add_item('range', '音域', 0.0, '—', '几乎测不到音高，无法评估音域', False)
        issues.append('几乎测不到音高')
        suggestions.append('确认素材里确实是人声，并且已分离伴奏')

    add_item('quality', '综合', quality, '%.0f 分' % round(quality * 100), '按有声占比/噪声/音量/稳定度/时长加权', quality >= 0.55)

    emit({
        'ok': True,
        'duration': round(total_duration, 1),
        'sample_rate': int(sample_rate),
        'files': len(files),
        'analyzedSeconds': round(len(y) / sr, 1),
        'vocal_ratio': round(vocal_ratio, 3),
        'noise_score': round(noise_score, 3),
        'volume_score': round(volume_score, 3),
        'volume_db': volume_db,
        'clipping': clipping,
        'pitch_range': {'min': round(p5, 1), 'max': round(p95, 1)},
        'avg_pitch': round(avg_pitch, 1),
        'pitch_stability': round(stability, 3),
        'high_note_ratio': round(high_ratio, 3),
        'octaves': round(octaves, 2),
        'dataset_quality_score': quality,
        'items': items,
        'issues': issues,
        'suggestions': suggestions,
        'sec': round(__import__('time').time() - t0, 1)
    })


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'error': repr(e)[:300]})
