# -*- coding: utf-8 -*-
"""探测音频后端（sounddevice：WASAPI / ASIO / WDM-KS / MME 等 hostapi 与设备）
用法: python audio_probe.py [--payload DIR]
输出一行 JSON:
  {"ok":true,"sounddevice":true,"version":"0.5.x","hostapis":[...],"devices":[...],"asio":[0]}
  或未安装时:
  {"ok":true,"sounddevice":false,"reason":"...","hostapis":[],"devices":[],"asio":[]}
"""
import argparse
import json
import sys


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--payload', default='')
    ap.parse_args()

    try:
        import sounddevice as sd
    except Exception as e:  # noqa: BLE001
        emit({
            'ok': True,
            'sounddevice': False,
            'reason': 'payload 的 Python 未安装 sounddevice（可选安装：pip install sounddevice），ASIO 后端不可用',
            'hostapis': [],
            'devices': [],
            'asio': []
        })
        return

    hostapis = []
    try:
        for i, h in enumerate(sd.query_hostapis()):
            hostapis.append({
                'index': i,
                'name': h.get('name') or '',
                'deviceCount': int(h.get('device_count') or 0),
                'defaultInputDevice': int(h.get('default_input_device', -1)),
                'defaultOutputDevice': int(h.get('default_output_device', -1)),
            })
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'sounddevice': True, 'error': 'query_hostapis: ' + repr(e)[:200], 'hostapis': [], 'devices': [], 'asio': []})
        return

    devices = []
    try:
        for i, d in enumerate(sd.query_devices()):
            devices.append({
                'index': i,
                'name': d.get('name') or '',
                'hostapi': int(d.get('hostapi') or 0),
                'maxInputChannels': int(d.get('max_input_channels') or 0),
                'maxOutputChannels': int(d.get('max_output_channels') or 0),
                'defaultSampleRate': float(d.get('default_samplerate') or 0),
            })
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'sounddevice': True, 'error': 'query_devices: ' + repr(e)[:200], 'hostapis': hostapis, 'devices': [], 'asio': []})
        return

    asio = [h['index'] for h in hostapis if 'asio' in (h.get('name') or '').lower()]
    emit({
        'ok': True,
        'sounddevice': True,
        'version': getattr(sd, '__version__', ''),
        'hostapis': hostapis,
        'devices': devices,
        'asio': asio
    })


if __name__ == '__main__':
    try:
        main()
    except Exception as e:  # noqa: BLE001
        emit({'ok': False, 'sounddevice': False, 'error': repr(e)[:300]})
