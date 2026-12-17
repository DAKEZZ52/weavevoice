'use strict';

// 项目资产 / 版本管理 / 任务队列（串行执行 + 持久化 + 失败分类与重试 + 重启续跑）
// 目录：%APPDATA%\weavevoice\projects\<project_id>\
//   source.<ext>  vocals.wav  instrumental.wav  ai_vocal.wav  result.wav  lyrics.lrc
//   metadata.json  quality_report.json  versions.json  versions\v1\.. v2\..
module.exports = function setupProjects(ctx) {
  const { ipcMain, app, fs, path, spawn, send, log, coverOutputDir, payloadRoot, pythonRuntime, pyScript, sing } = ctx;
  const { shell } = require('electron');

  const projectsRoot = () => path.join(app.getPath('userData'), 'projects');
  const queueFile = () => path.join(projectsRoot(), 'queue.json');
  const ensure = (d) => fs.mkdirSync(d, { recursive: true });
  const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return dflt; } };
  const writeJson = (f, o) => { ensure(path.dirname(f)); fs.writeFileSync(f, JSON.stringify(o, null, 2), 'utf8'); };
  const nowIso = () => new Date().toISOString();
  const stamp = () => nowIso().replace(/[:.]/g, '-').slice(0, 19);
  const safeId = (id) => String(id || '').replace(/[^a-zA-Z0-9_\-]/g, '');
  const projDir = (id) => path.join(projectsRoot(), safeId(id));
  const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) || 'project';

  // 资产类型 → 项目根目录下的规范文件名
  const ASSET_NAME = {
    SOURCE_VOCAL: 'vocals.wav',
    INSTRUMENTAL: 'instrumental.wav',
    AI_VOCAL: 'ai_vocal.wav',
    RESULT_AUDIO: 'result.wav',
    LYRICS: 'lyrics.lrc',
    QUALITY_REPORT: 'quality_report.json',
    METADATA: 'metadata.json'
  };
  const ASSET_TYPES = Object.keys(ASSET_NAME);

  const versionsFile = (dir) => path.join(dir, 'versions.json');
  const loadVersions = (dir) => {
    const v = readJson(versionsFile(dir), null);
    if (!v || !Array.isArray(v.list)) return { current: '', list: [] };
    return v;
  };
  const saveVersions = (dir, v) => writeJson(versionsFile(dir), v);
  const vdir = (dir, vid) => path.join(dir, 'versions', safeId(vid));

  // 把 current 版本的资产镜像到项目根目录，并写 metadata.json
  function mirrorCurrent(dir, versions) {
    const metaPath = path.join(dir, 'metadata.json');
    const meta = readJson(metaPath, null) || { id: path.basename(dir), name: path.basename(dir) };
    const cur = versions.list.find((v) => v.id === versions.current);
    const assets = {};
    if (cur) {
      for (const a of cur.assets || []) {
        const src = path.join(vdir(dir, cur.id), a.file);
        const dst = path.join(dir, a.file);
        if (!fs.existsSync(src)) continue;
        try { if (path.resolve(src) !== path.resolve(dst)) fs.copyFileSync(src, dst); } catch (_) {}
        try { assets[a.type] = { type: a.type, name: a.file, file: a.file, size: fs.statSync(dst).size, updatedAt: a.updatedAt || nowIso() }; } catch (_) {}
      }
    }
    meta.current = versions.current;
    meta.version = versions.current;
    meta.assets = assets;
    meta.versionCount = versions.list.length;
    meta.updatedAt = nowIso();
    writeJson(metaPath, meta);
    return meta;
  }

  function summarize(dir) {
    const meta = readJson(path.join(dir, 'metadata.json'), null);
    if (!meta || !meta.id) return null;
    const versions = loadVersions(dir);
    return {
      id: meta.id,
      name: meta.name || meta.id,
      title: meta.title || meta.name || meta.id,
      voice: meta.voice || '',
      key: meta.key || '',
      duration: Number(meta.duration) || 0,
      favorite: !!meta.favorite,
      cover: meta.cover || '',
      createdAt: meta.createdAt || '',
      updatedAt: meta.updatedAt || '',
      current: versions.current,
      versionCount: versions.list.length,
      versions: versions.list.map((v) => ({ id: v.id, label: v.label || v.id, createdAt: v.createdAt || '', assetTypes: (v.assets || []).map((a) => a.type) })),
      assets: meta.assets || {},
      quality: readJson(path.join(dir, 'quality_report.json'), null),
      dir
    };
  }

  // 本地封面色卡（歌名首字 + 音色色卡），不依赖网络
  function makeCoverSvg(title, voice) {
    const palettes = [['#ee7a33', '#f9d9c0'], ['#3b7ea1', '#cfe8f3'], ['#5b8c5a', '#dcefd8'], ['#8a5fb3', '#ead9f7'], ['#b3543f', '#f6d6cc'], ['#2f6f6b', '#cdeae7']];
    let h = 0;
    const s = String((voice || '') + '|' + (title || ''));
    for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    const pal = palettes[h % palettes.length];
    const ch = String(title || '未').trim().slice(0, 1) || '未';
    const esc = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320" viewBox="0 0 320 320">' +
      '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="' + pal[0] + '"/><stop offset="1" stop-color="' + pal[1] + '"/></linearGradient></defs>' +
      '<rect width="320" height="320" rx="28" fill="url(#g)"/>' +
      '<circle cx="260" cy="60" r="90" fill="#ffffff" fill-opacity="0.12"/>' +
      '<text x="160" y="192" text-anchor="middle" font-family="Microsoft YaHei, Segoe UI, sans-serif" font-size="140" font-weight="700" fill="#ffffff" fill-opacity="0.95">' + esc(ch) + '</text>' +
      '<text x="24" y="296" font-family="Microsoft YaHei, Segoe UI, sans-serif" font-size="18" fill="#ffffff" fill-opacity="0.85">' + esc(String(title || '').slice(0, 14)) + (voice ? ' · ' + esc(voice) : '') + '</text>' +
      '</svg>';
  }

  // 读 wav 头算时长（秒）；非 wav 返回 0
  function wavDuration(file) {
    try {
      if (!file || !fs.existsSync(file)) return 0;
      const size = fs.statSync(file).size;
      const fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(12);
      fs.readSync(fd, head, 0, 12, 0);
      if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') { fs.closeSync(fd); return 0; }
      let off = 12; let byteRate = 0; let dataSize = 0;
      while (off + 8 <= size) {
        const fh = Buffer.alloc(8);
        fs.readSync(fd, fh, 0, 8, off);
        const id = fh.toString('latin1', 0, 4);
        const csize = fh.readUInt32LE(4);
        if (id === 'fmt ') {
          const b = Buffer.alloc(Math.min(csize, 40));
          fs.readSync(fd, b, 0, b.length, off + 8);
          if (b.length >= 16) byteRate = b.readUInt32LE(8);
        } else if (id === 'data') {
          dataSize = Math.min(csize, size - off - 8);
          break;
        }
        off += 8 + csize + (csize % 2);
        if (csize === 0) break;
      }
      fs.closeSync(fd);
      if (byteRate > 0 && dataSize > 0) return Math.round((dataSize / byteRate) * 100) / 100;
      return 0;
    } catch (_) { return 0; }
  }

  // 新版本：继承当前版本资产，按 files 覆盖/新增 { TYPE: 文件路径 }
  function createVersion(dir, opts) {
    const o = opts || {};
    const versions = loadVersions(dir);
    let n = versions.list.length + 1;
    let vid = 'v' + n;
    while (versions.list.some((v) => v.id === vid)) { n += 1; vid = 'v' + n; }
    const dstDir = vdir(dir, vid);
    ensure(dstDir);
    const prev = versions.list.find((v) => v.id === versions.current);
    const assets = [];
    if (prev) {
      for (const a of prev.assets || []) {
        const src = path.join(vdir(dir, prev.id), a.file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(dstDir, a.file));
          assets.push({ type: a.type, file: a.file, updatedAt: a.updatedAt || nowIso() });
        }
      }
    }
    for (const type of Object.keys(o.files || {})) {
      const spec = o.files[type];
      const srcPath = typeof spec === 'string' ? spec : (spec && (spec.path || spec.file));
      if (!srcPath || !fs.existsSync(srcPath)) continue;
      const fname = ASSET_NAME[type] || (String(type).toLowerCase() + path.extname(srcPath));
      const target = path.join(dstDir, fname);
      if (path.resolve(srcPath) !== path.resolve(target)) fs.copyFileSync(srcPath, target);
      const idx = assets.findIndex((a) => a.type === type);
      const rec = { type, file: fname, updatedAt: nowIso() };
      if (idx >= 0) assets[idx] = rec; else assets.push(rec);
    }
    const version = { id: vid, label: String(o.label || ('版本 ' + n)), createdAt: nowIso(), assets };
    versions.list.push(version);
    // 若显式指定切回某版本（createVersion 默认切到新版本）
    versions.current = o.keepCurrent || vid;
    saveVersions(dir, versions);
    mirrorCurrent(dir, versions);
    return version;
  }

  function createProject(opts) {
    const o = opts || {};
    const name = String(o.name || '未命名项目').trim().slice(0, 80) || '未命名项目';
    const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const dir = projDir(id);
    ensure(dir);
    const files = {};
    // 从歌曲缓存（sing/<id>）导入
    if (o.songId && sing && typeof sing.dirOf === 'function') {
      const sd = sing.dirOf(o.songId);
      if (sd && fs.existsSync(sd)) {
        const pick = (n) => { const p = path.join(sd, n); return fs.existsSync(p) ? p : ''; };
        if (pick('vocals.wav')) files.SOURCE_VOCAL = pick('vocals.wav');
        if (pick('inst.wav')) files.INSTRUMENTAL = pick('inst.wav');
        const ais = fs.readdirSync(sd).filter((f) => /^ai_vocal_.*\.wav$/i.test(f)).sort();
        if (ais.length) files.AI_VOCAL = path.join(sd, ais[ais.length - 1]);
        if (pick('lyrics.lrc')) files.LYRICS = pick('lyrics.lrc');
        let lrcText = '';
        try { const meta = (sing.readMeta && sing.readMeta(sd)) || {}; if (Array.isArray(meta.lrc) && meta.lrc.length) lrcText = meta.lrc.map((l) => '[' + (Number(l.t) || 0).toFixed(2) + ']' + (l.text || '')).join('\n'); } catch (_) {}
        if (!files.LYRICS && lrcText) { const tmp = path.join(dir, '_tmp.lrc'); fs.writeFileSync(tmp, lrcText, 'utf8'); files.LYRICS = tmp; }
      }
    }
    if (o.sourcePath && fs.existsSync(o.sourcePath)) {
      const ext = path.extname(o.sourcePath) || '.wav';
      const dst = path.join(dir, 'source' + ext);
      try { fs.copyFileSync(o.sourcePath, dst); } catch (_) {}
    }
    if (o.audioPath && fs.existsSync(o.audioPath)) files[o.audioRole || 'SOURCE_VOCAL'] = o.audioPath;
    if (o.files) for (const k of Object.keys(o.files)) { if (ASSET_TYPES.includes(k) && o.files[k] && fs.existsSync(o.files[k])) files[k] = o.files[k]; }
    const title = String(o.title || name).slice(0, 80);
    const voice = String(o.voice || '').slice(0, 60);
    const key = String(o.key || '—').slice(0, 24);
    let duration = Number(o.duration) || 0;
    if (!duration) duration = wavDuration(files.SOURCE_VOCAL) || wavDuration(files.AI_VOCAL) || wavDuration(o.sourcePath || '');
    let resDuration = Number(o.resultDuration) || 0;
    if (!resDuration) resDuration = wavDuration(o.sourcePath || '') || wavDuration(files.INSTRUMENTAL) || duration;
    try { fs.writeFileSync(path.join(dir, 'cover.svg'), makeCoverSvg(title, voice), 'utf8'); } catch (_) {}
    const meta = { id, name, title, voice, key, duration, favorite: !!o.favorite, cover: 'cover.svg', createdAt: nowIso(), updatedAt: nowIso() };
    writeJson(path.join(dir, 'metadata.json'), meta);
    saveVersions(dir, { current: '', list: [] });
    createVersion(dir, { label: '初始版本', files });
    try { fs.unlinkSync(path.join(dir, '_tmp.lrc')); } catch (_) {}
    return summarize(dir);
  }

  // ---------- 任务队列（串行，持久化到 projects/queue.json） ----------
  let queue = readJson(queueFile(), null);
  if (!queue || !Array.isArray(queue.tasks)) queue = { seq: 0, tasks: [] };
  let runningTask = null;
  let etaTimer = null;
  let seq = queue.seq || 0;
  const saveQueue = () => writeJson(queueFile(), Object.assign(queue, { seq }));
  const broadcast = (task) => { try { send('projects:task', task); } catch (_) {} };
  const CODE_TEXT = {
    INPUT_INVALID: '输入无效：文件缺失或格式不支持',
    SEPARATION_FAILED: '人声/伴奏分离失败',
    INFERENCE_FAILED: '推理/生成失败',
    GPU_OOM: '显存不足（GPU OOM）：关闭其它占用显卡的任务后重试',
    DISK_FULL: '磁盘空间不足：请清理后重试',
    OFFLINE: '网络不可用：离线任务可稍后重试',
    UNKNOWN: '未知错误'
  };
  const TYPE_LABEL = { QUALITY: '素材体检', MIX: '混音生成成品', EXPORT: '导出资产' };
  function taskError(code, detail) { const e = new Error(detail || code); e.taskCode = code; return e; }
  function classify(err) {
    if (err && err.taskCode) return { code: err.taskCode, text: CODE_TEXT[err.taskCode] || String(err.message || '') };
    const msg = String((err && (err.detail || err.message)) || err || '');
    let code = 'UNKNOWN';
    if (/out of memory|cuda.*oom|OutOfMemory|CUDA error/i.test(msg)) code = 'GPU_OOM';
    else if (/ENOSPC|no space left|disk full|not enough space/i.test(msg)) code = 'DISK_FULL';
    else if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|getaddrinfo|network|offline|fetch failed/i.test(msg)) code = 'OFFLINE';
    else if (/uvr|separat|分离/i.test(msg)) code = 'SEPARATION_FAILED';
    else if (/inference|rvc|conver|推理/i.test(msg)) code = 'INFERENCE_FAILED';
    else if (/ENOENT|not found|no such file|invalid|missing|不存在/i.test(msg)) code = 'INPUT_INVALID';
    return { code, text: CODE_TEXT[code] };
  }
  function publicTask(t) { return Object.assign({}, t); }
  function listTasks(projectId) {
    return queue.tasks
      .filter((t) => !projectId || t.projectId === projectId)
      .slice().sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0) || (a.createdAt < b.createdAt ? -1 : 1))
      .map(publicTask);
  }
  function persistAndSend(task) { saveQueue(); broadcast(publicTask(task)); }

  function runPyProfile(inputFile) {
    return new Promise((resolve) => {
      const root = payloadRoot();
      const rt = pythonRuntime(root);
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        PYTHONPATH: rt.useBase ? root + ';' + rt.site : root
      });
      let p;
      try { p = spawn(rt.exe, ['-u', pyScript('dataset_profile.py'), '--input', inputFile, '--max-seconds', '120'], { env, windowsHide: true }); }
      catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }); return; }
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => resolve({ ok: false, error: String((e && e.message) || e) }));
      p.on('close', () => {
        const lines = String(out).split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
        for (let i = lines.length - 1; i >= 0; i -= 1) { try { resolve(JSON.parse(lines[i])); return; } catch (_) {} }
        resolve({ ok: false, error: err.slice(-200) || '体检脚本无输出' });
      });
    });
  }

  async function executeTask(task) {
    const dir = projDir(task.projectId);
    const sum = summarize(dir);
    if (!sum) throw taskError('INPUT_INVALID', '项目不存在或已被删除');
    const assets = sum.assets || {};
    const p = task.payload || {};
    if (task.type === 'QUALITY') {
      const a = assets.SOURCE_VOCAL || assets.AI_VOCAL;
      const file = a && path.join(dir, a.file);
      if (!file || !fs.existsSync(file)) throw taskError('INPUT_INVALID', '项目里没有可用的人声（SOURCE_VOCAL / AI_VOCAL）');
      task.progress = 15; persistAndSend(task);
      const r = await runPyProfile(file);
      if (!r || !r.ok) throw taskError('SEPARATION_FAILED', '素材分析失败：' + String((r && r.error) || ''));
      task.progress = 85; persistAndSend(task);
      const qFile = path.join(dir, 'quality_report_' + task.id + '.json');
      fs.writeFileSync(qFile, JSON.stringify(r, null, 2), 'utf8');
      createVersion(dir, { label: '素材体检', files: { QUALITY_REPORT: qFile } });
      try { fs.unlinkSync(qFile); } catch (_) {}
      task.result = { score: r.dataset_quality_score, issues: r.issues || [] };
      return;
    }
    if (task.type === 'MIX') {
      const vt = p.vocalType || 'AI_VOCAL';
      const ai = assets[vt] && path.join(dir, assets[vt].file);
      const inst = assets.INSTRUMENTAL && path.join(dir, assets.INSTRUMENTAL.file);
      if (!ai || !fs.existsSync(ai)) throw taskError('INPUT_INVALID', '项目里没有可混音的人声资产（' + vt + '）');
      if (!inst || !fs.existsSync(inst)) throw taskError('INPUT_INVALID', '项目里没有伴奏（instrumental.wav）');
      task.progress = 10; persistAndSend(task);
      const out = path.join(dir, 'result_' + task.id + '.wav');
      const ff = path.join(payloadRoot(), 'runtime', 'ffmpeg.exe');
      const av = Math.max(0, Math.min(2, Number(p.volumeVocal != null ? p.volumeVocal : 1)));
      const iv = Math.max(0, Math.min(2, Number(p.volumeInst != null ? p.volumeInst : 0.75)));
      const filt = '[0:a]aresample=48000,volume=' + av + '[v];[1:a]aresample=48000,volume=' + iv + '[i];[v][i]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.97[out]';
      await new Promise((resolve, reject) => {
        let pp;
        try {
          pp = spawn(ff, ['-y', '-v', 'error', '-i', ai, '-i', inst, '-filter_complex', filt, '-map', '[out]', '-ar', '44100', '-ac', '2', out], { windowsHide: true });
        } catch (e) { reject(taskError('INFERENCE_FAILED', String((e && e.message) || e))); return; }
        let errTxt = '';
        pp.stderr.on('data', (d) => { errTxt += d; });
        pp.on('error', (e) => reject(taskError('INFERENCE_FAILED', String((e && e.message) || e))));
        pp.on('close', (code) => {
          if (code !== 0 || !fs.existsSync(out)) {
            reject(taskError(/No space left|ENOSPC/i.test(errTxt) ? 'DISK_FULL' : 'INFERENCE_FAILED', errTxt.slice(-300) || 'ffmpeg 混音失败'));
          } else resolve();
        });
      });
      try {
        const fd = fs.openSync(out, 'r');
        const hb = Buffer.alloc(12);
        fs.readSync(fd, hb, 0, 12, 0);
        fs.closeSync(fd);
        const sig = hb.toString('latin1', 0, 4);
        const okSig = (sig === 'RIFF' && hb.toString('latin1', 8, 12) === 'WAVE') || sig === 'ID3' || sig === 'fLaC' || sig === 'OggS';
        if (!okSig) throw taskError('INFERENCE_FAILED', '输出音频文件头无效（混音渲染失败）');
      } catch (e) { if (e && e.taskCode) throw e; throw taskError('INFERENCE_FAILED', '无法读取混音输出文件'); }
      task.progress = 90; persistAndSend(task);
      const v = createVersion(dir, { label: p.label || '混音成品', files: { RESULT_AUDIO: out } });
      try { fs.unlinkSync(out); } catch (_) {}
      task.result = { version: v.id };
      return;
    }
    if (task.type === 'EXPORT') {
      const at = p.assetType || 'RESULT_AUDIO';
      const a = assets[at];
      if (!a) throw taskError('INPUT_INVALID', '当前版本没有该资产：' + at);
      const src = path.join(dir, a.file);
      if (!fs.existsSync(src)) throw taskError('INPUT_INVALID', '资产文件不存在：' + a.file);
      const outDir = coverOutputDir();
      ensure(outDir);
      const out = path.join(outDir, safeName(sum.name) + '_' + at + '_' + stamp() + path.extname(a.file || '.wav'));
      fs.copyFileSync(src, out);
      task.progress = 100;
      task.result = { path: out };
      return;
    }
    throw taskError('INPUT_INVALID', '未知任务类型：' + task.type);
  }

  function startEtaTimer() {
    if (etaTimer) return;
    etaTimer = setInterval(() => {
      if (!runningTask) return;
      const el = (Date.now() - new Date(runningTask.startedAt).getTime()) / 1000;
      const pr = Number(runningTask.progress) || 0;
      runningTask.etaSec = pr > 3 ? Math.max(1, Math.round(el * (100 - pr) / pr)) : null;
      taskUpdated(runningTask);
    }, 1000);
  }
  function stopEtaTimer() { if (etaTimer) { clearInterval(etaTimer); etaTimer = null; } }
  function taskUpdated(task) { broadcast(publicTask(task)); try { send('projects:task-update', publicTask(task)); } catch (_) {} }

  async function runOne(task) {
    runningTask = task;
    task.status = 'RUNNING';
    task.startedAt = nowIso();
    task.updatedAt = nowIso();
    task.progress = 0;
    task.etaSec = null;
    task.errorCode = null;
    task.errorText = '';
    task.errorDetail = '';
    saveQueue();
    broadcast(publicTask(task));
    startEtaTimer();
    try {
      await executeTask(task);
      task.status = 'SUCCESS';
      task.progress = 100;
      task.etaSec = 0;
      task.finishedAt = nowIso();
      task.updatedAt = nowIso();
      log('[projects] 任务完成 ' + task.type + ' ' + task.id + ' ' + task.projectName);
    } catch (err) {
      const c = classify(err);
      task.status = 'FAILED';
      task.errorCode = c.code;
      task.errorText = c.text;
      task.errorDetail = String((err && (err.detail || err.message)) || err || '').slice(0, 500);
      task.finishedAt = nowIso();
      task.updatedAt = nowIso();
      task.etaSec = null;
      log('[projects] 任务失败 ' + task.type + ' ' + task.id + ' ' + c.code + ' ' + task.errorDetail);
    }
    runningTask = null;
    stopEtaTimer();
    saveQueue();
    broadcast(publicTask(task));
    try { send('projects:updated', { projectId: task.projectId, taskId: task.id }); } catch (_) {}
  }

  async function pump() {
    if (runningTask) return;
    let next = queue.tasks.filter((t) => t.status === 'QUEUED').sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0))[0];
    if (!next) {
      next = queue.tasks.filter((t) => t.status === 'PENDING').sort((a, b) => (a.enqueuedAt || 0) - (b.enqueuedAt || 0))[0];
      if (next) { next.status = 'QUEUED'; next.updatedAt = nowIso(); saveQueue(); broadcast(publicTask(next)); }
    }
    if (!next) return;
    await runOne(next);
    pump();
  }

  function addTask(projectId, type, payload, label) {
    seq += 1;
    const dir = projDir(projectId);
    const meta = readJson(path.join(dir, 'metadata.json'), null) || {};
    const task = {
      id: 't' + Date.now().toString(36) + seq.toString(36),
      projectId, projectName: meta.name || projectId,
      type, label: label || (payload && payload.label) || TYPE_LABEL[type] || type,
      status: 'PENDING', progress: 0, etaSec: null,
      createdAt: nowIso(), enqueuedAt: Date.now(), startedAt: '', finishedAt: '',
      attempts: 0, errorCode: null, errorText: '', errorDetail: '', payload: payload || {}, result: null
    };
    queue.tasks.push(task);
    saveQueue();
    broadcast(publicTask(task));
    return task;
  }

  // ---------- IPC ----------
  ipcMain.handle('projects:list', () => {
    const out = [];
    const root = projectsRoot();
    if (fs.existsSync(root)) {
      for (const name of fs.readdirSync(root)) {
        const d = path.join(root, name);
        try { if (!fs.statSync(d).isDirectory()) continue; } catch (_) { continue; }
        const s = summarize(d);
        if (s) out.push(s);
      }
    }
    out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { ok: true, projects: out };
  });
  ipcMain.handle('projects:create', (_e, payload) => {
    try { return { ok: true, project: createProject(payload || {}) }; }
    catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:get', (_e, payload) => {
    const dir = projDir(payload && payload.id);
    const s = summarize(dir);
    if (!s) return { ok: false, error: '项目不存在' };
    return { ok: true, project: s, assets: s.assets, tasks: listTasks(s.id), runningTask: runningTask ? runningTask.id : '' };
  });
  ipcMain.handle('projects:newVersion', (_e, payload) => {
    try {
      const dir = projDir(payload && payload.id);
      if (!summarize(dir)) return { ok: false, error: '项目不存在' };
      const files = (payload && payload.files) || {};
      // 允许传外部文件路径；也允许传现有 sing 缓存文件
      const v = createVersion(dir, { label: (payload && payload.label) || '重做', files });
      return { ok: true, project: summarize(dir), version: v };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:favorite', (_e, payload) => {
    try {
      const dir = projDir(payload && payload.id);
      const metaPath = path.join(dir, 'metadata.json');
      const meta = readJson(metaPath, null);
      if (!meta) return { ok: false, error: '项目不存在' };
      meta.favorite = !!(payload && payload.favorite);
      meta.updatedAt = nowIso();
      writeJson(metaPath, meta);
      return { ok: true, project: summarize(dir) };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:switchVersion', (_e, payload) => {
    try {
      const dir = projDir(payload && payload.id);
      const versions = loadVersions(dir);
      const vid = String((payload && payload.version) || '');
      if (!versions.list.some((v) => v.id === vid)) return { ok: false, error: '版本不存在：' + vid };
      versions.current = vid;
      saveVersions(dir, versions);
      mirrorCurrent(dir, versions);
      return { ok: true, project: summarize(dir) };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:delete', (_e, payload) => {
    try {
      const id = safeId(payload && payload.id);
      if (!id) return { ok: false, error: '缺少项目 id' };
      const dir = projDir(id);
      try { if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
      queue.tasks = queue.tasks.filter((t) => t.projectId !== id);
      saveQueue();
      return { ok: true };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:enqueue', (_e, payload) => {
    try {
      const projectId = safeId(payload && payload.projectId);
      const dir = projDir(projectId);
      if (!summarize(dir)) return { ok: false, error: '项目不存在' };
      const type = String((payload && payload.type) || '').toUpperCase();
      if (!TYPE_LABEL[type]) return { ok: false, error: '不支持的任务类型：' + type };
      const task = addTask(projectId, type, (payload && payload.payload) || {}, payload && payload.label);
      setTimeout(() => { pump(); }, 20);
      return { ok: true, task };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:tasks', (_e, payload) => ({
    ok: true, tasks: listTasks(payload && payload.projectId), runningTask: runningTask ? runningTask.id : ''
  }));
  ipcMain.handle('projects:retry', (_e, payload) => {
    try {
      const t = queue.tasks.find((x) => x.id === (payload && payload.id));
      if (!t) return { ok: false, error: '任务不存在' };
      if (t.status === 'RUNNING' || t.status === 'QUEUED') return { ok: false, error: '任务正在排队或运行中' };
      t.status = 'PENDING';
      t.progress = 0;
      t.etaSec = null;
      t.errorCode = null;
      t.errorText = '';
      t.errorDetail = '';
      t.attempts = (t.attempts || 0) + 1;
      t.enqueuedAt = Date.now();
      t.updatedAt = nowIso();
      saveQueue();
      broadcast(publicTask(t));
      setTimeout(() => { pump(); }, 20);
      return { ok: true, task: publicTask(t) };
    } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });
  ipcMain.handle('projects:exportAsset', async (_e, payload) => {
    const task = addTask(safeId(payload && payload.id), 'EXPORT', { assetType: (payload && payload.type) || 'RESULT_AUDIO' }, '导出资产');
    setTimeout(() => { pump(); }, 20);
    // 等它跑完（简单等待，导出是拷贝操作，很快）
    for (let i = 0; i < 100; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      if (task.status === 'SUCCESS') return { ok: true, path: (task.result && task.result.path) || '' };
      if (task.status === 'FAILED') return { ok: false, error: task.errorText + (task.errorDetail ? '：' + task.errorDetail : '') };
    }
    return { ok: false, error: '导出超时' };
  });
  ipcMain.handle('projects:openDir', (_e, payload) => {
    const dir = projDir(payload && payload.id);
    if (!fs.existsSync(dir)) return { ok: false, error: '项目不存在' };
    try { shell.openPath(dir); return { ok: true }; } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  });

  // 启动时把上次未完成的任务（RUNNING / QUEUED）退回 PENDING 并自动续跑
  try {
    let changed = false;
    for (const t of queue.tasks) {
      if (t.status === 'RUNNING' || t.status === 'QUEUED') {
        t.status = 'PENDING';
        t.resumeCount = (t.resumeCount || 0) + 1;
        t.errorCode = null; t.errorText = ''; t.errorDetail = '';
        changed = true;
      }
    }
    if (changed) saveQueue();
    setTimeout(() => { pump(); }, 1500);
  } catch (err) { log('[projects] 初始化队列失败 ' + (err && err.message)); }

  return { root: projectsRoot, isBusy: () => !!runningTask || queue.tasks.some((t) => t.status === 'PENDING' || t.status === 'QUEUED') };
};
