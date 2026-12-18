# -*- coding: utf-8 -*-
"""构建 RVC faiss 检索索引（IndexFlatIP，L2 归一化；可选 IVF）。

输入二选一：
  --features <目录或 .npy>   使用训练产出的 HuBERT 特征（3_feature256 / 3_feature768 下的 .npy，形状 [T,dim]）
  --wavs <素材目录>          用 RVC 的 HuBERT（需要训练包的 torch）现场提取特征（--rvc 指向 RVC 根目录）
参数：
  --out <xxx.index> --version v1|v2 --dim 256|768 --mode flat|ivf --nlist 64 --meta <meta.json>
输出一行 JSON：{ok, out, dim, vectors, mode, version}
"""
import argparse
import json
import os
import sys


def emit(obj):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def collect_features(path):
    if os.path.isfile(path):
        return [path]
    out = []
    for root, dirs, names in os.walk(path):
        dirs[:] = [d for d in dirs if not d.startswith('.')]
        for n in sorted(names):
            if n.lower().endswith('.npy'):
                out.append(os.path.join(root, n))
    out.sort()
    return out


def collect_wavs(path):
    exts = ('.wav', '.flac', '.mp3', '.m4a', '.ogg', '.opus', '.aac', '.wma')
    if os.path.isfile(path):
        return [path]
    out = []
    for root, dirs, names in os.walk(path):
        dirs[:] = [d for d in dirs if not d.startswith('.')]
        for n in sorted(names):
            if n.lower().endswith(exts):
                out.append(os.path.join(root, n))
    out.sort()
    return out


def split_npy(path):
    """RVC 的 3_feature 目录里每个 .npy 可能是拼接特征；按 (T,dim) 或 (dim,T) 处理。"""
    import numpy as np
    a = np.load(path)
    a = np.squeeze(a).astype(np.float32)
    if a.ndim == 1:
        a = a.reshape(1, -1)
    if a.ndim != 2:
        return []
    return [a]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--features', default='')
    ap.add_argument('--wavs', default='')
    ap.add_argument('--rvc', default='')
    ap.add_argument('--out', required=True)
    ap.add_argument('--version', choices=['v1', 'v2'], default='v2')
    ap.add_argument('--dim', type=int, default=0)
    ap.add_argument('--mode', choices=['flat', 'ivf'], default='flat')
    ap.add_argument('--nlist', type=int, default=64)
    ap.add_argument('--meta', default='')
    ap.add_argument('--max-files', type=int, default=2000)
    args = ap.parse_args()

    try:
        import numpy as np
        import faiss
    except Exception as e:
        emit({'ok': False, 'error': '缺少依赖：' + repr(e)[:160]})
        return

    dim = int(args.dim or (256 if args.version == 'v1' else 768))
    vecs = []
    files_done = 0
    try:
        if args.wavs:
            if not args.rvc or not os.path.isdir(args.rvc):
                emit({'ok': False, 'error': '用 --wavs 提取特征需要 --rvc 指向 RVC 根目录（训练包）'})
                return
            sys.path.insert(0, args.rvc)
            os.chdir(args.rvc)
            import torch
            from infer.hubert import load_hubert_model, extract_hubert_features
            hdir = os.path.join(args.rvc, 'assets', 'hubert_base')
            if not os.path.isfile(os.path.join(hdir, 'config.json')):
                emit({'ok': False, 'error': '缺少 HuBERT 模型：assets/hubert_base'})
                return
            device = 'cuda' if torch.cuda.is_available() else 'cpu'
            model = load_hubert_model(device, False)
            wavs = collect_wavs(args.wavs)[: args.max_files]
            if not wavs:
                emit({'ok': False, 'error': '素材目录里没有音频文件'})
                return
            for w in wavs:
                try:
                    from audio_util import load_audio
                    y = load_audio(w, 16000, mono=True)
                    if y is None or y.size < 3200:
                        continue
                    bt = torch.from_numpy(y.astype(np.float32)).unsqueeze(0).to(device)
                    with torch.no_grad():
                        feats = extract_hubert_features(model, bt, args.version)
                    f = feats[0].detach().cpu().numpy().astype(np.float32)
                    if f.ndim == 2 and f.shape[0] > 0:
                        vecs.append(f)
                        files_done += 1
                except Exception:
                    continue
        elif args.features:
            files = collect_features(args.features)[: args.max_files]
            if not files:
                emit({'ok': False, 'error': '没有找到特征文件（.npy）'})
                return
            for p in files:
                try:
                    for f in split_npy(p):
                        if f.shape[1] != dim:
                            # 自动按另一种 dim 解释
                            if f.shape[0] == dim:
                                f = f.T
                            else:
                                continue
                        vecs.append(f)
                        files_done += 1
                except Exception:
                    continue
        else:
            emit({'ok': False, 'error': '需要 --features 或 --wavs'})
            return
    except Exception as e:
        emit({'ok': False, 'error': '提取特征失败：' + repr(e)[:200]})
        return

    if not vecs:
        emit({'ok': False, 'error': '没有可用特征（检查输入是否与 --dim/--version 匹配）'})
        return
    X = np.concatenate(vecs, axis=0).astype(np.float32)
    X[~np.isfinite(X)] = 0.0
    n, d = int(X.shape[0]), int(X.shape[1])
    faiss.normalize_L2(X)
    if args.mode == 'ivf' or (n > 50000 and args.mode != 'flat'):
        nlist = max(1, min(int(args.nlist), max(1, n // 39)))
        quantizer = faiss.IndexFlatIP(d)
        index = faiss.IndexIVFFlat(quantizer, d, nlist, faiss.METRIC_INNER_PRODUCT)
        index.train(X)
        index.add(X)
        used_mode = 'ivf'
    else:
        index = faiss.IndexFlatIP(d)
        index.add(X)
        used_mode = 'flat'
    out = os.path.abspath(args.out)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    try:
        faiss.write_index(index, out)
    except Exception:
        # faiss 在 Windows 上用 ANSI 路径打开文件，中文路径会失败 → 先写临时 ASCII 路径再移动
        import tempfile, shutil
        fd_tmp, tmp_idx = tempfile.mkstemp(suffix='.index')
        os.close(fd_tmp)
        faiss.write_index(index, tmp_idx)
        if os.path.exists(out):
            os.remove(out)
        shutil.move(tmp_idx, out)
    info = {'ok': True, 'out': out, 'dim': d, 'vectors': int(index.ntotal), 'mode': used_mode,
            'version': args.version, 'files': files_done}
    if args.meta:
        try:
            mp = os.path.abspath(args.meta)
            old = {}
            if os.path.isfile(mp):
                try:
                    old = json.load(open(mp, 'r', encoding='utf-8'))
                except Exception:
                    old = {}
            old.update({'dim': d, 'version': args.version, 'has_index': True, 'index_vectors': int(index.ntotal),
                        'index_mode': used_mode})
            with open(mp, 'w', encoding='utf-8') as fh:
                json.dump(old, fh, ensure_ascii=False, indent=2)
            info['meta'] = mp
        except Exception:
            pass
    emit(info)


if __name__ == '__main__':
    main()
