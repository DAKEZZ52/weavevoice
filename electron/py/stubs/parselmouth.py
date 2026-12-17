# -*- coding: utf-8 -*-
"""parselmouth 兜底占位模块。

RVC 的 train/dataset/extract_f0.py 顶部无条件 `import parselmouth`，但只有 pm 音高方法
会用到 parselmouth.Sound；训练流程用的是 rmvpe，不依赖它。
程序自装的 RVC 环境若没装 praat-parselmouth（或旧版本 .pylibs 不完整），这里提供一个
最小占位，避免 import 阶段直接 ModuleNotFoundError；真的调用 pm 方法时给出明确错误。
"""


class Sound:
    def __init__(self, *args, **kwargs):
        raise RuntimeError('当前 RVC 环境缺少 parselmouth（praat-parselmouth），无法使用 pm 音高方法；请改用 rmvpe')


class ParselmouthError(Exception):
    pass
