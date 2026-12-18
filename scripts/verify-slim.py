# -*- coding: utf-8 -*-
"""精简基础包最终校验：基础脚本不得 import torch/librosa；Electron 不得依赖旧 runtime\\Scripts\\python.exe；
同时检查精简 payload 关键文件与训练包清单一致性。用法: python scripts/verify-slim.py [--slim DIR] [--train-manifest FILE]"""
import argparse
import hashlib
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--slim', default=r'E:\Koason\01_项目开发\_slim\payload')
    ap.add_argument('--train-manifest', default=r'E:\Koason\01_项目开发\_train_pack\training-manifest.json')
    ap.add_argument('--app-dir', default='', help='最终打包产物 resources/app 目录（检查无 _slim 引用 / sitecustomize）')
    args = ap.parse_args()
    fails = []
    py_dir = os.path.join(ROOT, 'electron', 'py')
    pat = re.compile(r'^\s*(import|from)\s+(torch|librosa)\b|(?:^|\W)(torch|librosa)\.', re.M)
    for dirpath, _, names in os.walk(py_dir):
        for n in names:
            if not n.endswith('.py'):
                continue
            fp = os.path.join(dirpath, n)
            if n in ('rvc_from_weight.py', 'export_onnx.py', 'build_index.py'):
                continue
            txt = open(fp, 'r', encoding='utf-8').read()
            for m in pat.finditer(txt):
                line = txt[:m.start()].count('\n') + 1
                fails.append('基础脚本仍引用 torch/librosa：%s:%d' % (os.path.relpath(fp, ROOT), line))
    # Electron 主进程 / 预加载不得把旧 runtime\Scripts\python.exe 当基础解释器；只允许兼容兜底存在
    for rel in ('electron/main.js', 'electron/preload.js', 'electron/sing.js', 'electron/singmic.js', 'electron/voices.js', 'electron/sharedModels.js'):
        txt = open(os.path.join(ROOT, rel), 'r', encoding='utf-8').read()
        if "runtime\\Scripts" not in txt and "runtime', 'Scripts'" not in txt and 'runtime/Scripts' not in txt:
            continue
        # 只允许 main.js 里的旧布局兜底
        if rel != 'electron/main.js':
            fails.append('不应引用旧 runtime\\Scripts\\python.exe：' + rel)
    # 精简 payload 布局检查
    p = args.slim
    def need(rel, label):
        if not os.path.exists(os.path.join(p, rel)):
            fails.append('精简 payload 缺少：' + label + '（' + rel + '）')
    has_py = False
    if os.path.isdir(os.path.join(p, '.python')):
        for d in os.listdir(os.path.join(p, '.python')):
            if os.path.isfile(os.path.join(p, '.python', d, 'python.exe')):
                has_py = True
    if not has_py:
        fails.append('精简 payload 缺少 .python/*/python.exe')
    need(os.path.join('runtime', 'ffmpeg.exe'), 'ffmpeg')
    need(os.path.join('runtime', 'Lib', 'site-packages', 'onnxruntime'), 'onnxruntime(CPU)')
    need(os.path.join('runtime', 'Lib', 'site-packages', 'pyworld'), 'pyworld')
    need(os.path.join('runtime', 'Lib', 'site-packages', 'faiss'), 'faiss')
    need(os.path.join('runtime', 'Lib', 'site-packages', 'numpy'), 'numpy')
    need(os.path.join('runtime', 'Lib', 'site-packages', 'scipy'), 'scipy')
    for bad in ('torch', 'librosa', 'transformers', 'funasr', 'modelscope', 'gradio'):
        if os.path.exists(os.path.join(p, 'runtime', 'Lib', 'site-packages', bad)):
            fails.append('精简 payload 仍包含不应有的包：' + bad)
    for bad in ('Scripts',):
        if os.path.exists(os.path.join(p, 'runtime', bad)):
            fails.append('精简 payload runtime 不应含 ' + bad)
    if os.path.exists(os.path.join(p, 'runtime', 'Lib', 'site-packages', 'sitecustomize.py')):
        fails.append('精简 payload 残留 sitecustomize.py 验证钩子')
    for dirpath, dirnames, names in os.walk(p):
        for n in names:
            if n == 'sitecustomize.py':
                fails.append('payload 内残留 sitecustomize.py：' + os.path.join(dirpath, n))
            if n.lower().endswith(('.py', '.pth', '.json', '.cfg', '.ini', '.txt')):
                fp = os.path.join(dirpath, n)
                try:
                    txt = open(fp, 'r', encoding='utf-8', errors='ignore').read()
                except Exception:
                    continue
                if '_slim' in txt:
                    fails.append('payload 文本文件仍含 _slim 路径引用：' + os.path.relpath(fp, p))
    # 最终打包产物检查
    if args.app_dir:
        app = args.app_dir
        if not os.path.isdir(app):
            fails.append('打包产物 app 目录不存在：' + app)
        else:
            for dirpath, dirnames, names in os.walk(app):
                dirnames[:] = [d for d in dirnames if d != 'node_modules']
                for n in names:
                    if n == 'sitecustomize.py':
                        fails.append('打包产物残留 sitecustomize.py：' + os.path.join(dirpath, n))
                    if n.lower().endswith(('.js', '.mjs', '.cjs', '.html')):
                        fp = os.path.join(dirpath, n)
                        txt = open(fp, 'r', encoding='utf-8', errors='ignore').read()
                        if '_slim' in txt:
                            fails.append('打包产物含 _slim 路径引用：%s' % os.path.relpath(fp, app))
    # 训练包清单检查
    tm = args.train_manifest
    if os.path.isfile(tm):
        m = json.load(open(tm, 'r', encoding='utf-8-sig'))
        arch = os.path.join(os.path.dirname(tm), m.get('archive', ''))
        if os.path.isfile(arch):
            st = os.stat(arch)
            if int(m.get('size', -1)) != st.st_size:
                fails.append('训练包 size 与归档不符：manifest=%s file=%s' % (m.get('size'), st.st_size))
            h = hashlib.sha256()
            with open(arch, 'rb') as fh:
                for chunk in iter(lambda: fh.read(8 << 20), b''):
                    h.update(chunk)
            if m.get('sha256', '').lower() != h.hexdigest().lower():
                fails.append('训练包 sha256 与归档不符')
            for f in m.get('files', []):
                if not f:
                    continue
        else:
            fails.append('训练包归档不存在：' + arch)
    else:
        fails.append('训练包清单不存在：' + tm)
    print('verify-slim: checks done, failures=%d' % len(fails))
    for f in fails:
        print('FAIL:', f)
    if not fails:
        print('PASS: 基础脚本无 torch/librosa 引用；精简 payload 布局完整；训练包清单 size/sha 与归档一致')
    return 1 if fails else 0


if __name__ == '__main__':
    sys.exit(main())
