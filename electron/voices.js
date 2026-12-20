'use strict';

// 音色目录：%APPDATA%\weavevoice\voices\<voice_id>\
//   model.onnx 或 model.pth、index.index、meta.json
// 训练/导入产物放这里；删除音色一并清理。
const fs = require('fs');
const path = require('path');

module.exports = function setupVoices(ctx) {
  const { ipcMain, app, spawn, payloadRoot, pythonRuntime, pyScript, rvcRoot, dialog, coverOutputDir, log } = ctx;

  const voicesRoot = () => path.join(app.getPath('userData'), 'voices');
  const safeId = (id) => String(id || '').replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 60);
  const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return d; } };
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'); };
  const nowIso = () => new Date().toISOString();
  const sevenZip = () => (app.isPackaged ? path.join(process.resourcesPath, '7za.exe') : path.join(__dirname, '..', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe'));
  const exists = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };

  // 首次/升级后：把 payload\starter_voices 里的内置 ONNX 音色播种到用户音色目录（每个音色只播一次）
  function ensureSeeded() {
    try {
      const userRoot = app.getPath('userData');
      const root = voicesRoot();
      const seedRoot = path.join(payloadRoot(), 'starter_voices');
      if (!exists(seedRoot)) return;
      for (const n of fs.readdirSync(seedRoot)) {
        const s = path.join(seedRoot, n);
        let st = null;
        try { st = fs.statSync(s); } catch (_) { continue; }
        if (!st.isDirectory()) continue;
        const marker = path.join(userRoot, '.starter_voice_' + n + '.seeded');
        if (exists(marker)) continue;
        const d = path.join(root, n);
        const already = exists(path.join(d, 'model.onnx')) || exists(path.join(d, 'model.pth'));
        if (!already) {
          fs.mkdirSync(d, { recursive: true });
          for (const f of fs.readdirSync(s)) {
            const sf = path.join(s, f);
            let fst = null;
            try { fst = fs.statSync(sf); } catch (_) { continue; }
            if (fst.isFile() && !exists(path.join(d, f))) fs.copyFileSync(sf, path.join(d, f));
          }
        }
        fs.mkdirSync(userRoot, { recursive: true });
        fs.writeFileSync(marker, nowIso(), 'utf8');
      }
      const oldMarker = path.join(userRoot, '.starter_voices_seeded');
      if (!exists(oldMarker)) { try { fs.writeFileSync(oldMarker, nowIso(), 'utf8'); } catch (_) {} }
    } catch (_) {}
  }

  function list() {
    ensureSeeded();
    const out = [];
    const root = voicesRoot();
    if (!exists(root)) return out;
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      let st = null;
      try { st = fs.statSync(dir); } catch (_) { continue; }
      if (!st.isDirectory()) continue;
      const meta = readJson(path.join(dir, 'meta.json'), {}) || {};
      const onnx = path.join(dir, 'model.onnx');
      const pth = path.join(dir, 'model.pth');
      const idx = path.join(dir, 'index.index');
      const hasOnnx = exists(onnx);
      const hasPth = exists(pth);
      if (!hasOnnx && !hasPth) continue;
      const modelFile = hasOnnx ? onnx : pth;
      out.push({
        id: name,
        name: meta.name || name,
        engine: hasOnnx ? 'onnx' : (meta.engine || 'pth'),
        sampleRate: Number(meta.sample_rate) || 0,
        dim: Number(meta.dim) || 0,
        version: meta.version || '',
        sr: meta.sr || '',
        hasIndex: exists(idx) && meta.has_index !== false,
        hasInt8: exists(path.join(dir, 'model.int8.onnx')),
        index: exists(idx) ? idx : '',
        model: modelFile,
        modelOnnx: hasOnnx ? onnx : '',
        modelPth: hasPth ? pth : '',
        indexVectors: Number(meta.index_vectors) || Number(meta.vectors) || 0,
        createdAt: meta.created_at || '',
        source: meta.source || '',
        modelSizeMB: Math.round((hasOnnx ? fs.statSync(onnx).size : fs.statSync(pth).size) / 104857.6) / 10,
        dir
      });
    }
    return out;
  }

  // 把模型/索引登记到音色目录（训练产物或导入）
  function register(opts) {
    const o = opts || {};
    const model = String(o.model || '');
    const index = String(o.index || '');
    if (!model || !exists(model)) return { ok: false, error: '模型文件不存在：' + model };
    let id = safeId(o.id || (o.name || path.basename(model).replace(/\.[^.]+$/, '')));
    if (!id) id = 'voice_' + Date.now().toString(36);
    const dir = path.join(voicesRoot(), id);
    if (o.id || fs.existsSync(path.join(dir, 'meta.json'))) {
      // 已有同 id 时保留原目录
    } else {
      // 若已存在同名目录但属于其他模型，改用唯一 id
      if (fs.existsSync(path.join(dir, 'meta.json'))) {
        const m0 = readJson(path.join(dir, 'meta.json'), {}) || {};
        if (m0.source_model && m0.source_model !== model) id = id + '_' + Date.now().toString(36);
      }
    }
    const target = path.join(voicesRoot(), id);
    fs.mkdirSync(target, { recursive: true });
    const ext = path.extname(model).toLowerCase();
    const modelName = ext === '.onnx' ? 'model.onnx' : (ext === '.pth' ? 'model.pth' : 'model' + ext);
    if (path.resolve(model) !== path.resolve(path.join(target, modelName))) {
      fs.copyFileSync(model, path.join(target, modelName));
    }
    const prev = readJson(path.join(target, 'meta.json'), {}) || {};
    let vectors = Number(o.vectors) || 0;
    let hasIndex = false;
    if (index && exists(index)) {
      const it = path.join(target, 'index.index');
      if (path.resolve(index) !== path.resolve(it)) fs.copyFileSync(index, it);
      hasIndex = true;
      if (!vectors) {
        try {
          const b = fs.readFileSync(it);
          // faiss IndexFlatIP 序列化里 ntotal 不在固定位置，数量由调用方传入
        } catch (_) {}
      }
    }
    if (!hasIndex && exists(path.join(target, 'index.index'))) hasIndex = true;
    const meta = Object.assign({
      name: o.name || prev.name || id,
      sample_rate: Number(o.sample_rate || prev.sample_rate) || 0,
      dim: Number(o.dim || prev.dim) || 0,
      version: o.version || prev.version || '',
      sr: o.sr || prev.sr || '',
      index_rate: o.indexRate != null ? Number(o.indexRate) : (prev.index_rate != null ? prev.index_rate : 0.75),
      created_at: prev.created_at || nowIso()
    }, prev, o.meta || {}, {
      id,
      engine: (ext === '.onnx') ? 'onnx' : (o.engine || prev.engine || 'pth'),
      has_index: hasIndex,
      index_vectors: vectors || prev.index_vectors || 0,
      source_model: o.sourceModel || prev.source_model || model,
      source: o.source || prev.source || 'import',
      updated_at: nowIso()
    });
    writeJson(path.join(target, 'meta.json'), meta);
    return { ok: true, voice: list().find((v) => v.id === id) || { id, dir: target }, meta };
  }

  // 诊断 ONNX/faiss 是否可用
  function checkDeps() {
    return new Promise((resolve) => {
      const root = payloadRoot();
      const rt = pythonRuntime(root);
      const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONPATH: rt.useBase ? rt.site : '' });
      const code = "import importlib.util as u, json; print(json.dumps({m: bool(u.find_spec(m)) for m in ['onnxruntime','faiss','numpy','librosa','soundfile']}))";
      let out = '';
      try {
        const p = spawn(rt.exe, ['-c', code], { env, windowsHide: true });
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', () => {});
        p.on('error', () => resolve(null));
        p.on('close', () => { try { resolve(JSON.parse(String(out).trim().split(/\r?\n/).pop())); } catch (_) { resolve(null); } });
      } catch (_) { resolve(null); }
    });
  }

  ipcMain.handle('voices:list', async () => ({ ok: true, voices: list(), deps: await checkDeps() }));
  ipcMain.handle('voices:register', (_e, payload) => {
    try { return register(payload || {}); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('voices:import', async (_e, payload) => {
    try {
      let model = String((payload && payload.model) || '');
      let index = String((payload && payload.index) || '');
      if (!model) {
        const r = await dialog.showOpenDialog(ctx.mainWindow ? ctx.mainWindow() : undefined, {
          title: '导入已有模型（.pth 或 .onnx；可同时选 .index）',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: 'RVC 模型 / 索引', extensions: ['pth', 'onnx', 'index', 'json'] }, { name: '全部', extensions: ['*'] }]
        });
        if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
        for (const f of r.filePaths) {
          const ext = path.extname(f).toLowerCase();
          if (ext === '.pth' || ext === '.onnx') model = f;
          else if (ext === '.index') index = f;
        }
      }
      if (!model) return { ok: false, error: '没有选择模型文件' };
      const input = Object.assign({}, payload || {}, { model, index: index || (payload && payload.index) || '', source: (payload && payload.source) || 'import' });
      return register(input);
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('voices:delete', (_e, payload) => {
    try {
      const id = safeId(payload && payload.id);
      if (!id) return { ok: false, error: '缺少音色 id' };
      const dir = path.join(voicesRoot(), id);
      const root = path.resolve(voicesRoot());
      if (!path.resolve(dir).startsWith(root + path.sep)) return { ok: false, error: '非法路径' };
      if (exists(dir)) fs.rmSync(dir, { recursive: true, force: true });
      return { ok: true };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  ipcMain.handle('voices:export', async (_e, payload) => {
    try {
      const id = safeId(payload && payload.id);
      const v = list().find((x) => x.id === id);
      if (!v) return { ok: false, error: '音色不存在' };
      const outDir = coverOutputDir();
      fs.mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const out = path.join(outDir, 'voice_' + id + '_' + stamp + '.zip');
      const z = sevenZip();
      const args = exists(z) ? ['a', '-tzip', out, v.dir + '\\*'] : ['-a', 'zip', out, v.dir];
      const cmd = exists(z) ? z : 'tar.exe';
      const r = await new Promise((resolve) => {
        let p;
        try { p = spawn(cmd, args, { windowsHide: true }); } catch (e) { return resolve({ code: -1, err: String(e && e.message || e) }); }
        let err = '';
        p.stdout.on('data', () => {});
        p.stderr.on('data', (d) => { err += d; });
        p.on('error', (e) => resolve({ code: -1, err: String(e && e.message || e) }));
        p.on('close', (code) => resolve({ code, err }));
      });
      if (r.code !== 0 || !exists(out)) return { ok: false, error: '打包失败：' + String(r.err || '').slice(-200) };
      return { ok: true, path: out };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
  // 用训练包里的 torch 导出 ONNX（模型在音色目录或 RVC 权重里）
  ipcMain.handle('voices:exportOnnx', async (_e, payload) => {
    try {
      const o = payload || {};
      let rvcDir = '';
      try { rvcDir = (ctx.trainingRvcRoot && ctx.trainingRvcRoot()) || ''; } catch (_) {}
      if (!rvcDir) return { ok: false, error: '还没有安装训练包（导出 ONNX 需要 torch / RVC 模型代码）' };
      const rt = pythonRuntime(payloadRoot());
      const py = String(o.python || rt.exe || '');
      if (!py) return { ok: false, error: '找不到可用的 Python 运行时' };
      const script = pyScript('export_onnx.py');
      const model = String(o.model || '');
      if (!model || !exists(model)) return { ok: false, error: '找不到要导出的模型：' + model };
      const out = String(o.out || (model.replace(/\.pth$/i, '') + '.onnx'));
      const pyPath = [rt.useBase ? rt.site : '', path.join(rvcDir, '.pylibs'), path.join(__dirname, 'py', 'stubs')].filter(Boolean).join(';');
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        PATH: path.join(payloadRoot(), 'runtime') + ';' + process.env.PATH,
        PYTHONPATH: pyPath
      });
      const p = spawn(py, ['-u', script, '--rvc', rvcDir, '--model', model, '--out', out], { env, windowsHide: true });
      let so = '', se = '';
      p.stdout.on('data', (d) => { so += d; });
      p.stderr.on('data', (d) => { se += d; });
      const code = await new Promise((resolve) => { p.on('error', () => resolve(-1)); p.on('close', (c) => resolve(c)); });
      const lines = String(so).split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i -= 1) { try { const j = JSON.parse(lines[i]); if (j && j.ok && out) { try { register({ model: out, id: o.id, name: o.name, engine: 'onnx', sampleRate: j.sample_rate, dim: j.dim, sr: j.sr, version: j.version, source: 'export-onnx', sourceModel: model }); } catch (_) {} return j; } return j; } catch (_) {} }
      return { ok: false, error: '导出失败（' + code + '）：' + String(se || so).slice(-300) };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  return { root: voicesRoot, list, register };
};
