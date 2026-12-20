'use strict';
// 发布 1.0.9 到 GitHub Release：创建草稿 → 上传资产 → 发布；支持失败重试/跳过已上传
const fs = require('fs');
const path = require('path');
const https = require('https');

const TOKEN = process.env.WV_GH_TOKEN || '';
const OWNER = 'DAKEZZ52';
const REPO = 'weavevoice';
const TAG = 'v1.0.9';
const BASE = 'E:/Koason/01_项目开发';
const PROJ = BASE + '/GPT-SoVITS-desktop';
const PKG = BASE + '/织声1.0.9-全新版';
const LOG = PKG + '/release-upload.log';

function log(m) { const line = '[' + new Date().toISOString().slice(11, 19) + '] ' + m; console.log(line); try { fs.appendFileSync(LOG, line + '\n', 'utf8'); } catch (_) {} }
if (!TOKEN) { console.error('WV_GH_TOKEN missing'); process.exit(1); }

const assets = [
  ['latest.yml', PKG + '/latest.yml'],
  ['WeaveVoice-Setup-1.0.9.exe.blockmap', PKG + '/WeaveVoice-Setup-1.0.9.exe.blockmap'],
  ['models-manifest.json', PROJ + '/docs/release-manifests/models-manifest.json'],
  ['training-manifest.json', PROJ + '/docs/release-manifests/training-manifest.json'],
  ['UVR_MDXNET_KARA_2.onnx', PROJ + '/build/payload/onnx/mdx-net/UVR_MDXNET_KARA_2.onnx'],
  ['contentvec-768.int8.onnx', PROJ + '/build/payload/onnx/contentvec-768.int8.onnx'],
  ['contentvec-768.onnx', PROJ + '/build/payload/onnx/contentvec-768.onnx'],
  ['training-pack-0.1.0.7z.003', PKG + '/训练包（可选）/training-pack-0.1.0.7z.003'],
  ['training-pack-0.1.0.7z.002', PKG + '/训练包（可选）/training-pack-0.1.0.7z.002'],
  ['training-pack-0.1.0.7z.001', PKG + '/训练包（可选）/training-pack-0.1.0.7z.001'],
  ['WeaveVoice-Setup-1.0.9.exe', PKG + '/WeaveVoice-Setup-1.0.9.exe']
];

function api(method, apiPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const data = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const req = https.request({
      host: 'api.github.com', path: apiPath, method,
      headers: Object.assign({ Authorization: 'Bearer ' + TOKEN, 'User-Agent': 'weavevoice-release', Accept: 'application/vnd.github+json' }, data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {})
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } }
        else reject(new Error('API ' + method + ' ' + apiPath + ' -> ' + res.statusCode + ' ' + b.slice(0, 300)));
      });
    });
    req.on('error', reject); req.setTimeout(60000, () => req.destroy(new Error('api timeout')));
    if (data) req.write(data); req.end();
  });
}

function uploadOne(releaseId, name, file, tries) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(file)) return reject(new Error('missing file ' + file));
    const st = fs.statSync(file);
    const u = new URL('https://uploads.github.com/repos/' + OWNER + '/' + REPO + '/releases/' + releaseId + '/assets');
    u.searchParams.set('name', name);
    const req = https.request({
      host: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'User-Agent': 'weavevoice-release', Accept: 'application/vnd.github+json', 'Content-Type': 'application/octet-stream', 'Content-Length': st.size }
    }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => {
        if (res.statusCode === 201) { let j = {}; try { j = JSON.parse(b); } catch (_) {} resolve(j); }
        else reject(new Error('upload ' + name + ' HTTP ' + res.statusCode + ' ' + b.slice(0, 300)));
      });
    });
    req.on('error', reject);
    req.setTimeout(0);
    const rs = fs.createReadStream(file);
    let sent = 0, lastLog = 0;
    rs.on('data', (d) => {
      sent += d.length;
      const now = Date.now();
      if (now - lastLog > 15000) { lastLog = now; log('  ' + name + ' ' + (sent / 1048576).toFixed(0) + '/' + (st.size / 1048576).toFixed(0) + ' MB'); }
    });
    rs.on('error', (e) => { try { req.destroy(); } catch (_) {} reject(e); });
    rs.pipe(req);
  });
}

