// RVC 训练流水线：切分 → 特征 → 训练 → 索引
// 由 main.js 调用：require('./rvctrain')({...})
const { spawn } = require('child_process');

module.exports = function setupRvcTrain(ctx) {
  const { ipcMain, send, rvcRoot, payloadRoot, fs, path, log, app, coverOutputDir } = ctx;
  ctx.coverOutputDir = coverOutputDir;
  // 训练根目录：优先训练包里的 RVC；否则退回配置的 RVC 环境（开发/兼容路径）
  function trainRoot() {
    try { const r = ctx.trainingRvcRoot && ctx.trainingRvcRoot(); if (r) return r; } catch (_) {}
    return rvcRoot();
  }
  let proc = null;
  let canceled = false;

  const say = (stage, extra) => send('rvctrain:progress', Object.assign({ stage }, extra || {}));
  const line = (msg) => {
    try { send('rvctrain:log', String(msg)); } catch (_) {}
    try { ctx.coverLog && ctx.coverLog('[训练] ' + msg); } catch (_) {}
  };

  function pythonFor(root) {
    const local = fs.existsSync(path.join(root, '.weavevoice-rvc.json'));
    const venv = path.join(root, '.venv', 'Scripts', 'python.exe');
    if (local) {
      const pr = payloadRoot();
      const rt = ctx.pythonRuntime(pr);
      // 程序自装 RVC 把训练依赖（parselmouth / faiss 等 wheels）装到了 <rvc>\.pylibs；
      // 之前训练流程漏加这个目录 → 报 No module named 'parselmouth'（推理流程 main.js/sing.js 已加）
      const libs = path.join(root, '.pylibs');
      const parts = [];
      if (rt.useBase && rt.site) parts.push(rt.site);
      if (fs.existsSync(libs)) parts.push(libs);
      return { exe: rt.exe, site: parts.join(';') };
    }
    return { exe: venv, site: '' };
  }

  // 组装训练用 PYTHONPATH：RVC 根 + 解释器 site-packages/.pylibs + 兜底占位模块目录
  function pyPath(root, site) {
    const parts = [root];
    if (site) parts.push(site);
    const stubDir = path.join(__dirname, 'py', 'stubs');
    try { if (fs.existsSync(stubDir)) parts.push(stubDir); } catch (_) {}
    return parts.join(';');
  }

  function run(exe, args, root, site, onLine) {
    return new Promise((resolve) => {
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
        RVC_CUDA_GRAPH: '0',
        PATH: path.join(payloadRoot(), 'runtime') + ';' + process.env.PATH,
        PYTHONPATH: pyPath(root, site)
      });
      const p = spawn(exe, args, { cwd: root, env, windowsHide: true });
      proc = p;
      let out = '';
      const handle = (d) => {
        const text = String(d);
        out += text;
        text.split(/\r?\n/).filter(Boolean).forEach((l) => onLine && onLine(l.trim()));
      };
      p.stdout.on('data', handle);
      p.stderr.on('data', handle);
      p.on('close', (code) => { proc = null; resolve({ code, out }); });
    });
  }

  // 生成 filelist.txt 与 config.json（训练脚本需要）
  function writeFilelistAndConfig(root, expDir, opts) {
    const gt = path.join(expDir, '0_gt_wavs');
    const names = fs.readdirSync(gt).filter((f) => f.toLowerCase().endsWith('.wav')).map((f) => f.replace(/\.wav$/i, ''));
    const rows = [];
    let miss = 0;
    for (const n of names) {
      const wav = path.join(gt, n + '.wav').replace(/\\/g, '/');
      const fea = path.join(expDir, '3_feature768', n + '.npy').replace(/\\/g, '/');
      const f0a = path.join(expDir, '2a_f0', n + '.wav.npy').replace(/\\/g, '/');
      const f0b = path.join(expDir, '2b-f0nsf', n + '.wav.npy').replace(/\\/g, '/');
      if (fs.existsSync(fea) && fs.existsSync(f0a) && fs.existsSync(f0b)) rows.push([wav, fea, f0a, f0b, '0'].join('|'));
      else miss += 1;
    }
    fs.writeFileSync(path.join(expDir, 'filelist.txt'), rows.join('\n'), 'utf8');

    const tmplPath = path.join(root, 'configs', opts.sr === 48000 ? path.join('v2', '48k.json') : path.join('v1', '40k.json'));
    const cfg = JSON.parse(fs.readFileSync(tmplPath, 'utf8'));
    cfg.model = cfg.model || {};
    cfg.model.name = opts.name;
    cfg.model.version = 'v2';
    cfg.model.if_f0 = 1;
    cfg.train = cfg.train || {};
    cfg.train.epochs = opts.epochs;
    cfg.train.batch_size = opts.batch;
    cfg.data = cfg.data || {};
    cfg.data.num_workers = 0;                     // Windows 下多进程加载器会死锁
    cfg.data.training_files = path.join(expDir, 'filelist.txt').replace(/\\/g, '/');
    fs.writeFileSync(path.join(expDir, 'config.json'), JSON.stringify(cfg, null, 4), 'utf8');
    return { total: names.length, usable: rows.length, miss };
  }

  // 快速试唱：用刚训好的模型转一小段素材，直接听效果
  ipcMain.handle('rvctrain:preview', async (_e, opts) => {
    const root = trainRoot();
    if (!root) return { ok: false, error: '还没装 RVC 环境' };
    const name = String((opts && opts.name) || '').toLowerCase().replace(/[^a-z0-9_\-]/g, '');
    if (!name) return { ok: false, error: '音色名无效' };
    const model = path.join(root, 'assets', 'weights', name + '.pth');
    if (!fs.existsSync(model)) return { ok: false, error: '找不到模型 ' + name + '.pth' };
    const expDir = path.join(root, 'logs', name);
    const gt = path.join(expDir, '0_gt_wavs');
    if (!fs.existsSync(gt)) return { ok: false, error: '这个音色没有训练素材目录' };
    const wavs = fs.readdirSync(gt).filter((f) => f.toLowerCase().endsWith('.wav'));
    if (!wavs.length) return { ok: false, error: '素材目录里没有 wav' };
    const src = path.join(gt, wavs[0]);
    const idxDir = path.join(root, 'assets', 'indices');
    const idxName = fs.existsSync(idxDir) ? fs.readdirSync(idxDir).filter((f) => f.startsWith(name) && f.endsWith('.index')).sort().pop() : '';
    const outDir = ctx.coverOutputDir ? ctx.coverOutputDir() : path.join(root, 'output');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const out = path.join(outDir, '试唱_' + name + '_' + stamp + '.wav');
    const { exe, site } = pythonFor(root);
    const args = ['-u', '-m', 'infer.cli', '--input', src, '--output', out, '--model', name + '.pth', '--f0-method', 'rmvpe', '--protect', '0.4', '--pitch', '0'];
    if (idxName) args.push('--index', path.join(idxDir, idxName), '--index-rate', '0.6');
    const r = await run(exe, args, root, site, (l) => line(l));
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: (r.out || '').slice(-300) || '试唱失败' };
    return { ok: true, path: out };
  });
  ipcMain.handle('rvctrain:support', () => {
    const packOk = !ctx.packInstalled || ctx.packInstalled();
    const root = trainRoot();
    if (!packOk) return { ok: false, needPack: true, error: '训练包未安装：请先在训练页安装训练包（或导入已有模型唱歌）', has40k: false, has48k: false };
    if (!root) return { ok: false, error: '还没装 RVC 环境', has40k: false, has48k: false };
    const ok = fs.existsSync(path.join(root, 'train', 'preprocess.py'));
    const pre = path.join(root, 'assets', 'pretrained_v2');
    const has40k = fs.existsSync(path.join(pre, 'f0G40k.pth')) && fs.existsSync(path.join(pre, 'f0D40k.pth'));
    const has48k = fs.existsSync(path.join(pre, 'f0G48k.pth')) && fs.existsSync(path.join(pre, 'f0D48k.pth'));
    return {
      ok: ok && (has40k || has48k),
      root,
      hasTrain: ok,
      has40k,
      has48k,
      error: !ok ? '当前 RVC 包不含训练组件' : ((has40k || has48k) ? '' : '缺少训练底模（assets/pretrained_v2）')
    };
  });

  ipcMain.handle('rvctrain:list', () => {
    const root = trainRoot();
    if (!root) return { ok: false, exps: [] };
    const dir = path.join(root, 'logs');
    const wdir = path.join(root, 'assets', 'weights');
    const exps = [];
    const seen = new Set();
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        let st;
        try { st = fs.statSync(full); } catch (_) { continue; }
        if (!st.isDirectory()) continue;
        const hasConfig = fs.existsSync(path.join(full, 'config.json'));
        const ckpts = fs.readdirSync(full).filter((f) => /^G_.*\.pth$/.test(f));
        const hasFinal = fs.existsSync(path.join(wdir, name + '.pth'));
        if (!hasConfig && !ckpts.length && !hasFinal) continue; // 空文件夹/脏目录不显示
        seen.add(name);
        exps.push({
          name, hasConfig,
          ckptCount: ckpts.length,
          canResume: ckpts.length > 0,
          hasFinal,
          fromWeight: false,
          mtime: st.mtimeMs
        });
      }
    }
    // 只有最终权重、没有训练目录的音色（例如别人训练好发给你的 .pth）也要列出来，才能用「权重加训」
    if (fs.existsSync(wdir)) {
      for (const f of fs.readdirSync(wdir)) {
        if (!/\.pth$/i.test(f)) continue;
        const name = f.replace(/\.pth$/i, '');
        if (seen.has(name)) continue;
        let mt = 0;
        try { mt = fs.statSync(path.join(wdir, f)).mtimeMs; } catch (_) {}
        exps.push({ name, hasConfig: false, ckptCount: 0, canResume: false, hasFinal: true, fromWeight: true, mtime: mt });
      }
    }
    exps.sort((a, b) => b.mtime - a.mtime);
    return { ok: true, exps };
  });

  ipcMain.handle('rvctrain:cancel', () => {
    canceled = true;
    if (proc) { try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {} }
    return { ok: true };
  });

  // 最新检查点文件名（与 RVC 的 utils.latest_checkpoint_path 同规则：取文件名里数字最大的）
  function latestCkptName(expDir, prefix) {
    try {
      const list = fs.readdirSync(expDir).filter((f) => new RegExp('^' + prefix + '_.*\\.pth$').test(f));
      if (!list.length) return '';
      const num = (f) => parseInt((f.match(/\d+/) || ['0'])[0], 10) || 0;
      list.sort((a, b) => num(b) - num(a));
      return list[0];
    } catch (_) { return ''; }
  }

  // 读检查点里的 epoch（save_checkpoint 把 epoch 存在 iteration 字段）；torch.load 一次 3~10 秒
  function ckptIteration(exe, site, root, file) {
    return new Promise((resolve) => {
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        PATH: path.join(payloadRoot(), 'runtime') + ';' + process.env.PATH,
        PYTHONPATH: pyPath(root, site)
      });
      const code = "import torch,sys;c=torch.load(sys.argv[1],map_location='cpu',weights_only=False);print('ITER='+str(c.get('iteration') or 0))";
      let out = '';
      let p;
      try { p = spawn(exe, ['-c', code, file], { cwd: root, env, windowsHide: true }); }
      catch (_) { resolve(0); return; }
      p.stdout.on('data', (d) => { out += String(d); });
      p.stderr.on('data', (d) => { out += String(d); });
      p.on('error', () => resolve(0));
      p.on('close', () => { const m = /ITER=(\d+)/.exec(out); resolve(m ? Number(m[1]) : 0); });
    });
  }

  // 把「只有最终权重 .pth」（别人训练好发来的）转成 train.train 能直接加载的预训练生成器完整检查点。
  // 返回 { ok, sr, f0, version, updated, out }；需要在 RVC 的 python 环境里跑（有 torch）。
  function convertWeightToFull(exe, site, root, weightFile, outFile) {
    return new Promise((resolve) => {
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        PATH: path.join(payloadRoot(), 'runtime') + ';' + process.env.PATH,
        PYTHONPATH: pyPath(root, site)
      });
      const script = path.join(__dirname, 'py', 'rvc_from_weight.py');
      const preDir = path.join(root, 'assets', 'pretrained_v2');
      let out = '';
      let p;
      try { p = spawn(exe, ['-u', script, weightFile, outFile, preDir], { cwd: root, env, windowsHide: true }); }
      catch (_) { resolve({ ok: false, error: '无法启动 Python 转换权重' }); return; }
      p.stdout.on('data', (d) => { out += String(d); });
      p.stderr.on('data', (d) => { out += String(d); });
      p.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
      p.on('close', () => {
        const lines = out.split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try { const j = JSON.parse(lines[i]); resolve(j); return; } catch (_) {}
        }
        resolve({ ok: false, error: '转换最终权重失败：' + (out.slice(-200) || '未知') });
      });
    });
  }

  ipcMain.handle('rvctrain:start', async (_e, opts) => {
    if (proc) return { ok: false, error: '已有任务在跑' };
    if (ctx.isGpuBusy && ctx.isGpuBusy()) return { ok: false, error: '有其它任务在运行（翻唱/K歌），请等它结束再训练' };
    if (ctx.packInstalled && !ctx.packInstalled()) return { ok: false, needPack: true, error: '训练包未安装：请先在训练页安装训练包（或导入已有模型唱歌）' };
    const root = trainRoot();
    if (!root) return { ok: false, error: '还没装 RVC 环境' };
    if (!fs.existsSync(path.join(root, 'train', 'preprocess.py'))) return { ok: false, error: '当前 RVC 包不含训练组件' };

    const resume = !!(opts && opts.resume);
    const inputDir = String((opts && opts.inputDir) || '');
    const name = String((opts && opts.name) || '').trim().toLowerCase().replace(/[^a-z0-9_\-]/g, '');
    if (!name) return { ok: false, error: '音色名只能用英文/数字/下划线' };
    if (!resume && (!inputDir || !fs.existsSync(inputDir))) return { ok: false, error: '素材目录不存在' };
    if (resume && inputDir && !fs.existsSync(inputDir)) return { ok: false, error: '新增素材目录不存在' };

    const expDir = path.join(root, 'logs', name);
    const weightFile = path.join(root, 'assets', 'weights', name + '.pth');
    const hasWeightFile = fs.existsSync(weightFile);

    // 全新训练不能复用已有检查点/权重的音色名：RVC 的 train.py 会自动从该目录的最新检查点续跑，且最终会覆盖同名权重
    if (!resume) {
      const oldG = latestCkptName(expDir, 'G');
      const oldD = latestCkptName(expDir, 'D');
      if ((oldG && oldD) || hasWeightFile) {
        return { ok: false, error: '音色「' + name + '」已经有模型权重或训练检查点。要给它增添数据请点左边「已有音色」选它加训；要用新素材从头训练请换一个音色名' };
      }
    }

    let sr = Number(opts && opts.sr) === 40000 ? 40000 : 48000;
    const batch = Math.max(1, Math.min(8, Number(opts && opts.batch) || 3));
    const np = Math.max(2, Math.min(12, Number(opts && opts.threads) || 6));
    const addEpochs = Math.max(10, Math.min(500, Number(opts && opts.epochs) || 120));
    const { exe, site } = pythonFor(root);

    let gCkpt = '';
    let dCkpt = '';
    let baseEpoch = 0;
    let fromWeight = false; // 只有最终权重、没有训练检查点：用新素材建数据集，再从该权重起步微调
    let fullG = '';         // 由最终权重转换出的完整生成器检查点（作为 -pg 传给 train.train）
    let backupWeight = '';  // fromWeight 模式下的原权重备份路径
    if (resume) {
      gCkpt = latestCkptName(expDir, 'G');
      dCkpt = latestCkptName(expDir, 'D');
      if (!gCkpt || !dCkpt) {
        if (hasWeightFile) {
          if (!inputDir || !fs.existsSync(inputDir)) {
            return { ok: false, error: '「' + name + '」只有最终权重、没有训练检查点：加训需要选择新素材文件夹（会用这些素材训练并从该权重起步）' };
          }
          fromWeight = true;
          baseEpoch = 0;
        } else {
          return { ok: false, error: '「' + name + '」没有可续训的检查点或权重文件' };
        }
      } else {
        // 续训沿用该音色原来的采样率，避免和已有特征不匹配
        try {
          const old = JSON.parse(fs.readFileSync(path.join(expDir, 'config.json'), 'utf8'));
          const oldSr = Number(old && old.data && old.data.sampling_rate);
          if (oldSr === 40000 || oldSr === 48000) sr = oldSr;
        } catch (_) {}
        line('读取「' + name + '」检查点进度（' + gCkpt + '）…');
        baseEpoch = await ckptIteration(exe, site, root, path.join(expDir, gCkpt));
        if (!baseEpoch) return { ok: false, error: '读取检查点进度失败，无法续训' };
      }
    }
    if (fromWeight) {
      fs.mkdirSync(expDir, { recursive: true });
      say('train', { percent: 3 });
      line('读取最终权重「' + name + '.pth」，转换为可继续训练的生成器检查点…');
      const outFull = path.join(expDir, 'from_weight_g.pth');
      const info = await convertWeightToFull(exe, site, root, weightFile, outFull);
      if (!info || !info.ok) return { ok: false, error: (info && info.error) || '最终权重转换失败' };
      if (info.sr === 40000 || info.sr === 48000) sr = info.sr;
      fullG = outFull;
      line('权重转换完成：采样率 ' + sr + '，可用参数 ' + info.updated + '/' + info.keys);
    }
    const srTag = sr === 48000 ? '48k' : '40k';
    const srWeights = path.join(root, 'assets', 'pretrained_v2', sr === 48000 ? 'f0G48k.pth' : 'f0G40k.pth');
    const srD = path.join(root, 'assets', 'pretrained_v2', sr === 48000 ? 'f0D48k.pth' : 'f0D40k.pth');
    if (!resume && !fs.existsSync(srWeights)) return { ok: false, error: '缺少 ' + srTag + ' 训练底模，请换另一个采样率' };
    if (fromWeight) {
      if (!fs.existsSync(srWeights) || !fs.existsSync(srD)) return { ok: false, error: '缺少 ' + srTag + ' 训练底模（f0G/f0D），无法从最终权重加训' };
      // 训练结束会覆盖同名权重，先把原权重备份到训练目录
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const backup = path.join(expDir, 'original_weight_' + stamp + '.pth');
      try { fs.copyFileSync(weightFile, backup); backupWeight = backup; line('已备份原权重：' + backup); } catch (e) { return { ok: false, error: '备份原权重失败：' + (e.message || e) }; }
    }
    fs.mkdirSync(expDir, { recursive: true }); // 校验通过后再建目录
    // RVC 的 train.py 从检查点里的 epoch 接着跑，-te 与 config.train.epochs 都是“绝对总轮数”
    const totalEpochs = fromWeight ? addEpochs : (resume ? baseEpoch + addEpochs : addEpochs);

    canceled = false;
    if (resume) {
      if (fromWeight) line('权重加训「' + name + '」：只有最终权重，用新素材训练，共 ' + totalEpochs + ' 轮（从该权重起步）');
      else line('加训「' + name + '」：从 epoch ' + baseEpoch + ' 继续，追加 ' + addEpochs + ' 轮 → 目标 ' + totalEpochs + ' 轮' + (inputDir ? '；并入新素材 ' + inputDir : '；不新增素材'));
    } else {
      line('开始训练：' + name + ' / ' + srTag + ' / ' + totalEpochs + ' 轮 / batch ' + batch);
    }

    try {
      let r = null;
      const needDataSteps = !resume || !!inputDir;
      if (needDataSteps) {
        // 1) 切分
        // 注意：RVC 的 preprocess 切片文件名是按“素材目录内序号”生成的（0_1.wav、1_1.wav…），
        // 加训直接切进旧实验目录会覆盖旧切片；所以续训 + 新素材先切到临时目录，
        // 再带唯一前缀挪进正式目录（0_gt_wavs 与 1_16k_wavs 同名配对）。
        const mergeStage = resume && !fromWeight;
        const stageDir = mergeStage ? path.join(expDir, '_incoming_' + Date.now()) : expDir;
        if (mergeStage) fs.mkdirSync(stageDir, { recursive: true });
        say('slice', { percent: 5 });
        line((resume && !fromWeight ? '① 新素材切分并入「' + name + '」' : '① 切分素材') + '（3.7 秒片段 → ' + srTag + '）');
        r = await run(exe, ['-u', '-m', 'train.preprocess', inputDir, String(sr), String(np), stageDir, 'False', '3.7'], root, site,
          (l) => { if (/切分|切片|完成|失败|Error|Traceback/.test(l)) line(l); });
        if (canceled) return { ok: false, error: '已取消' };
        if (r.code !== 0) return { ok: false, error: '切分失败：' + r.out.slice(-300) };
        if (mergeStage) {
          const prefix = 'add' + Date.now().toString(36) + '_';
          let moved = 0;
          for (const sub of ['0_gt_wavs', '1_16k_wavs']) {
            const srcSub = path.join(stageDir, sub);
            const dstSub = path.join(expDir, sub);
            if (!fs.existsSync(srcSub)) continue;
            fs.mkdirSync(dstSub, { recursive: true });
            for (const f of fs.readdirSync(srcSub)) {
              if (!/\.wav$/i.test(f)) continue;
              fs.copyFileSync(path.join(srcSub, f), path.join(dstSub, prefix + f));
              moved += 1;
            }
          }
          try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) {}
          if (!moved) return { ok: false, error: '新素材没有切出可用的切片（可能全是静音或太短）' };
          line('新素材已并入：' + prefix + '*.wav（' + moved + ' 个文件，旧切片保留）');
        }

        // 2) F0（音高）——脚本会自动跳过已有特征的旧切片
        say('f0', { percent: 20 });
        line('② 提取音高（rmvpe，已有特征的旧切片自动跳过）');
        r = await run(exe, ['-u', '-m', 'train.dataset.extract_f0', 'cuda', '1', '0', '0', expDir, 'True'], root, site,
          (l) => { if (/F0|完成|失败/.test(l)) line(l); });
        if (canceled) return { ok: false, error: '已取消' };
        if (r.code !== 0) return { ok: false, error: '音高提取失败：' + r.out.slice(-300) };

        // 3) HuBERT 特征
        say('feature', { percent: 35 });
        line('③ 提取音色特征（HuBERT，已有特征的旧切片自动跳过）');
        r = await run(exe, ['-u', '-m', 'train.dataset.extract_hubert_feature', 'cuda', '1', '0', '0', expDir, 'v2', 'True'], root, site,
          (l) => { if (/HuBERT|完成|失败/.test(l)) line(l); });
        if (canceled) return { ok: false, error: '已取消' };
        if (r.code !== 0) return { ok: false, error: '特征提取失败：' + r.out.slice(-300) };
      }
      // 4) 训练：每次重写 filelist（含旧 + 新切片）与 config（绝对轮数）
      const meta = writeFilelistAndConfig(root, expDir, { name, sr, epochs: totalEpochs, batch });
      line('素材 ' + meta.total + ' 段，可用 ' + meta.usable + ' 段' + (meta.miss ? ('，缺特征 ' + meta.miss) : ''));
      say('train', { percent: 45 });
      line('④ 开始训练，共 ' + totalEpochs + ' 轮（每 5 轮存档）' + (resume && !fromWeight ? '；从 ' + baseEpoch + ' 轮接着跑' : (fromWeight ? '；从最终权重起步' : '')));
      const pgArg = fromWeight ? fullG : (resume ? path.join('logs', name, gCkpt) : ('assets/pretrained_v2/f0G' + srTag + '.pth'));
      const pdArg = fromWeight ? ('assets/pretrained_v2/f0D' + srTag + '.pth') : (resume ? path.join('logs', name, dCkpt) : ('assets/pretrained_v2/f0D' + srTag + '.pth'));
      const trainArgs = (bs) => ['-u', '-m', 'train.train',
        '-e', name, '-sr', srTag, '-f0', '1', '-bs', String(bs), '-g', '0',
        '-te', String(totalEpochs), '-se', '5',
        '-pg', pgArg,
        '-pd', pdArg,
        '-l', '1', '-c', '0', '-sw', resume ? '0' : '1', '-v', 'v2'];
      let usedBatch = batch;
      r = await run(exe, trainArgs(batch), root, site,
        (l) => { if (/轮次|loss|保存|完成|失败/.test(l)) line(l); });
      // 显存不足：自动降一档重试一次
      if (r.code !== 0 && /out of memory|CUDA error|OutOfMemory/i.test(r.out) && batch > 1) {
        const smaller = Math.max(1, batch - 1);
        usedBatch = smaller;
        line('显存不足，自动降到 batch ' + smaller + ' 重试…');
        r = await run(exe, trainArgs(smaller), root, site,
          (l) => { if (/轮次|loss|保存|完成|失败/.test(l)) line(l); });
      }
      if (canceled) return { ok: false, error: '已取消' };
      if (r.code !== 0) return { ok: false, error: '训练失败：' + r.out.slice(-400) };

      // 训练指标：从 train.train 输出里解析最低 loss_gen / loss_disc 及对应轮次
      let bestGen = null;
      let bestDisc = null;
      let bestEpoch = 0;
      {
        let curEpoch = baseEpoch;
        for (const ln of String(r.out || '').split(/\r?\n/)) {
          const em = /轮次：\s*(\d+)/.exec(ln);
          if (em) curEpoch = Number(em[1]);
          const lm = /loss_disc=([\d.]+),\s*loss_gen=([\d.]+)/.exec(ln);
          if (lm) {
            const d = Number(lm[1]);
            const g = Number(lm[2]);
            if (Number.isFinite(g) && (bestGen === null || g < bestGen)) {
              bestGen = g; bestDisc = Number.isFinite(d) ? d : null; bestEpoch = curEpoch;
            }
          }
        }
      }

      // 5) 索引（按全部切片重建）
      say('index', { percent: 92 });
      line('⑤ 生成检索索引');
      r = await run(exe, ['-u', '-m', 'train.train_index', name, 'v2', path.join(root, 'assets', 'indices'), String(np), 'auto'], root, site,
        (l) => { if (/索引|完成|失败/.test(l)) line(l); });
      if (r.code !== 0) line('索引生成失败（模型仍可用，只是没那么像）：' + r.out.slice(-200));

      const pth = path.join(root, 'assets', 'weights', name + '.pth');
      const idxDir = path.join(root, 'assets', 'indices');
      const idx = fs.existsSync(idxDir) ? fs.readdirSync(idxDir).filter((f) => f.startsWith(name) && f.endsWith('.index')).sort().pop() : '';
      say('done', { percent: 100 });
      line((fromWeight ? '权重加训完成：' : (resume ? '加训完成：' : '训练完成：')) + (fs.existsSync(pth) ? pth : '(未找到 .pth)') + (idx ? (' ｜ 索引 ' + idx) : ''));
      if (bestGen !== null) line('训练指标：最低 loss_gen ' + bestGen.toFixed(3) + (bestDisc !== null ? (' / loss_disc ' + bestDisc.toFixed(3)) : '') + '（第 ' + bestEpoch + ' 轮）');
      const idxPath = idx ? path.join(idxDir, idx) : '';
      let voiceId = '';
      try {
        if (ctx.voices && ctx.voices.register && fs.existsSync(pth)) {
          const reg = ctx.voices.register({ model: pth, index: idxPath, name, id: name, sample_rate: sr, sr: sr === 40000 ? '40k' : '48k', version: 'v2', dim: 768, source: 'training', vectors: 0 });
          if (reg && reg.ok && reg.voice) voiceId = reg.voice.id;
          if (voiceId) line('已登记到音色目录：voices\\' + voiceId + (idxPath ? '（含检索索引）' : ''));
        }
      } catch (_) {}
      try { ctx.notifyDone && ctx.notifyDone(resume ? '加训完成' : '训练完成', name + (resume ? ' 加训结束' : ' 训练结束') + '，可以去翻唱页试听'); } catch (_) {}
      return { ok: true, model: pth, index: idxPath, voiceId, exp: name, resume, fromWeight, baseEpoch, totalEpochs, addedEpochs: addEpochs, addedDir: inputDir || '', backup: backupWeight, epochs: totalEpochs, addedEpochsDone: addEpochs, batchSize: usedBatch, bestLoss: bestGen === null ? null : { gen: +bestGen.toFixed(3), disc: bestDisc === null ? null : +bestDisc.toFixed(3), epoch: bestEpoch } };
    } catch (err) {
      line('异常：' + String(err.message || err));
      return { ok: false, error: String(err.message || err) };
    }
  });

  return { isBusy: () => !!proc };
};
