'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');

const BASE = 'https://www.modelscope.cn/models/XXXXRT/GPT-SoVITS-Pretrained/resolve/master';

// marker: 该文件存在即认为这一项已就绪
const ITEMS = [
  {
    name: 'pretrained_models.zip',
    url: BASE + '/pretrained_models.zip',
    size: 4563188367,
    extractTo: 'GPT_SoVITS',
    marker: 'GPT_SoVITS/pretrained_models/chinese-hubert-base/pytorch_model.bin',
    label: '预训练模型（4.25 GB）'
  },
  {
    name: 'G2PWModel.zip',
    url: BASE + '/G2PWModel.zip',
    size: 588856634,
    extractTo: 'GPT_SoVITS/text',
    marker: 'GPT_SoVITS/text/G2PWModel/g2pW.onnx',
    label: '中文 G2PW（561 MB）'
  },
  {
    name: 'uvr5_weights.zip',
    url: BASE + '/uvr5_weights.zip',
    size: 522922580,
    extractTo: 'tools/uvr5',
    marker: 'tools/uvr5/uvr5_weights/HP2_all_vocals.pth',
    label: 'UVR5 人声分离（499 MB）'
  },
  {
    name: 'nltk_data.zip',
    url: BASE + '/nltk_data.zip',
    size: 9924448,
    extractTo: 'runtime',
    marker: 'runtime/nltk_data',
    label: 'NLTK 数据（10 MB）'
  },
  {
    name: 'open_jtalk_dic_utf_8-1.11.tar.gz',
    url: BASE + '/open_jtalk_dic_utf_8-1.11.tar.gz',
    size: 23646843,
    extractTo: 'runtime/Lib/site-packages/pyopenjtalk',
    marker: 'runtime/Lib/site-packages/pyopenjtalk/open_jtalk_dic_utf_8-1.11',
    label: '日文词典（23 MB）'
  }
];

function exists(root, rel) {
  return fs.existsSync(path.join(root, rel));
}

function missingItems(root) {
  return ITEMS.filter((it) => !exists(root, it.marker));
}

function hasAllModels(root) {
  return missingItems(root).length === 0;
}

// 断点续传下载：先写 <dest>.part，中断后下次用 Range 续传；完成后重命名为 dest
function followDownload(url, dest, onBytes) {
  return new Promise((resolve, reject) => {
    const part = dest + '.part';
    let start = 0;
    try { if (fs.existsSync(part)) { const st = fs.statSync(part); if (st.size > 0) start = st.size; } } catch (_) {}
    let redirects = 0;
    const go = (u) => {
      const client = u.startsWith('https:') ? https : http;
      const headers = { 'User-Agent': 'GPT-SoVITS-Desktop' };
      if (start > 0) headers.Range = 'bytes=' + start + '-';
      const req = client.get(u, { headers }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          redirects += 1;
          res.resume();
          if (redirects > 6) return reject(new Error('重定向过多'));
          return go(new URL(res.headers.location, u).toString());
        }
        if (res.statusCode === 416) {
          res.resume();
          try { fs.unlinkSync(part); } catch (_) {}
          start = 0;
          return go(u);
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          return reject(new Error('HTTP ' + res.statusCode + ' ' + u));
        }
        if (res.statusCode === 200) {
          start = 0;
          try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch (_) {}
        }
        const out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
        res.on('data', (chunk) => { if (onBytes) onBytes(chunk.length); });
        res.on('error', reject);
        res.pipe(out);
        out.on('finish', () => out.close(() => {
          try {
            if (res.complete === false) return reject(new Error('连接中断（保留 .part 可续传）'));
            fs.renameSync(part, dest);
            resolve(true);
          } catch (e) { reject(e); }
        }));
        out.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(60000, () => req.destroy(new Error('下载超时')));
    };

    go(url);
  });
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

// 解析 SHA256SUMS（支持 "hash  filename" 与 "SHA256 (filename) = hash" 两种格式）
function parseSums(text) {
  const map = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (m) { map[m[2].trim()] = m[1].toLowerCase(); continue; }
    m = /^SHA256\s*\((.+)\)\s*=\s*([a-fA-F0-9]{64})/i.exec(line);
    if (m) map[m[1].trim()] = m[2].toLowerCase();
  }
  return map;
}

function fetchText(url, timeoutMs) {
  return new Promise((resolve) => {
    const go = (u, depth) => {
      let req;
      try {
        const client = u.startsWith('https:') ? https : http;
        req = client.get(u, { headers: { 'User-Agent': 'GPT-SoVITS-Desktop' } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && depth < 6) {
            res.resume();
            return go(new URL(res.headers.location, u).toString(), depth + 1);
          }
          if (res.statusCode !== 200) { res.resume(); return resolve({ ok: false }); }
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve({ ok: true, text: data }));
        });
        req.setTimeout(timeoutMs || 8000, () => req.destroy());
        req.on('error', () => resolve({ ok: false }));
      } catch (_) { resolve({ ok: false }); }
    };
    go(url, 0);
  });
}

function checkDisk(dir, needBytes) {
  try {
    const st = fs.statfsSync(dir);
    const free = st.bavail * st.bsize;
    return { ok: free >= needBytes, free, need: needBytes };
  } catch (_) { return { ok: true, free: 0, need: needBytes }; }
}

