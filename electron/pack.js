'use strict';

// 训练包管理器：按需下载 / 断点续传 / 校验 / staging 解压 / 原子替换 / 卸载
// 训练包目录：<payload>/training（未安装时为空或不存在）
// 清单：training-manifest.json { version, archive, size, sha256, files[], url }
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

module.exports = function setupPack(ctx) {
  const { ipcMain, app, spawn, send, log, payloadRoot, dialog, mainWindow, readConfig, writeConfig } = ctx;

  const packDir = () => path.join(payloadRoot(), 'training');
  const markerPath = () => path.join(packDir(), '.pack.json');
  const cacheDir = () => path.join(app.getPath('userData'), 'updates');
  const safeCfg = () => { try { return readConfig() || {}; } catch (_) { return {}; } };
  const nowIso = () => new Date().toISOString();
  const exists = (p) => { try { return fs.existsSync(p); } catch (_) { return false; } };
  const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} };
  const readJson = (p, dflt) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return dflt; } };
  const writeJson = (p, o) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(o, null, 2), 'utf8'); };
  const sha256File = (file) => new Promise((resolve, reject) => {
    try {
      const h = crypto.createHash('sha256');
      const s = fs.createReadStream(file);
      s.on('data', (d) => h.update(d));
      s.on('end', () => resolve(h.digest('hex').toLowerCase()));
      s.on('error', reject);
    } catch (e) { reject(e); }
  });
  const dirSize = (d) => {
    let n = 0;
    const walk = (p) => {
      let ents = [];
      try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        const f = path.join(p, e.name);
        if (e.isDirectory()) walk(f);
        else { try { n += fs.statSync(f).size; } catch (_) {} }
      }
    };
    walk(d);
    return n;
  };
  const sevenZip = () => {
    if (app.isPackaged) return path.join(process.resourcesPath, '7za.exe');
    return path.join(__dirname, '..', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
  };
  const checkDisk = (dir, need) => {
    try {
      const st = fs.statfsSync(dir);
      const free = st.bavail * st.bsize;
      return { ok: free >= need, free, need };
    } catch (_) { return { ok: true, free: 0, need }; }
  };

  let active = null; // { kind:'download'|'extract', req, proc, canceled, task }
  let state = {
    status: 'not_installed', percent: 0, received: 0, total: 0, speedBps: 0, etaSec: null,
    error: '', errorDetail: '', version: '', size: 0, diskBytes: 0, installedAt: '', latest: null, manifestUrl: ''
  };

  function snapshot() {
    const dir = packDir();
    const installed = exists(markerPath());
    return Object.assign({}, state, {
      ok: true,
      installed,
      packDir: dir,
      installedVersion: installed ? (readJson(markerPath(), {}) || {}).version || '' : '',
      diskBytes: exists(dir) ? dirSize(dir) : 0,
      manifestUrl: state.manifestUrl || manifestUrl()
    });
  }
  function emit() { try { send('pack:status', snapshot()); } catch (_) {} }

  function manifestUrl() {
    const cfg = safeCfg();
    return String(cfg.packManifestUrl || process.env.WEAVE_PACK_MANIFEST || '').trim();
  }

  function validateManifest(m) {
    if (!m || typeof m !== 'object') return '清单格式无效';
    const hasVol = Array.isArray(m.volumes) && m.volumes.length > 0;
    if (!m.version || (!m.archive && !hasVol)) return '清单缺少 version / archive / volumes';
    if (m.sha256 && !/^[a-f0-9]{64}$/i.test(String(m.sha256))) return '清单 sha256 格式无效';
    if (hasVol) {
      for (const v of m.volumes) {
        if (!v || !v.filename || String(v.filename).includes('..') || path.isAbsolute(String(v.filename))) return '分卷清单 filename 无效';
        if (v.sha256 && !/^[a-f0-9]{64}$/i.test(String(v.sha256))) return '分卷 sha256 格式无效';
      }
    }
    if (Array.isArray(m.files) && m.files.some((f) => String(f).includes('..') || path.isAbsolute(String(f)))) return '清单 files 含非法路径';
    return '';
  }

  // 读取已安装状态 / 校验文件完整性
  function inspectInstalled() {
    const dir = packDir();
    if (!exists(markerPath())) {
      // 目录里有东西但没 marker → 损坏
      if (exists(dir) && fs.readdirSync(dir).length > 0) return { status: 'corrupt', error: '训练包目录缺少 .pack.json 标记', errorDetail: '可卸载后重新安装' };
      return { status: 'not_installed', error: '', errorDetail: '' };
    }
    const mk = readJson(markerPath(), null);
    if (!mk || !mk.version) return { status: 'corrupt', error: '训练包标记损坏', errorDetail: '可卸载后重新安装' };
    const missing = (mk.files || []).filter((f) => !exists(path.join(dir, String(f).replace(/\//g, path.sep))));
    if (missing.length) return { status: 'corrupt', error: '训练包文件缺失：' + missing.slice(0, 3).join('、') + (missing.length > 3 ? ' 等 ' + missing.length + ' 个' : ''), errorDetail: '可重新安装或卸载后重装' };
    return { status: 'installed', version: mk.version, installedAt: mk.installedAt || '', size: mk.size || 0, files: mk.files || [] };
  }

  function refreshState() {
    if (active) return snapshot();
    const ins = inspectInstalled();
    if (ins.status === 'installed') {
      state.status = 'installed';
      state.version = ins.version;
      state.installedAt = ins.installedAt;
      state.error = '';
      state.errorDetail = '';
      state.percent = 100;
      // 有远端清单且版本不同 → 可更新
      if (state.latest && state.latest.version && state.latest.version !== ins.version) state.status = 'update_available';
    } else if (ins.status === 'corrupt') {
      state.status = 'corrupt';
      state.error = ins.error;
      state.errorDetail = ins.errorDetail;
    } else if (!active) {
      state.status = 'not_installed';
      state.version = '';
      state.error = '';
      state.errorDetail = '';
    }
    return snapshot();
  }
  function setState(patch) { Object.assign(state, patch); emit(); }

  // 拉取清单（URL / 本地文件路径）
  function fetchJson(url, timeoutMs) {
    return new Promise((resolve, reject) => {
      const u = String(url || '');
      if (/^file:/i.test(u) || path.isAbsolute(u) || /^[a-zA-Z]:[\\/]/.test(u)) {
        try {
          const p = /^file:/i.test(u) ? new URL(u) : url;
          return resolve(readJson(p, null));
        } catch (e) { return reject(new Error('读取本地清单失败：' + (e.message || e))); }
      }
      const lib = u.startsWith('https:') ? https : http;
      const req = lib.get(u, { headers: { 'User-Agent': 'WeaveVoice' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          fetchJson(new URL(res.headers.location, u).toString(), timeoutMs).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('获取清单失败：HTTP ' + res.statusCode)); }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => { try { resolve(JSON.parse(data.replace(/^\uFEFF/, ''))); } catch (e) { reject(new Error('清单不是有效 JSON')); } });
      });
      req.on('error', (e) => reject(new Error('获取清单失败：' + (e.message || e))));
      req.setTimeout(timeoutMs || 15000, () => req.destroy(new Error('获取清单超时')));
    });
  }

  async function loadLatestManifest() {
    const url = manifestUrl();
    state.manifestUrl = url;
    if (!url) { state.latest = null; return null; }
    try {
      const m = await fetchJson(url, 12000);
      const err = validateManifest(m);
      if (err) throw new Error(err);
      state.latest = m;
      // 相对 url 基于清单地址解析
      if (m.url && !/^https?:|^file:|^[a-zA-Z]:[\\/]/.test(m.url) && /^https?:\/\//.test(url)) {
        try { m.url = new URL(m.url, url).toString(); } catch (_) {}
      }
      return m;
    } catch (e) {
      log('[pack] 获取训练包清单失败: ' + (e.message || e));
      throw e;
    }
  }

  function manifestResolvedUrl(m, overrideUrl) {
    if (overrideUrl) return overrideUrl;
    if (m && m.url) {
      if (/^https?:|^file:|^[a-zA-Z]:[\\/]/.test(m.url)) return m.url;
    }
    const base = manifestUrl();
    if (m && m.archive && base) {
      if (/^https?:\/\//.test(base)) { try { return new URL(m.archive, base).toString(); } catch (_) {} }
      if (path.isAbsolute(base) || /^[a-zA-Z]:[\\/]/.test(base)) return path.join(path.dirname(base), m.archive);
    }
    return '';
  }

  function resolveAgainstBase(rel, base) {
    if (!rel) return '';
    if (/^https?:\/\//.test(rel) || /^file:|^[a-zA-Z]:[\\/]/.test(rel)) return rel;
    if (!base) return '';
    if (/^https?:\/\//.test(base)) { try { return new URL(rel, base).toString(); } catch (_) { return ''; } }
    if (path.isAbsolute(base) || /^[a-zA-Z]:[\\/]/.test(base)) return path.join(path.dirname(base), rel);
    return '';
  }

  function volumeResolvedUrl(m, v, override) {
    if (override) return override;
    if (v && v.url) {
      const u = v.url;
      if (/^https?:|^file:|^[a-zA-Z]:[\\/]/.test(u)) return u;
      const bu = resolveAgainstBase(u, manifestUrl());
      if (bu) return bu;
    }
    return resolveAgainstBase(v && (v.filename || v.name), manifestUrl());
  }

  // 断点续传下载（支持取消）；先写 <dest>.part
  function download(url, dest, total, onProgress) {
    return new Promise((resolve, reject) => {
      const part = dest + '.part';
      let start = 0;
      try { if (exists(part)) { const st = fs.statSync(part); if (st.size > 0) start = st.size; } } catch (_) {}
      if (total > 0 && start >= total) {
        // 已完整
        try { fs.renameSync(part, dest); } catch (_) {}
        return resolve({ resumed: true });
      }
      const go = (u, depth) => {
        if (active && active.canceled) return reject(new Error('已取消'));
        const lib = u.startsWith('https:') ? https : http;
        const headers = { 'User-Agent': 'WeaveVoice' };
        if (start > 0) headers.Range = 'bytes=' + start + '-';
        const req = lib.get(u, { headers }, (res) => {
          if (active) active.req = req;
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            res.resume();
            if (depth > 6) return reject(new Error('重定向过多'));
            return go(new URL(res.headers.location, u).toString(), depth + 1);
          }
          if (res.statusCode === 416) {
            res.resume();
            try { fs.unlinkSync(part); } catch (_) {}
            start = 0;
            return go(u, depth);
          }
          if (res.statusCode !== 200 && res.statusCode !== 206) {
            res.resume();
            return reject(new Error('下载失败：HTTP ' + res.statusCode));
          }
          if (res.statusCode === 200) {
            start = 0;
            try { if (exists(part)) fs.unlinkSync(part); } catch (_) {}
          }
          const clen = Number(res.headers['content-length'] || 0);
          const fullTotal = total > 0 ? total : (res.statusCode === 206 ? start + clen : clen);
          let got = 0;
          const out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
          res.on('data', (d) => {
            got += d.length;
            if (onProgress) onProgress({ received: start + got, total: fullTotal });
          });
          res.on('error', (e) => { try { out.end(); } catch (_) {} reject(e); });
          res.pipe(out);
          out.on('finish', () => out.close(() => {
            try {
              if (active && active.canceled) { try { fs.unlinkSync(part); } catch (_) {} return reject(new Error('已取消')); }
              if (res.complete === false) return reject(new Error('下载中断（已保留 .part，可续传重试）'));
              const full = start + got;
              if (fullTotal > 0 && full < fullTotal) return reject(new Error('下载不完整：' + full + '/' + fullTotal + '（保留 .part 可续传重试）'));
              fs.renameSync(part, dest);
              resolve({ resumed: start > 0, bytes: full });
            } catch (e) { reject(e); }
          }));
          out.on('error', reject);
        });
        req.on('error', (e) => reject(new Error('下载出错：' + (e.message || e))));
        req.setTimeout(60000, () => { try { req.destroy(new Error('下载超时')); } catch (_) {} });
      };
      go(url, 0);
    });
  }

  function extractZip(zip, destDir) {
    return new Promise((resolve) => {
      fs.mkdirSync(destDir, { recursive: true });
      let cmd = sevenZip();
      let args = ['x', '-y', '-o' + destDir, zip];
      if (!exists(cmd)) {
        // 兜底用 Windows 自带 tar（bsdtar 支持 zip）
        cmd = 'tar.exe';
        args = ['-xf', zip, '-C', destDir];
      }
      let p;
      try { p = spawn(cmd, args, { windowsHide: true }); } catch (e) { return resolve({ code: -1, err: String(e && e.message || e) }); }
      if (active) active.proc = p;
      let err = '';
      p.stdout.on('data', () => {});
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => resolve({ code: -1, err: String(e && e.message || e) }));
      p.on('close', (code) => resolve({ code, err }));
    });
  }

  function findManifestIn(dir) {
    const cands = ['training-manifest.json', 'manifest.json', 'pack.json'];
    for (const c of cands) {
      const f = path.join(dir, c);
      if (exists(f)) { const m = readJson(f, null); if (m) return m; }
    }
    return null;
  }

  // 安装：把 staging 校验后原子替换到 <payload>/training；失败回滚
  async function installFromArchive(zip, manifest) {
    setState({ status: 'installing', percent: 0, error: '', errorDetail: '' });
    const base = path.join(payloadRoot());
    const stamp = Date.now().toString(36);
    const staging = path.join(base, 'training.staging-' + stamp);
    const old = path.join(base, 'training.old-' + stamp);
    try {
      rmrf(staging);
      const rx = await extractZip(zip, staging);
      if (active && active.canceled) throw new Error('已取消');
      if (rx.code !== 0) throw new Error('解压失败：' + String(rx.err || '').slice(-200));
      // 若压缩包带一层顶级目录（如 training/…），自动下钻
      let rootDir = staging;
      const top = fs.readdirSync(staging).filter((n) => n !== '__MACOSX');
      if (top.length === 1 && fs.statSync(path.join(staging, top[0])).isDirectory()) rootDir = path.join(staging, top[0]);
      const m = manifest || findManifestIn(rootDir);
      if (!m) throw new Error('压缩包里没有清单文件（training-manifest.json / pack.json）');
      const verr = validateManifest(m);
      if (verr) throw new Error('清单校验失败：' + verr);
      // 校验清单文件列表
      const files = Array.isArray(m.files) ? m.files : [];
      if (files.length) {
        const missing = files.filter((f) => !exists(path.join(rootDir, String(f).replace(/\//g, path.sep))));
        if (missing.length) throw new Error('解压校验失败：缺少 ' + missing.slice(0, 3).join('、') + (missing.length > 3 ? ' 等 ' + missing.length + ' 个文件' : ''));
        setState({ percent: 60 });
      } else {
        setState({ percent: 60 });
      }
      // 原子替换
      const target = packDir();
      if (exists(target)) {
        try { fs.renameSync(target, old); } catch (e) {
          // 目标被占用：尝试直接删除
          rmrf(target);
        }
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(rootDir, target);
      // 保证训练输出目录存在（打包时空目录可能没进归档）
      try { for (const rel of ['assets/weights', 'assets/indices', 'logs']) fs.mkdirSync(path.join(target, rel), { recursive: true }); } catch (_) {}
      writeJson(markerPath(), {
        version: m.version, installedAt: nowIso(), size: m.size || 0, sha256: m.sha256 || '',
        files, url: m.url || '', volumes: Array.isArray(m.volumes) ? m.volumes : undefined
      });
      rmrf(staging);
      rmrf(old);
      log('[pack] 训练包已安装 v' + m.version);
      setState({ status: 'installed', version: m.version, installedAt: nowIso(), size: m.size || 0, diskBytes: dirSize(target), percent: 100, error: '', errorDetail: '' });
      refreshState();
      return snapshot();
    } catch (err) {
      rmrf(staging);
      if (exists(old) && !exists(target)) { try { fs.renameSync(old, target); } catch (_) {} }
      const msg = String((err && err.message) || err);
      log('[pack] 训练包安装失败: ' + msg);
      setState({ status: 'failed', error: '训练包安装失败：' + msg, errorDetail: msg });
      throw err;
    }
  }

  async function installVolumes(opts, manifest) {
    opts = opts || {};
    const vols = manifest.volumes;
    const total = Number(manifest.size) || vols.reduce((s, v) => s + (Number(v.size) || 0), 0);
    const override = opts.url || opts.archiveUrl || '';
    const urls = vols.map((v) => volumeResolvedUrl(manifest, v, override && vols.length === 1 ? override : ''));
    if (urls.some((u) => !u)) throw new Error('分卷清单里缺少下载地址');
    const cdir = path.join(cacheDir(), 'training-pack-' + String(manifest.version).replace(/[^\w.\-]/g, '_') + '-parts');
    fs.mkdirSync(cdir, { recursive: true });
    const need = Math.max(200 * 1048576, Math.round(total * 2.5));
    const disk = checkDisk(cacheDir(), need);
    if (!disk.ok) throw new Error('磁盘空间不足：需要约 ' + (need / 1073741824).toFixed(1) + ' GB，可用 ' + (disk.free / 1073741824).toFixed(1) + ' GB');
    const files = vols.map((v) => path.join(cdir, path.basename(String(v.filename || v.name))));
    setState({ status: 'downloading', percent: 0, received: 0, total, speedBps: 0, etaSec: null, error: '', errorDetail: '', version: manifest.version, size: total });
    active = { kind: 'download', canceled: false, req: null, proc: null };
    const t0 = Date.now();
    let lastEmit = 0;
    try {
      let done = 0;
      for (let i = 0; i < vols.length; i += 1) {
        const v = vols[i];
        const dest = files[i];
        const vsize = Number(v.size) || 0;
        let reused = false;
        try {
          if (exists(dest) && (!vsize || fs.statSync(dest).size === vsize)) {
            if (!v.sha256 || (await sha256File(dest)).toLowerCase() === String(v.sha256).toLowerCase()) reused = true;
          }
        } catch (_) {}
        if (!reused) {
          let ok = false;
          let lastErr = null;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              await download(urls[i], dest, vsize, ({ received }) => {
                const now = Date.now();
                if (now - lastEmit < 300) return;
                lastEmit = now;
                const cur = done + received;
                const all = total || cur;
                const el = (now - t0) / 1000;
                const speed = el > 0 ? cur / el : 0;
                setState({ status: 'downloading', received: cur, total: all, percent: all ? Math.min(99.9, (cur / all) * 100) : 0, speedBps: Math.round(speed), etaSec: speed > 0 ? Math.max(1, Math.round((all - cur) / speed)) : null });
              });
              const st = fs.statSync(dest);
              if (vsize > 0 && st.size !== vsize) throw new Error('分卷 ' + (i + 1) + ' 大小校验失败：' + st.size + ' / ' + vsize);
              if (v.sha256) {
                const h = await sha256File(dest);
                if (h.toLowerCase() !== String(v.sha256).toLowerCase()) {
                  try { fs.unlinkSync(dest); } catch (_) {}
                  throw new Error('分卷 ' + (i + 1) + ' SHA256 校验失败');
                }
              }
              ok = true;
              break;
            } catch (e) {
              if (active && active.canceled) throw e;
              lastErr = e;
              if (attempt < 2) setState({ error: '', errorDetail: '' });
            }
          }
          if (!ok) throw lastErr || new Error('分卷下载失败');
        }
        done += (vsize || (exists(dest) ? fs.statSync(dest).size : 0));
        setState({ received: done, total: total || done, percent: total ? Math.min(99.9, (done / total) * 100) : 0 });
      }
      if (active && active.canceled) throw new Error('已取消');
      active.kind = 'extract';
      await installFromArchive(files[0], manifest);
      for (const fp of files) { try { fs.unlinkSync(fp); } catch (_) {} }
      active = null;
      return snapshot();
    } catch (err) {
      const canceled = active && active.canceled;
      active = null;
      const msg = String((err && err.message) || err);
      if (canceled) setState({ status: refreshState().status, percent: 0, received: 0, error: '已取消下载（已保留 .part，可续传）', errorDetail: '' });
      else setState({ status: 'failed', error: '训练包下载失败：' + msg, errorDetail: msg });
      throw err;
    }
  }

  async function install(opts) {
    if (active) throw new Error('正在下载或安装训练包，请稍候');
    opts = opts || {};
    let manifest = opts.manifest || null;
    let murl = opts.manifestUrl || manifestUrl();
    if (!manifest) {
      if (!murl) throw new Error('还没有配置训练包地址：请在设置里填写清单 URL，或用「从本地压缩包安装」');
      manifest = await fetchJson(murl, 15000);
      const err = validateManifest(manifest);
      if (err) throw new Error('清单无效：' + err);
      state.manifestUrl = murl;
      state.latest = manifest;
    }
    const verr = validateManifest(manifest);
    if (verr) throw new Error('清单无效：' + verr);
    if (Array.isArray(manifest.volumes) && manifest.volumes.length > 0) return installVolumes(opts, manifest);
    const url = opts.url || manifestResolvedUrl(manifest, opts.archiveUrl);
    if (!url) throw new Error('清单里缺少下载地址（url / archive）');
    const total = Number(manifest.size) || 0;
    const cdir = cacheDir();
    fs.mkdirSync(cdir, { recursive: true });
    // 磁盘预检：安装包 + 解压空间（约 2.5 倍）
    const need = Math.max(200 * 1048576, Math.round(total * 2.5));
    const disk = checkDisk(cdir, need);
    if (!disk.ok) throw new Error('磁盘空间不足：需要约 ' + (need / 1073741824).toFixed(1) + ' GB，可用 ' + (disk.free / 1073741824).toFixed(1) + ' GB');
    const zip = path.join(cdir, 'training-pack-' + String(manifest.version).replace(/[^\w.\-]/g, '_') + '.zip');
    setState({ status: 'downloading', percent: 0, received: 0, total, speedBps: 0, etaSec: null, error: '', errorDetail: '', version: manifest.version, size: total });
    active = { kind: 'download', canceled: false, req: null, proc: null };
    const t0 = Date.now();
    let lastEmit = 0;
    try {
      let attempt = 0;
      let hash = '';
      // 校验失败自动重下一次
      for (attempt = 1; attempt <= 2; attempt += 1) {
        await download(url, zip, total, ({ received, total: tt }) => {
          const now = Date.now();
          if (now - lastEmit < 300) return;
          lastEmit = now;
          const el = (now - t0) / 1000;
          const speed = el > 0 ? received / el : 0;
          setState({
            status: 'downloading', received, total: tt || total || received,
            percent: (tt || total || received) ? Math.min(99.9, (received / (tt || total || received)) * 100) : 0,
            speedBps: Math.round(speed),
            etaSec: speed > 0 && (tt || total) ? Math.max(1, Math.round(((tt || total) - received) / speed)) : null
          });
        });
        const st = fs.statSync(zip);
        if (total > 0 && st.size !== total) throw new Error('文件大小校验失败：' + st.size + ' / ' + total);
        hash = await sha256File(zip);
        if (manifest.sha256 && hash.toLowerCase() !== String(manifest.sha256).toLowerCase()) {
          try { fs.unlinkSync(zip); } catch (_) {}
          if (attempt < 2) {
            setState({ status: 'downloading', percent: 0, received: 0, error: '', errorDetail: '' });
            continue;
          }
          throw new Error('SHA256 校验失败，已自动重下仍未通过');
        }
        break;
      }
      if (active && active.canceled) throw new Error('已取消');
      active.kind = 'extract';
      await installFromArchive(zip, manifest);
      try { fs.unlinkSync(zip); } catch (_) {}
      active = null;
      return snapshot();
    } catch (err) {
      const canceled = active && active.canceled;
      active = null;
      const msg = String((err && err.message) || err);
      if (canceled) {
        setState({ status: refreshState().status, percent: 0, received: 0, error: '已取消下载（已保留 .part，可续传）', errorDetail: '' });
      } else {
        setState({ status: 'failed', error: '训练包下载失败：' + msg, errorDetail: msg });
      }
      throw err;
    }
  }

  async function installLocal(opts) {
    if (active) throw new Error('正在下载或安装训练包，请稍候');
    opts = opts || {};
    let zip = String(opts.path || '');
    if (!zip) {
      const r = await dialog.showOpenDialog(mainWindow, {
        title: '选择训练包压缩包（zip）', properties: ['openFile'], filters: [{ name: '训练包', extensions: ['zip'] }]
      });
      if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
      zip = r.filePaths[0];
    }
    if (!exists(zip)) throw new Error('找不到压缩包：' + zip);
    const manifest = opts.manifest || null;
    active = { kind: 'extract', canceled: false, req: null, proc: null };
    try {
      setState({ status: 'installing', percent: 5, error: '', errorDetail: '' });
      await installFromArchive(zip, manifest);
      active = null;
      return snapshot();
    } catch (err) {
      active = null;
      throw err;
    }
  }

  function uninstall() {
    if (active) {
      active.canceled = true;
      try { if (active.req) active.req.destroy(); } catch (_) {}
      try { if (active.proc) active.proc.kill(); } catch (_) {}
      active = null;
    }
    const dir = packDir();
    rmrf(dir);
    log('[pack] 训练包已卸载（保留用户音色与作品）');
    setState({ status: 'not_installed', percent: 0, received: 0, total: 0, version: '', error: '', errorDetail: '', installedAt: '', diskBytes: 0 });
    refreshState();
    return snapshot();
  }

  function cancel() {
    if (!active) return { ok: true, canceled: false };
    active.canceled = true;
    try { if (active.req) active.req.destroy(); } catch (_) {}
    try { if (active.proc) active.proc.kill(); } catch (_) {}
    return { ok: true, canceled: true };
  }

  // 启动时刷新状态
  try { refreshState(); } catch (_) {}

  ipcMain.handle('pack:status', async (_e, payload) => {
    try {
      if (!active) refreshState();
      if (payload && payload.refresh) {
        try { await loadLatestManifest(); } catch (e) { if (payload && payload.strict) return { ok: false, error: String(e.message || e), ...refreshState() }; }
        if (!active) refreshState();
      }
      return snapshot();
    } catch (e) { return { ok: false, error: String(e.message || e), ...snapshot() }; }
  });
  ipcMain.handle('pack:check', async () => {
    try {
      const m = await loadLatestManifest();
      refreshState();
      return { ok: true, manifest: m, status: snapshot() };
    } catch (e) { return { ok: false, error: String(e.message || e), status: snapshot() }; }
  });
  ipcMain.handle('pack:install', async (_e, payload) => {
    try { return await install(payload || {}); }
    catch (e) { return { ...snapshot(), ok: false, error: String(e.message || e) }; }
  });
  ipcMain.handle('pack:installLocal', async (_e, payload) => {
    try { const r = await installLocal(payload || {}); return r && r.ok === false ? r : { ok: true, ...r }; }
    catch (e) { return { ...snapshot(), ok: false, error: String(e.message || e) }; }
  });
  ipcMain.handle('pack:cancel', () => cancel());
  ipcMain.handle('pack:uninstall', () => { try { return { ok: true, ...uninstall() }; } catch (e) { return { ok: false, error: String(e.message || e) }; } });
  ipcMain.handle('pack:setSource', (_e, payload) => {
    try {
      const url = String((payload && payload.manifestUrl) || '').trim();
      writeConfig({ packManifestUrl: url });
      state.manifestUrl = url;
      state.latest = null;
      refreshState();
      return { ok: true, status: snapshot(), manifestUrl: url };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  });

  return { root: packDir, isInstalled: () => inspectInstalled().status === 'installed', status: snapshot, cancel };
};