async function main() {
  log('release start tag=' + TAG + ' token_user=ok');
  if (process.argv[2] === '--publish') {
    const r0 = await api('GET', '/repos/' + OWNER + '/' + REPO + '/releases/tags/' + TAG);
    const r1 = await api('PATCH', '/repos/' + OWNER + '/' + REPO + '/releases/' + r0.id, { draft: false, prerelease: false });
    log('published release id=' + r1.id + ' draft=' + r1.draft + ' assets=' + (r1.assets || []).length);
    return;
  }
  let rel;
  try { rel = await api('GET', '/repos/' + OWNER + '/' + REPO + '/releases/tags/' + TAG); if (rel.draft !== true) { log('existing release is not draft, skip draft change'); } }
  catch (e) {
    const notes = '织声 WeaveVoice 1.0.9 全新整合版\n\n- 安装包内置基础环境与共用模型（MDX 分离 + ContentVec-768 / int8）及示例 ONNX 音色 qianyu_onnx，装好打开即用\n- 新版精简唱歌管线（ONNX 推理），默认 harvest F0；混音链去除 adeclick 与动态 loudnorm\n- 训练包 0.1.0 分 3 卷按需下载\n- 修复旧热更服务器 1.0.8 被误判为新版本的问题\n';
    rel = await api('POST', '/repos/' + OWNER + '/' + REPO + '/releases', { tag_name: TAG, target_commitish: 'main', name: '织声 WeaveVoice 1.0.9', body: notes, draft: true, prerelease: false });
    log('created draft release id=' + rel.id);
  }
  const rid = rel.id;
  const onlyArg = process.argv[2] || '';
  const existing = await api('GET', '/repos/' + OWNER + '/' + REPO + '/releases/' + rid + '/assets?per_page=100');
  const byName = new Map((Array.isArray(existing) ? existing : []).map((a) => [a.name, a]));
  const list = onlyArg ? assets.filter((a) => a[0] === onlyArg || a[0].endsWith(onlyArg)) : assets;
  if (!list.length) throw new Error('no matching asset ' + onlyArg);
  for (const [name, file] of list) {
    if (!fs.existsSync(file)) { log('MISSING ' + file); throw new Error('missing asset ' + name); }
    const size = fs.statSync(file).size;
    const old = byName.get(name);
    if (old) {
      const db = await api('GET', '/repos/' + OWNER + '/' + REPO + '/releases/assets/' + old.id);
      if (db.size === size) { log('skip existing ' + name + ' size=' + size); continue; }
      await api('DELETE', '/repos/' + OWNER + '/' + REPO + '/releases/assets/' + old.id);
      log('deleted stale asset ' + name);
    }
    let ok = false;
    for (let t = 1; t <= 3 && !ok; t += 1) {
      try {
        const t0 = Date.now();
        const r = await uploadOne(rid, name, file, t);
        ok = true;
        log('uploaded ' + name + ' -> state=' + (r.state || '?') + ' ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');
      } catch (e) {
        log('upload attempt ' + t + ' failed for ' + name + ': ' + e.message);
        if (t < 3) await new Promise((r) => setTimeout(r, 10000));
      }
    }
    if (!ok) throw new Error('upload failed ' + name);
  }
  if (onlyArg) { log('single asset done: ' + onlyArg + ' (release not published)'); return; }
  await api('PATCH', '/repos/' + OWNER + '/' + REPO + '/releases/' + rid, { draft: false, prerelease: false });
  const fin = await api('GET', '/repos/' + OWNER + '/' + REPO + '/releases/' + rid);
  log('release published draft=' + fin.draft + ' assets=' + fin.assets.length + ' id=' + rid);
}
main().catch((e) => { log('FAILED: ' + (e && e.message || e)); process.exit(1); });
