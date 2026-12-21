// K歌（阶段 1）：导入歌曲 → UVR 分离 → RVC 转换出 AI 人声 → 三轨播放 / 导出混音
// 由 main.js 调用：require('./sing')({...})
'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const https = require('https');

module.exports = function setupSing(ctx) {
  const { ipcMain, send, rvcRoot, payloadRoot, pythonRuntime, pyScript, asciiIndexPath, fs, path, log, app, coverOutputDir, dialog, coverLog, notifyDone } = ctx;

  const busyRef = { value: '' };
  let procs = new Set();
  let task = null; // 当前任务 promise

  const say = (stage, extra) => {
    try { send('sing:progress', Object.assign({ stage }, extra || {})); } catch (_) {}
  };
  const slog = (msg) => {
    try { coverLog && coverLog('[K歌] ' + msg); } catch (_) {}
    try { log && log('[K歌] ' + msg); } catch (_) {}
  };
  const singRoot = () => {
    const dir = path.join(app.getPath('userData'), 'sing');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'song';
  const exists = (p) => { try { return !!p && fs.existsSync(p); } catch (_) { return false; } };
  const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} };

  function sha1File(file) {
    return new Promise((resolve, reject) => {
      const h = crypto.createHash('sha1');
      const s = fs.createReadStream(file);
      s.on('data', (d) => h.update(d));
      s.on('end', () => resolve(h.digest('hex')));
      s.on('error', reject);
    });
  }

  function ffBin() { return path.join(payloadRoot(), 'runtime', 'ffmpeg.exe'); }

  function runProc(cmd, args, opts) {
    return new Promise((resolve) => {
      let p;
      try {
        p = spawn(cmd, args, Object.assign({ windowsHide: true }, opts || {}));
      } catch (err) { resolve({ code: -1, out: '', err: String(err && err.message || err) }); return; }
      procs.add(p);
      let out = '';
      let err = '';
      p.stdout && p.stdout.on('data', (d) => { out += d; if (opts && opts.onLine) String(d).split(/\r?\n/).filter(Boolean).forEach(opts.onLine); });
      p.stderr && p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => { err += String(e && e.message || e); });
      p.on('close', (code) => { procs.delete(p); resolve({ code, out, err }); });
    });
  }

  function probeDuration(file) {
    return new Promise((resolve) => {
      const p = spawn(ffBin(), ['-hide_banner', '-i', file], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', () => {
        const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
        if (m) resolve(Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 100) / 100);
        else resolve(0);
      });
    });
  }

  function decodeToWav(input, out) {
    return runProc(ffBin(), ['-y', '-v', 'error', '-i', input, '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', out], {});
  }

  function parseLrc(text) {
    const out = [];
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const tag = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const times = [];
      let m;
      tag.lastIndex = 0;
      while ((m = tag.exec(line))) {
        let frac = 0;
        if (m[3]) frac = parseInt(m[3].padEnd(3, '0').slice(0, 3), 10) / 1000;
        times.push((+m[1]) * 60 + (+m[2]) + frac);
      }
      if (!times.length) continue;
      const txt = line.replace(tag, '').trim();
      for (const t of times) out.push({ t: Math.round(t * 1000) / 1000, text: txt });
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  function dirOf(id) {
    const safe = String(id || '').replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]/g, '');
    if (!safe) return '';
    return path.join(singRoot(), safe);
  }
  function metaPath(dir) { return path.join(dir, 'meta.json'); }
  function readMeta(dir) {
    try { return JSON.parse(fs.readFileSync(metaPath(dir), 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return null; }
  }
  function writeMeta(dir, meta) {
    try { fs.writeFileSync(metaPath(dir), JSON.stringify(meta, null, 2), 'utf8'); } catch (err) { slog('写 meta 失败 ' + err.message); }
  }
  function stateOf(dir, meta) {
    const files = {};
    for (const f of fs.readdirSync(dir)) {
      if (/\.(wav|mp3|lrc|json|txt)$/i.test(f)) {
        try { files[f] = fs.statSync(path.join(dir, f)).size; } catch (_) {}
      }
    }
    const aiList = (meta && meta.ai) ? Object.keys(meta.ai).filter((k) => exists(path.join(dir, meta.ai[k].file))).map((k) => Object.assign({ key: k, path: path.join(dir, meta.ai[k].file) }, meta.ai[k])) : [];
    return {
      ok: true,
      id: meta.id,
      name: meta.name,
      srcPath: meta.srcPath,
      dir,
      duration: meta.duration || 0,
      hasSong: exists(path.join(dir, 'song.wav')),
      hasVocals: exists(path.join(dir, 'vocals.wav')),
      hasInst: exists(path.join(dir, 'inst.wav')),
      ai: aiList,
      lrc: Array.isArray(meta.lrc) ? meta.lrc : [],
      lrcSource: meta.lrcSource || '',
      files
    };
  }

  // 把一首歌（或已解码的 song.wav）登记进缓存：hash 目录 + song.wav + 同名 .lrc
  async function importSong(filePath) {
    const src = String(filePath || '');
    if (!src || !exists(src)) return { ok: false, error: '找不到文件' };
    if (!/\.(mp3|wav|flac|m4a)$/i.test(src)) return { ok: false, error: '只支持 mp3 / wav / flac / m4a' };
    const hash = await sha1File(src);
    const baseName = path.basename(src).replace(/\.[^.]+$/, '');
    const id = safeName(baseName) + '_' + hash.slice(0, 10);
    const dir = path.join(singRoot(), id);
    fs.mkdirSync(dir, { recursive: true });
    let meta = readMeta(dir);
    const songWav = path.join(dir, 'song.wav');
    if (!meta) {
      meta = {
        id, name: baseName, srcPath: src, hash, createdAt: new Date().toISOString(),
        duration: 0, lrc: [], lrcSource: '', ai: {}
      };
    }
    meta.srcPath = src;
    meta.name = baseName;
    if (!exists(songWav)) {
      const r = await decodeToWav(src, songWav);
      if (r.code !== 0 || !exists(songWav)) return { ok: false, error: '解码失败：' + String(r.err || '').slice(-200) };
    }
    meta.duration = await probeDuration(songWav);
    // 同名 .lrc 自动带上
    if (!meta.lrc || !meta.lrc.length) {
      const lrcPath = path.join(path.dirname(src), baseName + '.lrc');
      if (exists(lrcPath)) {
        const text = fs.readFileSync(lrcPath, 'utf8');
        meta.lrc = parseLrc(text);
        meta.lrcSource = lrcPath;
        fs.writeFileSync(path.join(dir, 'lyrics.lrc'), text, 'utf8');
      }
    }
    writeMeta(dir, meta);
    try { ctx.writeConfig && ctx.writeConfig({ singLast: id }); } catch (_) {}
    slog('导入 ' + baseName + ' → ' + id + '（' + meta.duration + 's）');
    return stateOf(dir, meta);
  }

  ipcMain.handle('sing:import', async () => {
    const win = ctx.mainWindow ? ctx.mainWindow() : null;
    const opts = {
      title: '选择歌曲',
      properties: ['openFile'],
      filters: [
        { name: '音频', extensions: ['mp3', 'wav', 'flac', 'm4a'] },
        { name: '全部文件', extensions: ['*'] },
      ],
    };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    return importSong(r.filePaths[0]);
  });

  ipcMain.handle('sing:importPath', async (_e, payload) => importSong(payload && payload.path));

  ipcMain.handle('sing:load', async (_e, payload) => {
    try {
      const dir = dirOf(payload && payload.id);
      if (!dir) return { ok: false, error: '无效的歌曲 id' };
      const meta = readMeta(dir);
      if (!meta) return { ok: false, error: '没有找到这首歌曲的缓存，请重新导入' };
      return stateOf(dir, meta);
    } catch (err) { return { ok: false, error: err.message }; }
  });

  function applyLyricFile(dir, meta, file) {
    const buf = fs.readFileSync(file);
    // 先按 LRC 文本解析；解析不出（比如二进制 KRC）再尝试解 KRC
    const text = buf.toString('utf8');
    let lines = parseLrc(text);
    let krcMode = false;
    if (!lines.length) {
      const krc = tryDecodeKrc(buf);
      if (krc && krc.length) { lines = krc; krcMode = true; }
    }
    if (!lines.length) {
      return { ok: false, error: /\.krc$/i.test(file) ? 'KRC 解码失败，已保留原歌词；可以改用 LRC 或直接粘贴歌词（退回整行高亮）' : '没有解析出带时间的歌词行（需要 [mm:ss.xx] 格式）' };
    }
    meta.lrc = lines;
    meta.lrcSource = file;
    meta.krc = krcMode;
    try { fs.writeFileSync(path.join(dir, krcMode ? 'lyrics.krc' : 'lyrics.lrc'), krcMode ? buf : Buffer.from(text, 'utf8')); } catch (_) {}
    writeMeta(dir, meta);
    return { ok: true, lrc: meta.lrc, krcMode, wordCount: krcMode ? lines.reduce((n, l) => n + ((l.words && l.words.length) || 0), 0) : 0 };
  }

  ipcMain.handle('sing:importLrc', async (_e, payload) => {
    try {
      const dir = dirOf(payload && payload.id);
      const meta = dir && readMeta(dir);
      if (!meta) return { ok: false, error: '先导入歌曲' };
      const win = ctx.mainWindow ? ctx.mainWindow() : null;
      const opts = {
        title: '选择歌词文件（.lrc / .krc）',
        properties: ['openFile'],
        filters: [{ name: '歌词（LRC / KRC）', extensions: ['lrc', 'krc', 'txt'] }],
      };
      const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
      return applyLyricFile(dir, meta, r.filePaths[0]);
    } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('sing:importLrcPath', async (_e, payload) => {
    try {
      const dir = dirOf(payload && payload.id);
      const meta = dir && readMeta(dir);
      if (!meta) return { ok: false, error: '先导入歌曲' };
      const file = String((payload && payload.path) || '');
      if (!file || !exists(file)) return { ok: false, error: '找不到文件' };
      return applyLyricFile(dir, meta, file);
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // ---------- KRC 解码（酷狗加密歌词：XOR + zlib；失败返回 null 让调用方退回整行） ----------
  const KRC_KEY = [0x40, 0x47, 0x61, 0x77, 0x5e, 0x32, 0x74, 0x47, 0x51, 0x36, 0x31, 0x2d, 0xce, 0xd2, 0x6e, 0x69];
  const zlib = require('zlib');

  function parseKrcText(text) {
    const out = [];
    const lineRe = /^\[(\d+),(\d+)\](.*)$/;
    for (const raw of String(text).split(/\r?\n/)) {
      const m = lineRe.exec(raw.trim());
      if (!m) continue;
      const lineStart = Number(m[1]);
      const lineDur = Number(m[2]);
      const body = m[3];
      const words = [];
      const wRe = /<(\d+),(\d+),\d+>([^<]*)/g;
      let wm;
      while ((wm = wRe.exec(body))) {
        const t = lineStart + Number(wm[1]);
        words.push({ t: Math.round(t) / 1000, d: Number(wm[2]) / 1000, w: wm[3] });
      }
      const text2 = words.length ? words.map((x) => x.w).join('') : body.trim();
      out.push({ t: Math.round(lineStart) / 1000, end: Math.round(lineStart + lineDur) / 1000, text: text2, words });
    }
    out.sort((a, b) => a.t - b.t);
    return out;
  }

  function decryptKrc(buf) {
    try {
      const b = Buffer.from(buf);
      if (b.length < 4) return null;
      for (let i = 0; i < b.length; i += 1) b[i] ^= KRC_KEY[i % 16];
      let out = null;
      try { out = zlib.inflateSync(b); } catch (_) { try { out = zlib.inflateRawSync(b); } catch (_) { out = null; } }
      if (!out) return null;
      const text = out.toString('utf8');
      if (!/^\[\d+,\d+\]/m.test(text)) return null;
      return parseKrcText(text);
    } catch (_) { return null; }
  }

  function tryDecodeKrc(buf) {
    try {
      const txt = Buffer.from(buf).toString('utf8');
      if (/^\[\d+,\d+\]/m.test(txt)) {
        const lines = parseKrcText(txt);
        if (lines.length) return lines;
      }
      // 有些来源是 base64 文本
      const s = txt.trim();
      if (s.length > 32 && /^[A-Za-z0-9+/=\s]+$/.test(s)) {
        const r = decryptKrc(Buffer.from(s.replace(/\s+/g, ''), 'base64'));
        if (r && r.length) return r;
      }
      return decryptKrc(buf);
    } catch (_) { return null; }
  }

  ipcMain.handle('sing:setLrc', async (_e, payload) => {
    try {
      const dir = dirOf(payload && payload.id);
      const meta = dir && readMeta(dir);
      if (!meta) return { ok: false, error: '先导入歌曲' };
      const text = String((payload && payload.text) || '');
      meta.lrc = parseLrc(text);
      meta.lrcSource = 'text';
      fs.writeFileSync(path.join(dir, 'lyrics.lrc'), text, 'utf8');
      writeMeta(dir, meta);
      return { ok: true, lrc: meta.lrc };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // 保存逐行歌词（可带 KRC 逐字 words）；写入 lyrics.lrc 与 meta.json
  ipcMain.handle('sing:setLrcLines', async (_e, payload) => {
    try {
      const dir = dirOf(payload && payload.id);
      const meta = dir && readMeta(dir);
      if (!meta) return { ok: false, error: '先导入歌曲' };
      const src = Array.isArray(payload && payload.lines) ? payload.lines : [];
      const lines = src.map((l) => {
        const o = { t: Math.max(0, Number(l && l.t) || 0), text: String((l && l.text) || '') };
        if (l && Array.isArray(l.words) && l.words.length) {
          o.words = l.words.map((w) => ({ t: Math.max(0, Number(w && w.t) || 0), d: Math.max(0, Number(w && w.d) || 0), w: String((w && w.w) || '') }));
        }
        return o;
      }).sort((a, b) => a.t - b.t);
      if (!lines.length) return { ok: false, error: '歌词至少要有 1 行' };
      const fmt = (sec) => {
        const m = Math.floor(sec / 60);
        const s = (sec - m * 60).toFixed(2).padStart(5, '0');
        return '[' + String(m).padStart(2, '0') + ':' + s + ']';
      };
      const text = lines.map((l) => fmt(l.t) + l.text).join('\r\n') + '\r\n';
      meta.lrc = lines;
      meta.lrcSource = 'editor';
      fs.writeFileSync(path.join(dir, 'lyrics.lrc'), text, 'utf8');
      writeMeta(dir, meta);
      return { ok: true, lrc: lines, path: path.join(dir, 'lyrics.lrc') };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });

  // ---------- 预处理：UVR 分离 + RVC 转换 ----------
  function rvcBusy() {
    try { return !!(ctx.isGpuBusy && ctx.isGpuBusy()); } catch (_) { return false; }
  }

  // 为 RVC 推理补上 index_k（通过环境变量 RVC_INDEX_K），幂等
  function ensureRvcIndexK(root) {
    try {
      const f = path.join(root, 'infer', 'vc', 'pipeline.py');
      if (!fs.existsSync(f)) return;
      let t = fs.readFileSync(f, 'utf8');
      if (t.includes('RVC_INDEX_K') || !t.includes('index.search(npy, k=8)')) return;
      t = t.replace('score, ix = index.search(npy, k=8)', 'k_search = max(1, int(os.environ.get("RVC_INDEX_K", "8") or 8))\n            score, ix = index.search(npy, k=k_search)');
      fs.writeFileSync(f, t, 'utf8');
    } catch (_) {}
  }

  async function doPrepare(opts) {
    const dir = dirOf(opts && opts.id);
    const meta = dir && readMeta(dir);
    if (!meta) return { ok: false, error: '没有找到歌曲缓存，请重新导入歌曲' };
    const model = String((opts && opts.model) || '');
    if (!model || !exists(model)) return { ok: false, error: '先选一个音色模型（.pth 或 .onnx）' };
    const isOnnx = /\.onnx$/i.test(model);
    if (!isOnnx && ctx.packInstalled && !ctx.packInstalled()) {
      return { ok: false, error: '基础包只支持 model.onnx：请安装训练包后用「导出 ONNX」把该 .pth 音色转换为 ONNX（设置 → 音色目录 → 导出 ONNX）' };
    }
    const root = rvcRoot();
    if (!isOnnx && !root) return { ok: false, error: '还没有安装 RVC 环境' };
    if (busyRef.value) return { ok: false, error: 'K歌正在处理中' };
    if (ctx.taskRunning && ctx.taskRunning()) return { ok: false, error: '有其它任务在运行（翻唱/训练），等它结束再试' };

    const songWav = path.join(dir, 'song.wav');
    if (!exists(songWav)) return { ok: false, error: '缺少解码后的歌曲文件，请重新导入' };

    const pitch = Number(opts.pitch) || 0;
    const protect = Number(opts.protect);
    const indexRate = Number(opts.indexRate);
    const indexK = Math.max(1, Math.min(64, Number(opts.indexK) || 8));
    const index = String(opts.index || '');
    const payload = payloadRoot();
    const ff = ffBin();
    const py = pythonRuntime(payload);
    const rvcLocal = exists(path.join(root, '.weavevoice-rvc.json'));
    const rvcPy = rvcLocal ? py.exe : path.join(root, '.venv', 'Scripts', 'python.exe');

    busyRef.value = 'prepare';
    const t0 = Date.now();
    try {
      // 1) UVR 分离
      let vocals = path.join(dir, 'vocals.wav');
      let inst = path.join(dir, 'inst.wav');
      if (!exists(vocals) || !exists(inst)) {
        say('separating', { message: '分离人声 / 伴奏…' });
        slog('开始分离 ' + meta.name);
        await ctx.pauseTts && await ctx.pauseTts();
        const tmp = path.join(dir, 'sep_tmp');
        rmrf(tmp);
        fs.mkdirSync(tmp, { recursive: true });
        const env1 = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' });
        if (py.useBase) env1.PYTHONPATH = py.site;
        const sepStart = Date.now();
        const r = await runProc(py.exe, ['-u', pyScript('uvr_separate.py'), '--input', songWav, '--outdir', tmp,
          '--payload', payload, '--ffmpeg', ff, '--model', 'HP2_all_vocals', '--device', 'cpu'], { env: env1 });
        let done = null;
        let errMsg = '';
        for (const line of String(r.out || '').split(/\r?\n/)) {
          const s = line.trim();
          if (!s.startsWith('{')) continue;
          try {
            const o = JSON.parse(s);
            if (o.type === 'done') done = o;
            if (o.type === 'error') errMsg = o.message;
          } catch (_) {}
        }
        if (!done || !exists(done.vocal) || !exists(done.inst)) {
          rmrf(tmp);
          const why = errMsg || String(r.out || '').slice(-200) || String(r.err || '').slice(-160) || '分离器没有输出';
          slog('分离失败，降级为不分离：' + why);
          say('separating', { message: '人声分离失败，降级为不分离（直接用原曲）' });
          // 降级：不分离，直接用原曲做人声转换（不产生 inst.wav）
          vocals = songWav;
          inst = '';
        } else {
          fs.copyFileSync(done.vocal, vocals);
          fs.copyFileSync(done.inst, inst);
          rmrf(tmp);
          slog('分离完成 ' + Math.round((Date.now() - sepStart) / 1000) + 's');
        }
      } else {
        say('separating', { message: '已有人声 / 伴奏，跳过分离' });
      }

      // 2) RVC 转换
      const modelBase = path.basename(model).replace(/\.pth$/i, '');
      const engine = isOnnx ? 'onnx' : 'pth';
      let cfgF0 = {};
      try { cfgF0 = ctx.readConfig ? (ctx.readConfig() || {}) : {}; } catch (_) {}
      const f0Method = String(cfgF0.onnxF0 || process.env.WEAVEVOICE_ONNX_F0 || 'harvest') === 'dio' ? 'dio' : 'harvest';
      const key = (modelBase + '_p' + pitch + (isOnnx ? ('_onnx' + (f0Method === 'dio' ? '_f0dio' : '')) : '') + (indexK !== 8 ? '_k' + indexK : '')).replace(/[^a-zA-Z0-9_-]/g, '_');
      const aiFile = path.join(dir, 'ai_vocal_' + key + '.wav');
      let modelMtime = 0;
      try { modelMtime = fs.statSync(model).mtimeMs; } catch (_) {}
      const prev = (meta.ai && meta.ai[key]) || null;
      const hit = !!(prev && exists(aiFile) && prev.modelMtime === modelMtime && prev.pitch === pitch
        && prev.protect === protect && prev.indexRate === indexRate && String(prev.index || '') === index
        && Number(prev.indexK || 8) === indexK && String(prev.engine || 'pth') === engine);
      let reused = false;
      if (hit) {
        reused = true;
        say('converting', { message: '已缓存过这个音色的转换结果，跳过转换' });
      } else {
        say('converting', { message: 'RVC 转换音色…' });
        slog('开始转换 ' + modelBase + ' pitch=' + pitch);
        await ctx.pauseTts && await ctx.pauseTts();
        const convStart = Date.now();
        if (isOnnx) {
          // ---- 基础包 ONNX 推理（不依赖 torch）----
          let idxPath = index && exists(index) ? index : '';
          if (!idxPath) { const sib = path.join(path.dirname(model), 'index.index'); if (exists(sib)) idxPath = sib; }
          let cv = '';
          for (const c of [path.join(payload, 'onnx', 'contentvec-768.onnx'), path.join(payload, 'onnx', 'contentvec-256.onnx'), path.join(payload, 'models', 'onnx', 'contentvec-768.onnx')]) { if (exists(c)) { cv = c; break; } }
          if (!cv) return { ok: false, error: '缺少 ContentVec ONNX（基础包需要 payload/onnx/contentvec-768.onnx）' };
          let onnxModel2 = model;
          try { const cfg = ctx.readConfig ? (ctx.readConfig() || {}) : {}; if (cfg.slimOnnx) { const si = model.replace(/\.onnx$/i, '.int8.onnx'); if (exists(si)) onnxModel2 = si; const ic = path.join(payload, 'onnx', 'contentvec-768.int8.onnx'); if (exists(ic)) cv = ic; } } catch (_) {}
          const envO = Object.assign({}, process.env, {
            PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
            PATH: path.join(payload, 'runtime') + ';' + process.env.PATH,
            PYTHONPATH: py.useBase ? py.site : ''
          });
          const argsO = ['-u', pyScript('rvc_onnx.py'), '--model-onnx', onnxModel2, '--contentvec-onnx', cv,
            '--input', vocals, '--output', aiFile, '--f0-method', f0Method,
            '--pitch', String(pitch), '--protect', String(isNaN(protect) ? 0.4 : protect),
            '--index-rate', String(isNaN(indexRate) ? 0 : indexRate), '--index-k', String(indexK)];
          if (idxPath) { const ap = asciiIndexPath ? asciiIndexPath(idxPath) : idxPath; if (ap) argsO.push('--index', ap); }
          const r2 = await runProc(py.exe, argsO, { env: envO });
          slog('ONNX 转换结束 code=' + r2.code + ' ' + Math.round((Date.now() - convStart) / 1000) + 's');
          let jo = null;
          for (const ln of String(r2.out || '').split(/\r?\n/)) { const t = ln.trim(); if (!t.startsWith('{')) continue; try { const o = JSON.parse(t); if (o && typeof o.ok !== 'undefined') jo = o; } catch (_) {} }
          if (!jo || !jo.ok || !exists(aiFile)) {
            return { ok: false, error: 'ONNX 推理失败：' + ((jo && (jo.error || (jo.warnings || []).join('；'))) || String(r2.err || r2.out || '').slice(-260)) };
          }
          if (jo.warnings && jo.warnings.length) slog('ONNX 警告：' + jo.warnings.join('；'));
        } else {
          ensureRvcIndexK(root);
          const idxArg = [];
          let idxPath = index && exists(index) ? index : '';
          if (!idxPath) { const sib = path.join(path.dirname(model), 'index.index'); if (exists(sib)) idxPath = sib; }
          if (idxPath) {
            const ap = asciiIndexPath ? asciiIndexPath(idxPath) : idxPath;
            if (ap) idxArg.push('--index', ap, '--index-rate', String(indexRate || 0.75));
          } else {
            idxArg.push('--index-rate', '0');
          }
          const rvcPyPath = rvcLocal
            ? [root, py.useBase ? py.site : '', path.join(root, '.pylibs')].filter(Boolean).join(';')
            : root;
          const env2 = Object.assign({}, process.env, {
            PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
            PATH: path.join(payload, 'runtime') + ';' + process.env.PATH,
            RVC_CUDA_GRAPH: '0',
            RVC_INDEX_K: String(indexK),
            PYTHONPATH: rvcPyPath
          });
          const r2 = await runProc(rvcPy, ['-u', '-m', 'infer.cli', '--model', model,
            '--input', vocals, '--output', aiFile, '--f0-method', 'rmvpe',
            '--protect', String(isNaN(protect) ? 0.4 : protect),
            '--pitch', String(pitch), '--format', 'wav', '--overwrite'].concat(idxArg),
            { cwd: root, env: env2 });
          slog('转换结束 code=' + r2.code + ' ' + Math.round((Date.now() - convStart) / 1000) + 's');
          if (r2.code !== 0 || !exists(aiFile)) {
            return { ok: false, error: 'RVC 转换失败：' + String(r2.err || r2.out || '').slice(-300) };
          }
        }
        meta.ai = meta.ai || {};
        meta.ai[key] = {
          model, modelBase, modelMtime, index, indexRate: isNaN(indexRate) ? 0.75 : indexRate,
          protect: isNaN(protect) ? 0.4 : protect, pitch, file: path.basename(aiFile),
          engine: isOnnx ? 'onnx' : 'pth', indexK,
          at: new Date().toISOString()
        };
        writeMeta(dir, meta);
      }
      const ai = Object.assign({ key, path: aiFile }, meta.ai[key]);
      slog('准备完成 ' + Math.round((Date.now() - t0) / 1000) + 's reused=' + reused);
      say('done', { message: '完成', ai: ai.path });
      return {
        ok: true, aiVocal: aiFile, ai, vocals, inst, reused,
        lrc: Array.isArray(meta.lrc) ? meta.lrc : [],
        duration: meta.duration || 0
      };
    } catch (err) {
      slog('失败 ' + String(err && err.message || err));
      return { ok: false, error: String(err && err.message || err) };
    } finally {
      busyRef.value = '';
      try { ctx.resumeTts && await ctx.resumeTts(); } catch (_) {}
    }
  }

  ipcMain.handle('sing:prepare', async (_e, opts) => {
    if (task) return { ok: false, error: 'K歌正在处理中，请等当前任务结束' };
    task = doPrepare(opts || {});
    try { return await task; } finally { task = null; }
  });

  ipcMain.handle('sing:cancel', () => {
    for (const p of procs) {
      try { spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
    }
    procs = new Set();
    return { ok: true };
  });

  // ---------- 导出混音 ----------
  ipcMain.handle('sing:saveMix', async (_e, opts) => {
    try {
      const dir = dirOf(opts && opts.id);
      const meta = dir && readMeta(dir);
      if (!meta) return { ok: false, error: '没有找到歌曲缓存' };
      const tracks = [
        { file: path.join(dir, 'song.wav'), vol: Number(opts.orig) || 0, tag: 'orig' },
        { file: path.join(dir, 'inst.wav'), vol: Number(opts.inst) || 0, tag: 'inst' },
      ];
      const aiFile = opts.aiVocal && exists(String(opts.aiVocal)) ? String(opts.aiVocal) : '';
      if (aiFile) tracks.push({ file: aiFile, vol: Number(opts.ai) || 0, tag: 'ai' });
      const on = tracks.filter((t) => t.vol > 0.001 && exists(t.file));
      if (!on.length) return { ok: false, error: '至少打开一条轨并调高音量' };
      const ff = ffBin();
      const args = ['-y', '-v', 'error'];
      for (const t of on) args.push('-i', t.file);
      const parts = on.map((t, i) => `[${i}:a]volume=${t.vol.toFixed(3)},aresample=48000[a${i}]`);
      const mixIn = on.map((t, i) => `[a${i}]`).join('');
      const filt = parts.join(';') + ';' + mixIn + `amix=inputs=${on.length}:normalize=0:duration=longest,alimiter=limit=0.97[out]`;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const outDir = coverOutputDir();
      const out = path.join(outDir, `K歌_${safeName(meta.name)}_${stamp}.wav`);
      args.push('-filter_complex', filt, '-map', '[out]', '-ar', '44100', '-ac', '2', out);
      const r = await runProc(ff, args, {});
      if (r.code !== 0 || !exists(out)) return { ok: false, error: '混音导出失败：' + String(r.err || '').slice(-200) };
      try {
        const fd = fs.openSync(out, 'r');
        const hb = Buffer.alloc(12);
        fs.readSync(fd, hb, 0, 12, 0);
        fs.closeSync(fd);
        const sig = hb.toString('latin1', 0, 4);
        const okSig = (sig === 'RIFF' && hb.toString('latin1', 8, 12) === 'WAVE') || sig === 'ID3' || sig === 'fLaC' || sig === 'OggS' || (hb[0] === 0xFF && (hb[1] & 0xE0) === 0xE0);
        if (!okSig) { try { fs.unlinkSync(out); } catch (_) {} return { ok: false, error: '输出音频文件头无效（导出失败）' }; }
      } catch (_) {}
      slog('导出混音 ' + out);
      try { notifyDone && notifyDone('K歌导出完成', path.basename(out)); } catch (_) {}
      return { ok: true, path: out };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // ---------- 缓存 ----------
  function dirSize(dir) {
    let total = 0;
    try {
      const walk = (d) => {
        for (const f of fs.readdirSync(d, { withFileTypes: true })) {
          const fp = path.join(d, f.name);
          if (f.isDirectory()) walk(fp);
          else { try { total += fs.statSync(fp).size; } catch (_) {} }
        }
      };
      walk(dir);
    } catch (_) {}
    return total;
  }

  // ---------- 联网搜词（可选，公开接口；失败不阻塞，允许手动粘贴 LRC） ----------
  function httpGetText(url, headers, timeoutMs) {
    return new Promise((resolve) => {
      try {
        const req = https.get(url, {
          headers: Object.assign({
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
            'Accept': '*/*'
          }, headers || {})
        }, (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data }));
        });
        req.setTimeout(timeoutMs || 8000, () => { req.destroy(new Error('timeout')); });
        req.on('error', (e) => resolve({ ok: false, error: String(e && e.message || e) }));
      } catch (e) { resolve({ ok: false, error: String(e && e.message || e) }); }
    });
  }

  async function fetchRetry(url, headers, tries, timeoutMs) {
    let last = '请求失败';
    const n = Math.max(1, tries || 2);
    for (let i = 0; i < n; i += 1) {
      try {
        const r = await httpGetText(url, headers || {}, timeoutMs || 8000);
        if (r && r.ok) return r;
        last = 'HTTP ' + ((r && r.status) || '') + (r && r.error ? (' ' + r.error) : '');
      } catch (e) { last = String((e && e.message) || e); }
      if (i < n - 1) await new Promise((res) => setTimeout(res, 350));
    }
    return { ok: false, error: last };
  }
  function titleMatchScore(title, kw) {
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_()（）\[\]【】·,.，。'"“”]/g, '');
    const t = norm(title);
    const k = norm(kw);
    if (!t || !k) return 0;
    if (t === k) return 100;
    if (t.startsWith(k)) return 85;
    if (t.includes(k)) return 65;
    const tokens = String(kw || '').toLowerCase().split(/\s+/).filter(Boolean);
    let hit = 0;
    for (const tk of tokens) if (t.includes(norm(tk))) hit += 1;
    return tokens.length ? Math.round((hit / tokens.length) * 50) : 0;
  }
  ipcMain.handle('sing:searchLrc', async (_e, payload) => {
    const kw = String((payload && payload.keyword) || '').trim();
    if (!kw) return { ok: false, error: '请输入歌名或歌手' };
    const want = ['auto', 'netease', 'kugou'].includes(payload && payload.provider) ? payload.provider : 'auto';
    const tries = 2;
    const tried = [];
    const items = [];
    if (want === 'auto' || want === 'netease') {
      try {
        const r = await fetchRetry('https://music.163.com/api/search/get/web?s=' + encodeURIComponent(kw) + '&type=1&limit=8', { Referer: 'https://music.163.com/' }, tries, 8000);
        tried.push('网易云(重试' + tries + '次' + (r.ok ? '成功' : '失败') + ')');
        if (r.ok) {
          const j = JSON.parse(r.data);
          const list = (j.result && j.result.songs) || [];
          for (const s of list) {
            const title = s.name || '';
            items.push({ id: String(s.id), title, artist: (s.artists || []).map((a) => a.name).join(' / '), provider: 'netease', krc: false, match: titleMatchScore(title, kw) });
          }
        }
      } catch (e) { tried.push('网易云(异常)'); }
    }
    if ((want === 'auto' && !items.length) || want === 'kugou') {
      try {
        const r2 = await fetchRetry('https://mobilecdn.kugou.com/api/v3/search/song?format=json&keyword=' + encodeURIComponent(kw) + '&page=1&pagesize=8&showtype=1', {}, tries, 8000);
        tried.push('酷狗(重试' + tries + '次' + (r2.ok ? '成功' : '失败') + ')');
        if (r2.ok) {
          const j2 = JSON.parse(r2.data);
          const list2 = (j2.data && j2.data.info) || [];
          for (const s of list2) {
            const title = s.songname || '';
            const artist = s.singername || '';
            items.push({ id: s.hash, title, artist, keyword: kw, provider: 'kugou', krc: true, match: titleMatchScore(title + ' ' + artist, kw) });
          }
        }
      } catch (e) { tried.push('酷狗(异常)'); }
    }
    if (items.length) {
      items.sort((a, b) => (b.match - a.match) || ((b.krc ? 1 : 0) - (a.krc ? 1 : 0)));
      return { ok: true, provider: items[0].provider, items, tried, keyword: kw };
    }
    return { ok: false, error: '联网搜词失败（已尝试：' + tried.join('、') + '），可手动粘贴 LRC 或导入 .lrc / .krc 文件', tried };
  });

  ipcMain.handle('sing:fetchLrc', async (_e, payload) => {
    const provider = String((payload && payload.provider) || 'netease');
    const id = String((payload && payload.id) || '');
    if (!id) return { ok: false, error: '缺少歌曲 id' };
    const tries = 2;
    const tried = [];
    if (provider === 'netease') {
      const r = await fetchRetry('https://music.163.com/api/song/lyric?id=' + encodeURIComponent(id) + '&lv=1&kv=1&tv=-1', { Referer: 'https://music.163.com/' }, tries, 8000);
      tried.push('网易云(重试' + tries + '次' + (r.ok ? '成功' : '失败') + ')');
      if (!r.ok) return { ok: false, error: '获取歌词失败（' + tried.join('、') + '），可手动粘贴 LRC', tried };
      try {
        const j = JSON.parse(r.data);
        const text = (j.lrc && j.lrc.lyric) || '';
        if (!String(text).trim()) return { ok: false, error: '这首歌没有歌词（' + tried.join('、') + '），可换一个来源或手动粘贴', tried };
        return { ok: true, text, lines: parseLrc(text), krc: false, provider: 'netease', tried };
      } catch (e) { return { ok: false, error: '获取歌词失败：返回格式异常，可手动粘贴 LRC', tried }; }
    }
    if (provider === 'kugou') {
      const kw = String((payload && payload.keyword) || '');
      const r = await fetchRetry('https://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=' + encodeURIComponent(kw) + '&hash=' + encodeURIComponent(id) + '&duration=0', {}, tries, 8000);
      tried.push('酷狗检索(重试' + tries + '次' + (r.ok ? '成功' : '失败') + ')');
      if (!r.ok) return { ok: false, error: '获取歌词失败（' + tried.join('、') + '），可手动粘贴 LRC', tried };
      try {
        const j = JSON.parse(r.data);
        const c = (j.candidates || [])[0];
        if (!c) return { ok: false, error: '这首歌没有歌词（' + tried.join('、') + '），可换一个来源或手动粘贴', tried };
        // 优先逐字 KRC
        try {
          const rk = await fetchRetry('https://lyrics.kugou.com/download?ver=1&client=pc&id=' + encodeURIComponent(c.id) + '&accesskey=' + encodeURIComponent(c.accesskey) + '&fmt=krc&charset=utf8', {}, tries, 8000);
          if (rk.ok) {
            const jk = JSON.parse(rk.data);
            const buf = Buffer.from(String(jk.content || ''), 'base64');
            const lines = tryDecodeKrc(buf);
            if (lines && lines.length) {
              return { ok: true, krc: true, provider: 'kugou', lines, tried, text: lines.map((l) => l.text).join('\n') };
            }
          }
        } catch (e) { /* 退回 LRC */ }
        // 退回逐行 LRC
        const r2 = await fetchRetry('https://lyrics.kugou.com/download?ver=1&client=pc&id=' + encodeURIComponent(c.id) + '&accesskey=' + encodeURIComponent(c.accesskey) + '&fmt=lrc&charset=utf8', {}, tries, 8000);
        tried.push('酷狗歌词(重试' + tries + '次' + (r2.ok ? '成功' : '失败') + ')');
        if (!r2.ok) return { ok: false, error: '下载歌词失败（' + tried.join('、') + '），可手动粘贴 LRC', tried };
        const j2 = JSON.parse(r2.data);
        const text = Buffer.from(String(j2.content || ''), 'base64').toString('utf8');
        if (!text.trim()) return { ok: false, error: '这首歌没有歌词（' + tried.join('、') + '），可手动粘贴 LRC', tried };
        return { ok: true, krc: false, provider: 'kugou', text, lines: parseLrc(text), tried };
      } catch (e) { return { ok: false, error: '获取歌词失败：返回格式异常，可手动粘贴 LRC', tried }; }
    }
    return { ok: false, error: '不支持的歌词源（可用：网易云 / 酷狗）' };
  });

  ipcMain.handle('sing:cacheInfo', () => {
    try {
      const root = singRoot();
      const items = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => {
        const dir = path.join(root, d.name);
        const meta = readMeta(dir) || {};
        const ai = meta.ai ? Object.keys(meta.ai).filter((k) => exists(path.join(dir, meta.ai[k].file))).map((k) => Object.assign({ key: k, path: path.join(dir, meta.ai[k].file) }, meta.ai[k])) : [];
        return {
          id: d.name, sizeMB: Math.round(dirSize(dir) / 104857.6) / 10,
          name: meta.name || d.name, duration: meta.duration || 0,
          hasSong: exists(path.join(dir, 'song.wav')), hasInst: exists(path.join(dir, 'inst.wav')), hasVocals: exists(path.join(dir, 'vocals.wav')),
          ai, hasLrc: Array.isArray(meta.lrc) && meta.lrc.length > 0
        };
      }).sort((a, b) => b.sizeMB - a.sizeMB);
      return { ok: true, root, items, totalMB: Math.round(items.reduce((s, x) => s + x.sizeMB, 0) * 10) / 10 };
    } catch (err) { return { ok: false, error: err.message, root: singRoot(), items: [], totalMB: 0 }; }
  });

  ipcMain.handle('sing:clearCache', () => {
    try {
      const root = singRoot();
      for (const d of fs.readdirSync(root, { withFileTypes: true })) rmrf(path.join(root, d.name));
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('sing:openDir', async (_e, payload) => {
    try {
      const dir = payload && payload.id ? dirOf(payload.id) : singRoot();
      if (!dir || !exists(dir)) return { ok: false, error: '目录不存在' };
      const err = await ctx.shell.openPath(dir);
      return { ok: !err, error: err || '' };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  // ---------- 本地媒体协议处理（wvmedia://sing/<id>/<file>、wvmedia://out/<file>） ----------
  const MIME = { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.json': 'application/json', '.lrc': 'text/plain; charset=utf-8' };
  function handleMedia(req) {
    try {
      const u = new URL(req.url);
      const host = u.host;
      const segs = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
      if (!segs.length) return new Response('not found', { status: 404 });
      let base;
      if (host === 'sing') base = path.resolve(singRoot());
      else if (host === 'out') base = path.resolve(coverOutputDir());
      else if (host === 'project') base = path.resolve(path.join(app.getPath('userData'), 'projects'));
      else return new Response('not found', { status: 404 });
      const abs = path.resolve(base, segs.join('/'));
      if (abs !== base && !abs.startsWith(base + path.sep)) return new Response('forbidden', { status: 403 });
      if (!exists(abs)) return new Response('not found', { status: 404 });
      const st = fs.statSync(abs);
      if (!st.isFile()) return new Response('not found', { status: 404 });
      const ext = path.extname(abs).toLowerCase();
      const mime = MIME[ext] || 'application/octet-stream';
      const range = req.headers.get('range') || '';
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        let start = m[1] ? parseInt(m[1], 10) : 0;
        let end = m[2] ? parseInt(m[2], 10) : st.size - 1;
        if (isNaN(start) || start < 0) start = 0;
        if (isNaN(end) || end >= st.size) end = st.size - 1;
        if (start > end) return new Response('range', { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } });
        const stream = fs.createReadStream(abs, { start, end });
        return new Response(Readable.toWeb(stream), {
          status: 206,
          headers: {
            'Content-Type': mime,
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${st.size}`,
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store'
          }
        });
      }
      const stream = fs.createReadStream(abs);
      return new Response(Readable.toWeb(stream), {
        status: 200,
        headers: { 'Content-Type': mime, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }
      });
    } catch (err) {
      return new Response('error ' + (err && err.message), { status: 500 });
    }
  }

  return {
    isBusy: () => !!task || !!busyRef.value,
    handleMedia,
    dirOf,
    readMeta,
    singRoot
  };
};