function extract(archive, dest) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    const p = spawn('tar', ['-xf', archive, '-C', dest], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('exit', (code) => {
      if (code === 0) resolve(true);
      else reject(new Error('解压失败(' + code + '): ' + err.slice(-500)));
    });
  });
}

async function ensureModels(root, hooks = {}) {
  const onPhase = hooks.onPhase || (() => {});
  const onProgress = hooks.onProgress || (() => {});
  const onLog = hooks.onLog || (() => {});

  const items = missingItems(root);
  if (items.length === 0) return true;

  const totalBytes = items.reduce((s, it) => s + it.size, 0);
  let doneBytes = 0;

  // 空间检查：下载 + 解压大约需要 2.5 倍体积
  try {
    const st = fs.statfsSync(root);
    const free = st.bavail * st.bsize;
    const need = totalBytes * 2.5;
    if (free < need) {
      onLog(`磁盘空间不足：需要约 ${(need / 1024 ** 3).toFixed(1)} GB，可用 ${(free / 1024 ** 3).toFixed(1)} GB`);
      throw new Error(`磁盘空间不足：需要约 ${(need / 1024 ** 3).toFixed(1)} GB，当前可用 ${(free / 1024 ** 3).toFixed(1)} GB`);
    }
  } catch (err) {
    if (String(err.message || err).indexOf('磁盘空间不足') >= 0) throw err;
    // statfs 不支持时跳过检查
  }

  const downloads = path.join(root, '.downloads');
  fs.mkdirSync(downloads, { recursive: true });

  // 有 SHA256SUMS 就按文件名校验哈希，否则只校验文件大小
  let sums = null;
  try {
    const s1 = await fetchText(BASE + '/SHA256SUMS', 6000);
    sums = s1.ok ? parseSums(s1.text) : {};
    if (!Object.keys(sums).length) {
      const s2 = await fetchText(BASE + '/SHA256SUMS.txt', 6000);
      if (s2.ok) sums = parseSums(s2.text);
    }
    if (Object.keys(sums).length) onLog('已获取校验清单 SHA256SUMS（' + Object.keys(sums).length + ' 项）');
  } catch (_) { sums = {}; }

  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    onPhase({ phase: 'downloading', item: it.label, index: i + 1, count: items.length });

    const archive = path.join(downloads, it.name);
    const baseDone = doneBytes;
    let lastEmit = 0;

    const onBytes = (n) => {
      doneBytes += n;
      const now = Date.now();
      if (now - lastEmit < 400) return;
      lastEmit = now;
      onProgress({
        percent: Math.min(99.9, (doneBytes / totalBytes) * 100),
        currentPercent: it.size ? Math.min(100, ((doneBytes - baseDone) / it.size) * 100) : 0,
        label: it.label,
        doneBytes,
        totalBytes
      });
    };

    onLog('下载 ' + it.label);
    let ok = false;
    for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
      try {
        await followDownload(it.url, archive, onBytes);
        const size = fs.statSync(archive).size;
        const expectSha = sums && sums[it.name];
        if (expectSha) {
          const got = await sha256File(archive);
          if (got !== expectSha) throw new Error('哈希校验失败（SHA256 不匹配）');
        } else {
          if (size < it.size * 0.98) throw new Error('文件不完整: ' + size);
          if (Math.abs(size - it.size) > Math.max(1048576, it.size * 0.02)) throw new Error('文件大小与预期不符: ' + size + ' / ' + it.size);
        }
        onLog('校验通过: ' + it.name + (expectSha ? '（SHA256）' : '（大小）'));
        ok = true;
      } catch (err) {
        onLog('第 ' + attempt + ' 次失败: ' + (err.message || err));
        const hard = /哈希校验失败|大小与预期不符|不完整/.test(String(err && err.message || err));
        try { if (fs.existsSync(archive)) fs.unlinkSync(archive); } catch (_) {}
        if (hard) { try { if (fs.existsSync(archive + '.part')) fs.unlinkSync(archive + '.part'); } catch (_) {} }
        const got = fs.existsSync(archive) ? fs.statSync(archive).size : 0;
        doneBytes = baseDone + got;
        if (attempt === 3) throw err;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    doneBytes = baseDone + it.size;

    onPhase({ phase: 'extracting', item: it.label });
    onLog('解压 ' + it.name);
    await extract(archive, path.join(root, it.extractTo));
    if (!exists(root, it.marker)) throw new Error('解压校验失败：缺少 ' + it.marker + '（压缩包可能损坏，请重试）');
    try { fs.unlinkSync(archive); } catch (_) {}
  }

  // 日文词典复制到 ASCII 路径，避免中文路径导致 pyopenjtalk 打不开词典
  try {
    const src = path.join(root, 'runtime', 'Lib', 'site-packages', 'pyopenjtalk', 'open_jtalk_dic_utf_8-1.11');
    const dst = path.join(process.env.LOCALAPPDATA || root, 'GPT-SoVITS', 'open_jtalk_dic_utf_8-1.11');
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      onLog('复制日文词典到用户目录');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.cpSync(src, dst, { recursive: true });
    }
  } catch (err) {
    onLog('词典复制失败（不影响中文）: ' + (err.message || err));
  }

  onProgress({ percent: 100, currentPercent: 100, label: '完成', doneBytes: totalBytes, totalBytes });
  return true;
}

module.exports = { ensureModels, hasAllModels, missingItems, ITEMS, sha256File, parseSums, checkDisk, followDownload, fetchText };
