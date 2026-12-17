# -*- coding: utf-8 -*-
"""低延迟 duplex 引擎（ASIO / WASAPI 独占等，依赖 sounddevice）
用法:
  python audio_engine.py --samplerate 48000 --blocksize 256 --hostapi 0 \
      --input-device 3 --output-device 4 --input-channels 1 --output-channels 2 --monitor 0
输出 JSON 行（stdout）:
  {"type":"ready", ...}  {"type":"level","rms":..,"peak":..,"f0":..}  {"type":"error","message":...}  {"type":"exit"}
说明:
  * 输入采集与输出播放走同一个 sounddevice 流（同一时钟）
  * monitor=1 时把输入直接回放到输出（输入监听）
  * payload 的 Python 没装 sounddevice 时输出 error 并退出，不做硬装
"""
import argparse
import json
import sys
import time
from collections import deque

try:
    import numpy as np
except Exception:  # noqa: BLE001
    np = None


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def estimate_f0(x, sr, fmin=65.0, fmax=1000.0):
    """简化的 YIN 自相关（给界面电平/音高参考用）"""
    if np is None or x is None or len(x) < 256:
        return 0.0
    x = x.astype(np.float32)
    x = x - np.mean(x)
    if float(np.sqrt(np.mean(x * x))) < 0.005:
        return 0.0
    n = len(x)
    max_lag = min(n - 1, int(sr / fmin))
    min_lag = max(2, int(sr / fmax))
    if max_lag <= min_lag + 2:
        return 0.0
    corr = np.correlate(x, x, mode='full')[n - 1:]
    ac = corr[:max_lag + 1]
    if ac[0] <= 0:
        return 0.0
    ac = ac / ac[0]
    # 第一个过零点之后的最低点
    tau = 0
    for i in range(min_lag, max_lag):
        if ac[i] < 0.0:
            tau = i
            break
    if tau == 0:
        seg = ac[min_lag:max_lag + 1]
        tau = int(seg.argmin()) + min_lag
        if ac[tau] > 0.4:
            return 0.0
    # 抛物线插值
    if 1 <= tau < len(ac) - 1:
        a, b, c = ac[tau - 1], ac[tau], ac[tau + 1]
        denom = (a - 2 * b + c)
        if abs(denom) > 1e-9:
            tau = tau + 0.5 * (a - c) / denom
    f0 = sr / float(tau) if tau > 0 else 0.0
    if f0 < fmin or f0 > fmax:
        return 0.0
    return float(f0)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--samplerate', type=int, default=48000)
    ap.add_argument('--blocksize', type=int, default=256)
    ap.add_argument('--hostapi', default='')
    ap.add_argument('--input-device', default='')
    ap.add_argument('--output-device', default='')
    ap.add_argument('--input-channels', type=int, default=1)
    ap.add_argument('--output-channels', type=int, default=2)
    ap.add_argument('--monitor', default='0')
    args = ap.parse_args()

    try:
        import sounddevice as sd
    except Exception as e:  # noqa: BLE001
        emit({'type': 'error', 'message': 'ASIO 后端不可用：payload 的 Python 未安装 sounddevice（' + repr(e)[:120] + '）'})
        return

    if np is None:
        emit({'type': 'error', 'message': '缺少 numpy，无法运行 ASIO 引擎'})
        return

    in_dev = None
    out_dev = None
    try:
        if args.input_device != '' and int(args.input_channels) > 0:
            in_dev = int(args.input_device)
        if args.output_device != '':
            out_dev = int(args.output_device)
    except Exception as e:  # noqa: BLE001
        emit({'type': 'error', 'message': '设备参数无效：' + str(e)})
        return

    if in_dev is None and out_dev is None:
        emit({'type': 'error', 'message': '需要至少选择输入或输出设备'})
        return

    # 校验所选设备的 hostapi 是否匹配（ASIO 一般是独占 hostapi）
    if args.hostapi != '':
        try:
            hi = int(args.hostapi)
            devs = sd.query_devices()
            for d in (in_dev, out_dev):
                if d is not None and 0 <= d < len(devs) and int(devs[d].get('hostapi', -1)) != hi:
                    emit({'type': 'error', 'message': '所选设备不属于指定的 ASIO hostapi（可能被其它程序占用或索引变化），请刷新设备后重选'})
                    return
        except Exception as e:  # noqa: BLE001
            emit({'type': 'error', 'message': '校验设备失败：' + repr(e)[:160]})
            return

    monitor = str(args.monitor) in ('1', 'true', 'True', 'yes')
    in_ch = int(args.input_channels) if in_dev is not None else 0
    out_ch = max(1, int(args.output_channels)) if (in_dev is not None or out_dev is not None) else 0

    last_emit = [0.0]
    ring = deque(maxlen=max(2048, int(args.samplerate * 0.05)))
    peak_hold = [0.0]

    def callback(indata, outdata, frames, t, status):
        try:
            now = time.time()
            if indata is not None and indata.size:
                x = indata[:, 0].astype(np.float32)
                ring.extend(x.tolist())
                rms = float(np.sqrt(np.mean(x * x)))
                peak = float(np.max(np.abs(x)))
                peak_hold[0] = max(peak_hold[0] * 0.92, peak)
                if outdata is not None:
                    if monitor:
                        # 输入监听：复制到输出（声道不足时重复）
                        for c in range(outdata.shape[1]):
                            src = indata[:, c % indata.shape[1]] if indata.shape[1] else np.zeros(frames, dtype=np.float32)
                            outdata[:, c] = src
                    else:
                        outdata.fill(0)
                if now - last_emit[0] >= 0.15:
                    last_emit[0] = now
                    f0 = estimate_f0(np.asarray(ring), args.samplerate)
                    emit({'type': 'level', 'rms': round(rms, 4), 'peak': round(peak_hold[0], 4), 'f0': round(f0, 1)})
                    peak_hold[0] = peak * 0.92
            else:
                if outdata is not None:
                    outdata.fill(0)
                if now - last_emit[0] >= 0.5:
                    last_emit[0] = now
                    emit({'type': 'idle'})
        except Exception as e:  # noqa: BLE001
            emit({'type': 'error', 'message': '回调异常：' + repr(e)[:160]})

    stream = None
    try:
        kwargs = dict(
            samplerate=args.samplerate,
            blocksize=args.blocksize,
            dtype='float32',
            callback=callback,
        )
        if in_dev is not None and out_dev is not None:
            kwargs['device'] = (in_dev, out_dev)
            kwargs['channels'] = (in_ch, max(1, out_ch))
            stream = sd.Stream(**kwargs)
        elif in_dev is not None:
            kwargs['device'] = in_dev
            kwargs['channels'] = (in_ch, 0)
            stream = sd.InputStream(**kwargs)
        else:
            kwargs['device'] = out_dev
            kwargs['channels'] = max(1, out_ch)
            stream = sd.OutputStream(**kwargs)
        stream.start()
        emit({'type': 'ready', 'samplerate': args.samplerate, 'blocksize': args.blocksize,
              'device': list(kwargs.get('device', [])) if isinstance(kwargs.get('device'), tuple) else kwargs.get('device')})
        while True:
            time.sleep(0.25)
    except Exception as e:  # noqa: BLE001
        emit({'type': 'error', 'message': '打开 ASIO 设备失败：' + repr(e)[:240] + '（若机架正占用 ASIO 驱动，请改用 WASAPI 共享 / 虚拟声卡回路）'})
    finally:
        try:
            if stream is not None:
                stream.stop()
                stream.close()
        except Exception:  # noqa: BLE001
            pass


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as e:  # noqa: BLE001
        emit({'type': 'error', 'message': repr(e)[:300]})
