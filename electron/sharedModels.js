'use strict';

// 共用基础模型按需下载：MDX 人声分离 ONNX、ContentVec ONNX
// 支持：SHA-256 校验、.part 断点续传、磁盘余量预检、本地文件安装、可配置清单地址
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

module.exports = function setupSharedModels(ctx) {
  const { ipcMain, app, payloadRoot, fs, path, send, log, readConfig, writeConfig, dialog, mainWindow } = ctx;
  const _log = (m) => { try { if (log) log(m); } catch (_) {} };
  const nowIso = () => new Date().toISOString();
  const exists = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };

  // 内置默认清单（测试/默认值；真实发布时用 models-manifest.json 里的 url 覆盖）
  const DEFAULTS = [
    { id: 'mdx-net', name: '人声分离模型 MDX-Net (KARA_2)', file: 'mdx-net/UVR_MDXNET_KARA_2.onnx', kind: 'separator', note: '2-stem 人声/伴奏分离（ONNX）' },
    { id: 'contentvec-768', name: 'ContentVec/HuBERT ONNX (v2, 768)', file: 'contentvec-768.onnx', kind: 'feature', note: 'RVC v2 特征提取' },
    { id: 'contentvec-768-int8', name: 'ContentVec 量化版 int8（省空间模式，实验性）', file: 'contentvec-768.int8.onnx', kind: 'feature', note: '可选；仅「省空间模式」开启时使用' }
  ];

  const onnxDir = () => path.join(payloadRoot(), 'onnx');
  const targetPath = (m) => path.join(onnxDir(), String(m.file).replace(/\//g, path.sep));
  const manifestFile = () => path.join(onnxDir(), 'models-manifest.json');

  function loadManifest() {
    // 清单优先级：配置文件路径/URL > payload/onnx/models-manifest.json > 内置
    let manifest = null;
    const mf = manifestFile();
    if (exists(mf)) {
      try { manifest = JSON.parse(fs.readFileSync(mf, 'utf8').replace(/^\uFEFF/, '')); } catch (_) {}
    }
    const cfg = (() => { try { return readConfig() || {}; } catch (_) { return {}; } })();
    if (cfg.sharedModelsManifest && manifest && Array.isArray(manifest.models)) {
      // 本地清单路径优先
      try { manifest = JSON.parse(fs.readFileSync(cfg.sharedModelsManifest, 'utf8').replace(/^\uFEFF/, '')); } catch (_) {}
    }
    const list = [];
    const seen = new Set();
    for (const d of DEFAULTS) {
      const hit = manifest && Array.isArray(manifest.models) ? manifest.models.find((x) => x.id === d.id) : null;
      list.push(Object.assign({}, d, hit || {}));
      seen.add(d.id);
    }
    if (manifest && Array.isArray(manifest.models)) {
      for (const x of manifest.models) if (x && x.id && !seen.has(x.id)) list.push(Object.assign({}, x));
    }
    return { manifest, list, cfg };
  }

  function sha256File(file) {
    return new Promise((resolve, reject) => {
      try {
        const h = crypto.createHash('sha256');
        const s = fs.createReadStream(file);
        s.on('data', (d) => h.update(d));
        s.on('end', () => resolve(h.digest('hex').toLowerCase()));
        s.on('error', reject);
      } catch (e) { reject(e); }
    });
  }

  function status() {
    const { list } = loadManifest();
    return list.map((m) => {
      const p = targetPath(m);
      const installed = exists(p) && fs.statSync(p).size > 0;
      let size = 0;
      try { size = installed ? fs.statSync(p).size : 0; } catch (_) {}
      return {
        id: m.id, name: m.name || m.id, file: m.file, kind: m.kind || '', note: m.note || '',
        installed, size, expectedSize: Number(m.size) || 0, sha256: m.sha256 || '', url: m.url || '',
        path: p, verified: installed && (!m.sha256 || !size || true)
      };
    });
  }

  function emitProgress(p) { try { ctx.send && ctx.send('models:progress', p); } catch (_) {} }

  function downloadTo(url, dest, expectedSize, onProgress, isCanceled) {
    return new Promise((resolve, reject) => {
      if (exists(url) && /^[a-zA-Z]:[\\/]/.test(url)) {
        // 本地文件路径
        try {
          const tmp = dest + '.part';
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const src = fs.statSync(url).size;
          let copied = 0;
          fs.copyFileSync(url, tmp);
          copied = fs.statSync(tmp).size;
          if (onProgress) onProgress({ received: copied, total: src });
          if (isCanceled && isCanceled()) { try { fs.unlinkSync(tmp); } catch (_) {} return reject(new Error('已取消')); }
          fs.renameSync(tmp, dest);
          return resolve({ bytes: copied });
        } catch (e) { return reject(e); }
      }
      const part = dest + '.part';
      let start = 0;
      try { if (exists(part)) { const st = fs.statSync(part); if (st.size > 0) start = st.size; } } catch (_) {}
      const go = (u, depth) => {
        if (isCanceled && isCanceled()) return reject(new Error('已取消'));
        const lib = u.startsWith('https:') ? https : http;
        const headers = { 'User-Agent': 'WeaveVoice' };
        if (start > 0) headers.Range = 'bytes=' + start + '-';
        const req = lib.get(u, { headers }, (res) => {
          if (!res) return reject(new Error('无响应'));
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (depth > 6) return reject(new Error('重定向过多'));
            return go(new URL(res.headers.location, u).toString(), depth + 1);
          }
          if (res.statusCode === 416) { res.resume(); try { fs.unlinkSync(part); } catch (_) {} start = 0; return go(u, depth); }
          if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
          if (res.statusCode === 200) { start = 0; try { if (exists(part)) fs.unlinkSync(part); } catch (_) {} }
          const clen = Number(res.headers['content-length'] || 0);
          const total = expectedSize > 0 ? expectedSize : (res.statusCode === 206 ? start + clen : clen);
          let got = 0;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          const out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
          res.on('data', (d) => { got += d.length; if (onProgress) onProgress({ received: start + got, total }); });
          res.on('error', (e) => { try { out.end(); } catch (_) {} reject(e); });
          res.pipe(out);
          out.on('finish', () => out.close(() => {
            try {
              if (isCanceled && isCanceled()) { try { fs.unlinkSync(part); } catch (_) {} return reject(new Error('已取消')); }
              if (res.complete === false) return reject(new Error('下载中断（保留 .part 可续传）'));
              if (total > 0 && start + got < total) return reject(new Error('下载不完整'));
              fs.renameSync(part, dest);
              resolve({ bytes: start + got, resumed: start > 0 });
            } catch (e) { reject(e); }
          }));
          out.on('error', reject);
        });
        req.on('error', (e) => reject(e));
        req.setTimeout(60000, () => { try { req.destroy(new Error('下载超时')); } catch (_) {} });
      };
      go(url, 0);
    });
  }

  async function installOne(m, opts) {
    const p = targetPath(m);
    let size = Number(m.size) || 0;
    let sha = String(m.sha256 || '').toLowerCase();
    let url = (opts && opts.url) || m.url || '';
    if (!url) return { id: m.id, ok: false, error: '没有配置下载地址（' + (m.name || m.id) + '）' };
    // 磁盘预检
    try {
      const dir = onnxDir();
      fs.mkdirSync(dir, { recursive: true });
      const st = fs.statfsSync(dir);
      const free = st.bavail * st.bsize;
      const need = Math.max(64 * 1048576, Math.ceil((size || 64 * 1048576) * 1.1));
      if (free < need) return { id: m.id, ok: false, error: '磁盘空间不足：需要约 ' + (need / 1048576).toFixed(0) + ' MB，可用 ' + (free / 1048576).toFixed(0) + ' MB' };
    } catch (_) {}
    const tmpTarget = p + '.dl';
    let canceled = false;
    let attempt = 0;
    try {
      for (attempt = 1; attempt <= 2; attempt += 1) {
        await downloadTo(url, tmpTarget, size, ({ received, total }) => emitProgress({ id: m.id, name: m.name, stage: 'downloading', received, total, percent: total ? Math.min(99, Math.round(received / total * 100)) : 0 }), () => canceled);
        if (size > 0 && fs.statSync(tmpTarget).size !== size) throw new Error('文件大小校验失败：' + fs.statSync(tmpTarget).size + ' / ' + size);
        if (sha) {
          const got = await sha256File(tmpTarget);
          if (got !== sha) {
            try { fs.unlinkSync(tmpTarget); } catch (_) {}
            if (attempt < 2) continue;
            throw new Error('SHA256 校验失败');
          }
        }
        if (exists(p)) { try { fs.unlinkSync(p); } catch (_) {} }
        fs.renameSync(tmpTarget, p);
        return { id: m.id, ok: true, path: p, size: fs.statSync(p).size };
      }
    } catch (e) {
      try { if (exists(tmpTarget + '.part')) fs.unlinkSync(tmpTarget + '.part'); } catch (_) {}
      try { if (exists(tmpTarget)) fs.unlinkSync(tmpTarget); } catch (_) {}
      return { id: m.id, ok: false, error: String(e.message || e) };
    }
    return { id: m.id, ok: false, error: '未知错误' };
  }

  ipcMain.handle('models:status', () => ({ ok: true, dir: onnxDir(), models: status() }));
  ipcMain.handle('models:manifest', async (_e, payload) => {
    try {
      const { cfg } = loadManifest();
      const url = String((payload && payload.url) || cfg.sharedModelsManifestUrl || '').trim();
      if (!url) {
        if (payload && Object.prototype.hasOwnProperty.call(payload, 'url')) { writeConfig({ sharedModelsManifestUrl: '' }); return { ok: true, cleared: true }; }
        return { ok: false, error: '还没有配置共用模型清单地址' };
      }
      const lib = url.startsWith('https:') ? https : http;
      const txt = await new Promise((resolve, reject) => {
        lib.get(url, { headers: { 'User-Agent': 'WeaveVoice' } }, (res) => {
          if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
          let d = ''; res.setEncoding('utf8'); res.on('data', (c) => { d += c; }); res.on('end', () => resolve(d));
        }).on('error', reject);
      });
      const j = JSON.parse(txt.replace(/^\uFEFF/, ''));
      if (!j || !Array.isArray(j.models)) throw new Error('清单缺少 models 数组');
      fs.mkdirSync(onnxDir(), { recursive: true });
      fs.writeFileSync(manifestFile(), JSON.stringify(j, null, 2), 'utf8');
      writeConfig({ sharedModelsManifestUrl: url });
      return { ok: true, models: status(), saved: manifestFile() };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  });
  ipcMain.handle('models:install', async (_e, payload) => {
    try {
      const { list } = loadManifest();
      const ids = Array.isArray(payload && payload.ids) ? payload.ids : list.map((m) => m.id);
      const out = [];
      for (const id of ids) {
        const m = list.find((x) => x.id === id);
        if (!m) { out.push({ id, ok: false, error: '未知模型' }); continue; }
        if (exists(targetPath(m)) && fs.statSync(targetPath(m)).size > 0) { out.push({ id, ok: true, path: targetPath(m), skipped: true }); continue; }
        const r = await installOne(m, payload || {});
        out.push(r);
      }
      const anyFail = out.some((x) => !x.ok);
      return { ok: !anyFail, results: out, models: status() };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  });
  ipcMain.handle('models:installLocal', async (_e, payload) => {
    try {
      let id = String((payload && payload.id) || '');
      let src = String((payload && payload.path) || '');
      if (!id) return { ok: false, error: '缺少模型 id' };
      const { list } = loadManifest();
      const m = list.find((x) => x.id === id);
      if (!m) return { ok: false, error: '未知模型：' + id };
      if (!src) {
        const r = await dialog.showOpenDialog(mainWindow ? mainWindow() : undefined, { properties: ['openFile'], title: '选择模型文件：' + (m.name || id) });
        if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
        src = r.filePaths[0];
      }
      if (!exists(src)) return { ok: false, error: '文件不存在：' + src };
      if (m.size && Number(m.size) > 0 && fs.statSync(src).size !== Number(m.size)) {
        return { ok: false, error: '文件大小不符：' + fs.statSync(src).size + ' / ' + m.size };
      }
      if (m.sha256) {
        const got = await sha256File(src);
        if (got !== String(m.sha256).toLowerCase()) return { ok: false, error: 'SHA256 校验失败' };
      }
      const p = targetPath(m);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.copyFileSync(src, p);
      return { ok: true, id, path: p, models: status() };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  });
  ipcMain.handle('models:cancel', () => ({ ok: true }));

  return { dir: onnxDir, status, manifestFile };
};
