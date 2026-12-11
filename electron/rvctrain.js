// RVC 训练流水线：切分 → 特征 → 训练 → 索引
// 由 main.js 调用：require('./rvctrain')({...})
const { spawn } = require('child_process');

module.exports = function setupRvcTrain(ctx) {
  const { ipcMain, send, rvcRoot, payloadRoot, fs, path, log, app, coverOutputDir } = ctx;
  ctx.coverOutputDir = coverOutputDir;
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
      return { exe: rt.exe, site: rt.useBase ? rt.site : '' };
    }
    return { exe: venv, site: '' };
  }

  function run(exe, args, root, site, onLine) {
    return new Promise((resolve) => {
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1',
        RVC_CUDA_GRAPH: '0',
        PATH: path.join(payloadRoot(), 'runtime') + ';' + process.env.PATH,
        PYTHONPATH: site ? root + ';' + site : root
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
    const root = rvcRoot();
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
    const root = rvcRoot();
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
    const root = rvcRoot();
    if (!root) return { ok: false, exps: [] };
    const dir = path.join(root, 'logs');
    if (!fs.existsSync(dir)) return { ok: true, exps: [] };
    const exps = [];
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      let st;
      try { st = fs.statSync(full); } catch (_) { continue; }
      if (!st.isDirectory()) continue;
      const hasConfig = fs.existsSync(path.join(full, 'config.json'));
      const ckpts = fs.readdirSync(full).filter((f) => /^G_.*\.pth$/.test(f));
      const weights = path.join(root, 'assets', 'weights');
      const finals = fs.existsSync(weights) ? fs.readdirSync(weights).filter((f) => f === name + '.pth') : [];
      exps.push({
        name, hasConfig,
        ckptCount: ckpts.length,
        canResume: ckpts.length > 0,
        hasFinal: finals.length > 0,
        mtime: st.mtimeMs
      });
    }
    exps.sort((a, b) => b.mtime - a.mtime);
    return { ok: true, exps };
  });

  ipcMain.handle('rvctrain:cancel', () => {
    canceled = true;
    if (proc) { try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {} }
    return { ok: true };
  });

  ipcMain.handle('rvctrain:start', async (_e, opts) => {
    if (proc) return { ok: false, error: '已有任务在跑' };
    const root = rvcRoot();
    if (!root) return { ok: false, error: '还没装 RVC 环境' };
    if (!fs.existsSync(path.join(root, 'train', 'preprocess.py'))) return { ok: false, error: '当前 RVC 包不含训练组件' };

    const inputDir = String(opts.inputDir || '');
    const name = String(opts.name || '').trim().toLowerCase().replace(/[^a-z0-9_\-]/g, '');
    if (!inputDir || !fs.existsSync(inputDir)) return { ok: false, error: '素材目录不存在' };
    if (!name) return { ok: false, error: '音色名只能用英文/数字/下划线' };

    const sr = Number(opts.sr) === 40000 ? 40000 : 48000;
    const srWeights = path.join(root, 'assets', 'pretrained_v2', sr === 48000 ? 'f0G48k.pth' : 'f0G40k.pth');
    if (!fs.existsSync(srWeights)) return { ok: false, error: '缺少 ' + (sr === 48000 ? '48k' : '40k') + ' 训练底模，请换另一个采样率' };
    const epochs = Math.max(10, Math.min(500, Number(opts.epochs) || 120));
    const batch = Math.max(1, Math.min(8, Number(opts.batch) || 3));
    const np = Math.max(2, Math.min(12, Number(opts.threads) || 6));
    const expDir = path.join(root, 'logs', name);
    fs.mkdirSync(expDir, { recursive: true });

    const { exe, site } = pythonFor(root);
    const srTag = sr === 48000 ? '48k' : '40k';
    canceled = false;
    line('开始训练：' + name + ' / ' + srTag + ' / ' + epochs + ' 轮 / batch ' + batch);

    try {
      let r = null;
      if (resume) {
        say('train', { percent: 45 });
        line('续训模式：跳过切分与特征，从已有检查点继续');
      } else {
      // 1) 切分
      say('slice', { percent: 5 });
      line('① 切分素材（3.7 秒片段 → ' + srTag + '）');
      r = await run(exe, ['-u', '-m', 'train.preprocess', inputDir, String(sr), String(np), expDir, 'False', '3.7'], root, site,
        (l) => { if (/切分|切片|完成|失败|Error|Traceback/.test(l)) line(l); });
      if (canceled) return { ok: false, error: '已取消' };
      if (r.code !== 0) return { ok: false, error: '切分失败：' + r.out.slice(-300) };

      // 2) F0（音高）
      say('f0', { percent: 20 });
      line('② 提取音高（rmvpe）');
      r = await run(exe, ['-u', '-m', 'train.dataset.extract_f0', 'cuda', '1', '0', '0', expDir, 'True'], root, site,
        (l) => { if (/F0|完成|失败/.test(l)) line(l); });
      if (canceled) return { ok: false, error: '已取消' };
      if (r.code !== 0) return { ok: false, error: '音高提取失败：' + r.out.slice(-300) };

      // 3) HuBERT 特征
      say('feature', { percent: 35 });
      line('③ 提取音色特征（HuBERT）');
      r = await run(exe, ['-u', '-m', 'train.dataset.extract_hubert_feature', 'cuda', '1', '0', '0', expDir, 'v2', 'True'], root, site,
        (l) => { if (/HuBERT|完成|失败/.test(l)) line(l); });
      if (canceled) return { ok: false, error: '已取消' };
      if (r.code !== 0) return { ok: false, error: '特征提取失败：' + r.out.slice(-300) };

      }
      // 4) 训练
      const meta = resume ? { total: 0, usable: 0, miss: 0 } : writeFilelistAndConfig(root, expDir, { name, sr, epochs, batch });
      line('素材 ' + meta.total + ' 段，可用 ' + meta.usable + ' 段' + (meta.miss ? ('，缺特征 ' + meta.miss) : ''));
      say('train', { percent: 45 });
      line('④ 开始训练，共 ' + epochs + ' 轮（每 5 轮存档）');
      const trainArgs = (bs) => ['-u', '-m', 'train.train',
        '-e', name, '-sr', srTag, '-f0', '1', '-bs', String(bs), '-g', '0',
        '-te', String(epochs), '-se', '5',
        '-pg', resume ? path.join('logs', name, 'G_latest.pth') : ('assets/pretrained_v2/f0G' + srTag + '.pth'),
        '-pd', resume ? path.join('logs', name, 'D_latest.pth') : ('assets/pretrained_v2/f0D' + srTag + '.pth'),
        '-l', '1', '-c', '0', '-sw', '1', '-v', 'v2'];
      r = await run(exe, trainArgs(batch), root, site,
        (l) => { if (/轮次|loss|保存|完成|失败/.test(l)) line(l); });
      // 显存不足：自动降一档重试一次
      if (r.code !== 0 && /out of memory|CUDA error|OutOfMemory/i.test(r.out) && batch > 1) {
        const smaller = Math.max(1, batch - 1);
        line('显存不足，自动降到 batch ' + smaller + ' 重试…');
        r = await run(exe, trainArgs(smaller), root, site,
          (l) => { if (/轮次|loss|保存|完成|失败/.test(l)) line(l); });
      }
      if (canceled) return { ok: false, error: '已取消' };
      if (r.code !== 0) return { ok: false, error: '训练失败：' + r.out.slice(-400) };

      // 5) 索引
      say('index', { percent: 92 });
      line('⑤ 生成检索索引');
      r = await run(exe, ['-u', '-m', 'train.train_index', name, 'v2', path.join(root, 'assets', 'indices'), String(np), 'auto'], root, site,
        (l) => { if (/索引|完成|失败/.test(l)) line(l); });
      if (r.code !== 0) line('索引生成失败（模型仍可用，只是没那么像）：' + r.out.slice(-200));

      const pth = path.join(root, 'assets', 'weights', name + '.pth');
      const idxDir = path.join(root, 'assets', 'indices');
      const idx = fs.existsSync(idxDir) ? fs.readdirSync(idxDir).filter((f) => f.startsWith(name) && f.endsWith('.index')).sort().pop() : '';
      say('done', { percent: 100 });
      line('训练完成：' + (fs.existsSync(pth) ? pth : '(未找到 .pth)') + (idx ? (' ｜ 索引 ' + idx) : ''));
      try { ctx.notifyDone && ctx.notifyDone('训练完成', name + ' 训练结束，可以去翻唱页试听'); } catch (_) {}
      return { ok: true, model: pth, index: idx ? path.join(idxDir, idx) : '', exp: name };
    } catch (err) {
      line('异常：' + String(err.message || err));
      return { ok: false, error: String(err.message || err) };
    }
  });
};
