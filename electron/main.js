'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, protocol, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const fsp = require('fs/promises');

// 本地媒体协议：渲染进程用 wvmedia:// 播放 K歌 缓存里的音频（file:// 在 http 源下会被拦）
// 必须在 app ready 之前注册特权
try {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'wvmedia', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true } }
  ]);
} catch (_) {}

// 有界并发：避免几百个 wav 同时打开把句柄占满
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor;
      cursor += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(runners);
  return out;
}
const { ensureModels, hasAllModels, missingItems } = require('./models');

let autoUpdater = null;
try { autoUpdater = require('electron-updater').autoUpdater; } catch (_) { /* 开发环境可能没有 */ }

let updaterState = { status: 'idle', percent: 0, version: '', error: '' };

const API_PORT = 9880;
let apiPort = API_PORT;
const DEV_URL = process.env.VITE_DEV_SERVER_URL || '';

let mainWindow = null;
let apiProc = null;
let quitting = false;
let phase = 'boot';
let lastError = '';

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

// ---------- 日志落盘（崩溃/异常后能查） ----------
let logStream = null;
let logPath = '';
const MAX_LOG_BYTES = 4 * 1024 * 1024;

function initLogFile() {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    // 子系统诊断日志文件先建好，导出诊断包时五个子系统都有文件
    try { for (const sub of ['audio', 'sing', 'cover', 'models', 'devices']) { const fp = path.join(dir, sub + '.log'); if (!fs.existsSync(fp)) fs.writeFileSync(fp, '', 'utf8'); } } catch (err) { softFail(err) }
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    logPath = path.join(dir, `app-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}.log`);
    // 超过上限就轮转一份 .1
    try {
      const st = fs.statSync(logPath);
      if (st.size > MAX_LOG_BYTES) {
        try { fs.unlinkSync(logPath + '.1'); } catch (err) { softFail(err) }
        fs.renameSync(logPath, logPath + '.1');
      }
    } catch (err) { softFail(err) }
    logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.on('error', () => { logStream = null; });
  } catch (_) {
    logStream = null;
  }
}

function writeLine(line) {
  try {
    if (!logStream) return;
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    logStream.write(`[${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}] ${line}\n`);
  } catch (err) { softFail(err) }
}

function logLine(line) {
  const text = String(line == null ? '' : line);
  writeLine(text);
  routeDiag(text);
  send('log', text);
  if (process.env.GSO_DEBUG === '1') console.log('[log] ' + text);
}

// ---------- 子系统诊断日志（audio / sing / cover / models / devices） ----------
const DIAG_SUBS = ['audio', 'sing', 'cover', 'models', 'devices'];
function sanitizeDiag(text) {
  let s = String(text == null ? '' : text).replace(/\r?\n/g, ' ');
  s = s.replace(/"(text|refText|content|prompt|lyrics)"\s*:\s*"[^"]*"/g, '"$1":"[redacted]"');
  s = s.replace(/\b(text|refText|content|prompt)=([^\s&]{8,})/g, '$1=[redacted]');
  s = s.replace(/(参考文本|参考音频正文|文本内容)[:：].*$/g, '$1:[redacted]');
  return s.length > 600 ? s.slice(0, 600) + '…' : s;
}
function diag(subsystem, message) {
  try {
    const sub = DIAG_SUBS.includes(subsystem) ? subsystem : 'audio';
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const line = '[' + d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '] ' + sanitizeDiag(message) + '\n';
    fs.appendFileSync(path.join(dir, sub + '.log'), line, 'utf8');
  } catch (_) {}
}
function routeDiag(line) {
  const s = String(line || '');
  if (/\[audio\]|ASIO|音频|麦克风|sounddevice|setSinkId/i.test(s)) diag('audio', s);
  if (/\[跟唱\]|sing|K歌|歌词|评分|录音保存/i.test(s)) diag('sing', s);
  if (/翻唱|cover|UVR|分离|RVC 转换/i.test(s)) diag('cover', s);
  if (/模型|model|下载|解压|payload|SHA|校验/i.test(s)) diag('models', s);
  if (/设备|device|热插拔|蓝牙/i.test(s)) diag('devices', s);
}

ipcMain.handle('diag:log', (_e, payload) => {
  try { diag(String((payload && payload.subsystem) || 'audio'), String((payload && payload.message) || '')); } catch (_) {}
  return true;
});
ipcMain.handle('diag:export', async () => {
  try {
    const os = require('os');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-diag-'));
    const srcLogs = path.join(app.getPath('userData'), 'logs');
    const dstLogs = path.join(tmp, 'logs');
    fs.mkdirSync(dstLogs, { recursive: true });
    let copied = 0;
    if (fs.existsSync(srcLogs)) {
      for (const f of fs.readdirSync(srcLogs)) {
        if (!/\.log(\.\d+)?$/i.test(f)) continue;
        if (!/^(app-|audio|sing|cover|models|devices)/i.test(f)) continue;
        let txt = '';
        try { txt = fs.readFileSync(path.join(srcLogs, f), 'utf8'); } catch (_) { continue; }
        const lines = txt.split(/\r?\n/).slice(-4000).map((l) => sanitizeDiag(l));
        fs.writeFileSync(path.join(dstLogs, f), lines.join('\n'), 'utf8');
        copied += 1;
      }
    }
    const safeAudio = {};
    try {
      const a = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings', 'audio.json'), 'utf8'));
      for (const k of ['backend', 'sampleRate', 'bufferSize', 'inputChannels', 'outputChannels', 'latencyOffsetMs', 'noiseGateDb', 'monitor', 'asioBlockSize']) if (k in a) safeAudio[k] = a[k];
    } catch (_) {}
    const safeCfg = {};
    try {
      const c = readConfig() || {};
      for (const k of ['singDifficulty', 'singPreset', 'singLrcProvider', 'cleanTemp', 'rvcRoot', 'patchUrl']) if (k in c) safeCfg[k] = c[k];
    } catch (_) {}
    let freeGB = 0, totalGB = 0;
    try { const st = fs.statfsSync(app.getPath('userData')); freeGB = +(st.bavail * st.bsize / 1073741824).toFixed(1); totalGB = +(st.blocks * st.bsize / 1073741824).toFixed(1); } catch (_) {}
    let missModels = [];
    try { missModels = missingItems(payloadRoot()).map((i) => i.name); } catch (_) {}
    let rvcDir = '';
    try { rvcDir = rvcRoot() || ''; } catch (_) {}
    const info = {
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpus: os.cpus().length,
      cpuModel: (os.cpus()[0] && os.cpus()[0].model) || '',
      totalMemGB: +(os.totalmem() / 1073741824).toFixed(1),
      freeMemGB: +(os.freemem() / 1073741824).toFixed(1),
      userDataDiskFreeGB: freeGB,
      userDataDiskTotalGB: totalGB,
      payloadRoot: payloadRoot(),
      payloadReady: (() => { try { return payloadReady(); } catch (_) { return false; } })(),
      rvcRoot: rvcDir,
      modelsMissing: missModels,
      audio: safeAudio,
      config: safeCfg,
      logFilesCopied: copied
    };
    fs.writeFileSync(path.join(tmp, 'deviceInfo.json'), JSON.stringify(info, null, 2), 'utf8');
    let outDir = app.getPath('desktop');
    try { if (!outDir || !fs.existsSync(outDir)) outDir = app.getPath('userData'); } catch (_) { outDir = app.getPath('userData'); }
    const out = path.join(outDir, 'WeaveVoice-diag-' + stamp + '.zip');
    const z = sevenZip();
    const r = await new Promise((resolve) => {
      let p;
      try { p = spawn(z, ['a', '-tzip', out, path.join(tmp, '*')], { windowsHide: true }); } catch (e) { resolve({ code: -1, err: String(e && e.message || e) }); return; }
      let err = '';
      p.stdout.on('data', () => {});
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => resolve({ code: -1, err: String(e && e.message || e) }));
      p.on('close', (code) => resolve({ code, err }));
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: '打包诊断包失败：' + String(r.err || '').slice(-200) };
    try { shell.showItemInFolder(out); } catch (_) {}
    return { ok: true, path: out, logs: copied };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('env:check', async () => {
  const root = payloadRoot();
  const checks = [];
  let pyInfo = null;
  let rvcDir = '';
  try { rvcDir = rvcRoot() || ''; } catch (_) {}
  try {
    const rt = pythonRuntime(root);
    const pylibs = rvcDir && fs.existsSync(path.join(rvcDir, '.pylibs')) ? path.join(rvcDir, '.pylibs') : '';
    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
      PYTHONPATH: [rt.useBase ? rt.site : '', pylibs].filter(Boolean).join(';')
    });
    const code = "import importlib.util as u, json; mods=['numpy','librosa','soundfile','torch','torchaudio','transformers','faiss','parselmouth']; print(json.dumps({m: bool(u.find_spec(m)) for m in mods}))";
    pyInfo = await new Promise((resolve) => {
      let out = '';
      try {
        const p = spawn(rt.exe, ['-c', code], { env, windowsHide: true });
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', () => {});
        p.on('error', () => resolve(null));
        p.on('close', () => {
          try { const line = String(out).trim().split(/\r?\n/).pop(); resolve(JSON.parse(line)); } catch (_) { resolve(null); }
        });
      } catch (_) { resolve(null); }
    });
  } catch (_) { pyInfo = null; }
  const corePy = ['numpy', 'librosa', 'soundfile', 'torch', 'torchaudio'];
  const missPy = pyInfo ? corePy.filter((m) => !pyInfo[m]) : corePy;
  checks.push({
    key: 'python', title: 'Python 依赖包',
    ok: !!(pyInfo && missPy.length === 0),
    detail: !pyInfo ? '无法调用 payload Python（运行环境未就绪或安装不完整）' : (missPy.length ? ('缺少：' + missPy.join('、')) : ('核心包齐全' + (pyInfo.faiss ? '，含 faiss' : '；faiss 缺失：检索索引步骤会跳过'))),
    fix: '检查运行环境（payload）是否完整'
  });
  let missModels = [];
  try { missModels = missingItems(root).map((i) => i.label || i.name); } catch (_) {}
  checks.push({
    key: 'models', title: '模型文件',
    ok: missModels.length === 0,
    detail: missModels.length ? ('缺少：' + missModels.join('、')) : '模型文件齐全',
    fix: '设置页下载缺失模型'
  });
  let rvcOk = !!rvcDir;
  let rvcDetail = '未安装 / 未找到 RVC 环境';
  if (rvcOk) {
    const lacks = ['train/preprocess.py'].filter((f) => !fs.existsSync(path.join(rvcDir, f)));
    const wdir = path.join(rvcDir, 'assets', 'weights');
    const wCount = fs.existsSync(wdir) ? fs.readdirSync(wdir).filter((f) => /\.pth$/i.test(f)).length : 0;
    rvcDetail = lacks.length ? ('RVC 目录缺少：' + lacks.join('、')) : ('RVC 可用，已有 ' + wCount + ' 个音色模型');
    rvcOk = lacks.length === 0;
  }
  checks.push({ key: 'rvc', title: 'RVC 声线环境', ok: rvcOk, detail: rvcDetail, fix: rvcOk ? '' : '安装带训练的 RVC（训练页 / 设置）并导入音色模型' });
  checks.push({ key: 'plugins', title: '音源插件', ok: true, detail: '当前版本未启用插件系统（仅本地文件导入，不影响使用）', fix: '' });
  return { ok: true, checks, python: pyInfo, allOk: checks.every((c) => c.ok), checkedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }) };
});

const log = logLine;

// 静默失败统一出口：不改变控制流，只把现场写进日志（同类消息只记前 20 条，避免刷屏）
const softFailCounts = new Map();
let softFailBusy = false;
function softFail(err) {
  if (softFailBusy) return; // 日志链路自己出错时不再递归
  softFailBusy = true;
  try {
    const msg = (err && err.message) || String(err || 'unknown');
    const n = (softFailCounts.get(msg) || 0) + 1;
    softFailCounts.set(msg, n);
    if (n <= 20) log('忽略异常: ' + msg);
  } catch (_) {
    // 连日志都失败就彻底放弃，保持原语义（不抛出）
  } finally {
    softFailBusy = false;
  }
}
const setPhase = (p, extra) => {
  phase = p;
  logLine('phase -> ' + p);
  send('phase', Object.assign({ phase: p }, extra || {}));
};

function payloadRoot() {
  if (process.env.GPT_SOVITS_PAYLOAD) return process.env.GPT_SOVITS_PAYLOAD;
  const beside = path.join(path.dirname(app.getPath('exe')), 'payload');
  // 装到 Program Files 这类只读目录时，payload 写不进去 → 退到用户数据目录
  try {
    fs.mkdirSync(beside, { recursive: true });
    const probe = path.join(beside, '.writable');
    fs.writeFileSync(probe, '1');
    fs.unlinkSync(probe);
    return beside;
  } catch (_) {
    return path.join(app.getPath('userData'), 'payload');
  }
}
const P = (rel) => path.join(payloadRoot(), rel);

function sevenZip() {
  if (app.isPackaged) return path.join(process.resourcesPath, '7za.exe');
  return path.join(__dirname, '..', 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
}

function payloadReady() {
  try {
    const root = payloadRoot();
    const rt = pythonRuntime(root);
    const pyOk = !!rt.exe && fs.existsSync(rt.exe);
    const ffOk = fs.existsSync(path.join(root, 'runtime', 'ffmpeg.exe'));
    if (pyOk && ffOk) return true;
    // 旧布局兼容
    return fs.existsSync(path.join(root, 'runtime', 'Scripts', 'python.exe')) && fs.existsSync(path.join(root, 'webui.py'));
  } catch (_) { return false; }
}

function configFile() {
  return path.join(app.getPath('userData'), 'config.json');
}

// 从旧名字（gpt-sovits-desktop）的用户目录迁移参考音频与配置
function migrateUserData() {
  if (process.env.GSO_NO_MIGRATE === '1') return;
  try {
    const appData = app.getPath('appData');
    const oldDir = path.join(appData, 'gpt-sovits-desktop');
    const newDir = app.getPath('userData');
    if (oldDir === newDir || !fs.existsSync(oldDir)) return;
    const oldRefs = path.join(oldDir, 'refs');
    const newRefs = path.join(newDir, 'refs');
    if (fs.existsSync(oldRefs) && !fs.existsSync(newRefs)) {
      fs.mkdirSync(newDir, { recursive: true });
      fs.cpSync(oldRefs, newRefs, { recursive: true });
      log('已迁移旧版参考音频到新目录');
    }
    const oldCfg = path.join(oldDir, 'config.json');
    const newCfg = path.join(newDir, 'config.json');
    if (fs.existsSync(oldCfg) && !fs.existsSync(newCfg)) {
      fs.copyFileSync(oldCfg, newCfg);
    }
  } catch (err) { softFail(err) }
}
function readConfig() {
  try { return JSON.parse(fs.readFileSync(configFile(), 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return {}; }
}
function writeConfig(patch) {
  const cfg = Object.assign(readConfig(), patch);
  try {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
  } catch (err) { softFail(err) }
}

// ---------- payload / models ----------

function findPayloadArchive() {
  const names = ['payload.7z', 'payload.7z.001', 'GPT-SoVITS-runtime.7z', 'runtime.7z'];
  const saved = readConfig().payloadArchive;
  if (saved && fs.existsSync(saved)) return saved;
  const dirs = [
    path.dirname(app.getPath('exe')),
    path.join(path.dirname(app.getPath('exe')), 'downloads'),
    process.resourcesPath,
    app.getPath('downloads'),
    app.getPath('desktop')
  ];
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n);
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

// GitHub Release 单文件上限 2GB，运行环境按 payload.7z.001/.002 分卷分发，
// 这里把分卷按序拼回一个完整 7z 再解压。
async function joinPayloadParts(firstPart) {
  const dir = path.dirname(firstPart);
  const base = firstPart.replace(/\.001$/, '');
  const parts = fs.readdirSync(dir)
    .filter((f) => f.startsWith(path.basename(base) + '.') && /\.\d{3}$/.test(f))
    .sort();
  if (!parts.length) return firstPart;
  // 连续性检查：必须 001..NNN 一个不缺，否则拼出来的包必坏
  for (let i = 0; i < parts.length; i += 1) {
    const want = String(i + 1).padStart(3, '0');
    if (parts[i].slice(-3) !== want) {
      throw new Error(`分卷不完整：缺少 ${path.basename(base)}.${want}（现有 ${parts.join(', ')}）`);
    }
  }
  const target = base;
  log('合并运行时包分卷（' + parts.length + ' 个）…');
  const out = fs.createWriteStream(target);
  for (let i = 0; i < parts.length; i += 1) {
    const file = path.join(dir, parts[i]);
    await new Promise((resolve, reject) => {
      const input = fs.createReadStream(file);
      input.on('error', reject);
      input.on('end', resolve);
      input.pipe(out, { end: false });
    });
    send('install-progress', { percent: Math.round(((i + 1) / parts.length) * 100) });
  }
  await new Promise((resolve) => out.end(resolve));
  return target;
}

function extractPayload(archive, dest) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(dest, { recursive: true });
    const z = sevenZip();
    if (!fs.existsSync(z)) return reject(new Error('缺少 7za.exe'));
    log('解压运行时包: ' + archive);
    const p = spawn(z, ['x', archive, '-o' + dest, '-y', '-bsp1'], { windowsHide: true });
    let err = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      const m = String(d).match(/(\d{1,3})%/g);
      if (m) send('install-progress', { percent: parseInt(m[m.length - 1], 10) });
    });
    p.stderr.setEncoding('utf8');
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve(true) : reject(new Error('解压失败(' + code + '): ' + err.slice(-300)))));
  });
}

async function ensurePayload() {
  if (payloadReady()) return true;
  const archive = findPayloadArchive();
  if (!archive) {
    setPhase('need-payload');
    return false;
  }
  const realArchive = /\.001$/.test(archive) ? await joinPayloadParts(archive) : archive;
  setPhase('installing');
  try {
    await extractPayload(realArchive, payloadRoot());
    writeConfig({ payloadArchive: realArchive });
  } catch (err) {
    lastError = String(err.message || err);
    setPhase('error', { error: lastError });
    return false;
  }
  if (!payloadReady()) {
    lastError = '运行时包解压后缺少关键文件';
    setPhase('error', { error: lastError });
    return false;
  }
  return true;
}

// ---------- python api ----------

function portFree(port) {
  return new Promise((resolve) => {
    const net = require('net');
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function pickApiPort() {
  for (let p = API_PORT; p < API_PORT + 20; p += 1) {
    if (await portFree(p)) return p;
  }
  return API_PORT;
}

function apiOnline() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: apiPort, path: '/openapi.json', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

async function waitApi(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await apiOnline()) return true;
    if (apiProc && apiProc.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// 运行环境的 python 选择：
// uv 建的 venv 里 Scripts\python.exe 是个 46KB 的启动器，里面写死了创建时的绝对路径，
// 整个目录搬到别处后它会去找旧路径（甚至旧机器上的 .python）。
// 所以优先用 payload 自带的 base python + PYTHONPATH 指向 venv 的 site-packages，完全可搬移。
function pythonRuntime(root) {
  const venvExe = path.join(root, 'runtime', 'Scripts', 'python.exe');
  const site = path.join(root, 'runtime', 'Lib', 'site-packages');
  // 精简基础包没有 runtime\Scripts（venv），直接用 payload\.python\cpython-*\python.exe + runtime\Lib\site-packages
  let baseExe = '';
  try {
    const pdir = path.join(root, '.python');
    if (fs.existsSync(pdir)) {
      for (const d of fs.readdirSync(pdir)) {
        const c = path.join(pdir, d, 'python.exe');
        if (fs.existsSync(c)) { baseExe = c; break; }
      }
    }
  } catch (_) {}
  if (fs.existsSync(venvExe) && fs.existsSync(site)) {
    return { exe: venvExe, useBase: false, site };
  }
  if (baseExe && fs.existsSync(site)) {
    return { exe: baseExe, useBase: true, site };
  }
  // 兼容旧调用：venv 路径兜底
  return { exe: venvExe, useBase: false, site };
}

function startApi() {
  const root = payloadRoot();
  const rt = pythonRuntime(root);
  const py = rt.exe;
  const dict = path.join(process.env.LOCALAPPDATA || root, 'GPT-SoVITS', 'open_jtalk_dic_utf_8-1.11');
  const env = Object.assign({}, process.env, {
    PATH: path.join(root, 'runtime') + ';' + process.env.PATH,
    OPEN_JTALK_DICT_DIR: dict,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1'
  });
  if (rt.useBase) env.PYTHONPATH = rt.site;
  log('启动 TTS 服务…');
  // 训练出来的是 fp32 权重，半精度推理会给出全零波形：
  // 启动前把 custom 段的 is_half 固定为 false（幂等，失败不影响启动）
  try {
    const yaml = require('js-yaml');
    const cfgPath = path.join(root, 'GPT_SoVITS', 'configs', 'tts_infer.yaml');
    if (fs.existsSync(cfgPath)) {
      const doc = yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {};
      if (doc.custom && doc.custom.is_half !== false) {
        doc.custom.is_half = false;
        fs.writeFileSync(cfgPath, yaml.dump(doc, { lineWidth: 120 }), 'utf8');
        log('已把推理精度设为 fp32（避免半精度出静音）');
      }
    }
  } catch (err) {
    log('精度配置修正跳过：' + String(err.message || err));
  }
  apiProc = spawn(py, ['-s', 'api_v2.py', '-c', 'GPT_SoVITS/configs/tts_infer.yaml', '-p', String(apiPort)],
    { cwd: root, env, windowsHide: true });
  apiProc.stdout.setEncoding('utf8');
  apiProc.stderr.setEncoding('utf8');
  const pipe = (d) => d.split(/\r?\n/).filter(Boolean).slice(-2).forEach(log);
  apiProc.stdout.on('data', pipe);
  apiProc.stderr.on('data', pipe);
  apiProc.on('exit', (code) => {
    if (quitting) return;
    if (apiKilling) {
      apiKilling = false;
      log('TTS 服务已主动停止（翻唱前释放显存）');
      return;
    }
    log('TTS 服务退出 code=' + code);
    setPhase('error', { error: 'TTS 服务已退出（code ' + code + '）' });
  });
}

let apiKilling = false;

function killApi() {
  if (!apiProc || apiProc.exitCode !== null) return;
  apiKilling = true;
  try { spawn('taskkill', ['/PID', String(apiProc.pid), '/T', '/F'], { windowsHide: true }); } catch (err) { softFail(err) }
}

// 纯翻唱版瘦身：删掉只给朗读用的底模与多余分离模型（不动用户训练出的音色）
function slimPayload() {
  try {
    const cfg = readConfig();
    if (cfg.slimPayload === false) return 0;
    const root = payloadRoot();
    let freed = 0;
    const rmDir = (p) => {
      if (!fs.existsSync(p)) return;
      try {
        const size = (function walk(d) { let s = 0; for (const f of fs.readdirSync(d)) { const fp = path.join(d, f); const st = fs.statSync(fp); s += st.isDirectory() ? walk(fp) : st.size; } return s; })(p);
        fs.rmSync(p, { recursive: true, force: true });
        freed += size;
      } catch (_) {}
    };
    // 朗读用的底模（可随时重新下载，不是用户数据）
    rmDir(path.join(root, 'GPT_SoVITS'));
    // 分离模型只留 HP2_all_vocals
    const w = path.join(root, 'tools', 'uvr5', 'uvr5_weights');
    if (fs.existsSync(w)) {
      for (const f of fs.readdirSync(w)) {
        if (f === 'HP2_all_vocals.pth' || f === '.gitignore') continue;
        try { const st = fs.statSync(path.join(w, f)); fs.rmSync(path.join(w, f), { force: true }); freed += st.size; } catch (_) {}
      }
    }
    if (freed > 1048576) log('已清理朗读遗留组件：' + (freed / 1073741824).toFixed(2) + ' GB');
    return freed;
  } catch (err) { softFail(err); return 0; }
}

async function boot() {
  lastError = '';
  setPhase('checking');
  // 纯翻唱版：不再启动朗读用的 TTS 服务（省 2~3 GB 显存），
  // 只需要 payload 里的 Python 与 ffmpeg 给翻唱/训练用
  if (!(await ensurePayload())) return;
  try { slimPayload(); } catch (_) {}
  setPhase('ready');
  log('启动完成（纯翻唱模式，不加载 TTS 服务）');
  if (process.env.GSO_SELFTEST === '1' && phase === 'ready') runSelfTest();
}

// 开发期自动化验收：在渲染进程里填文本、点合成，等结果
async function runSelfTest() {
  await new Promise((r) => setTimeout(r, 1500));
  const shotDir = path.join(app.getPath('temp'), 'gso-selftest');
  fs.mkdirSync(shotDir, { recursive: true });
  try { mainWindow.setSize(Number(process.env.GSO_SHOT_W) || 1280, Number(process.env.GSO_SHOT_H) || 1080); } catch (err) { softFail(err) }

  const snap = async (name) => {
    try {
      const img = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(shotDir, name), img.toPNG());
    } catch (err) { softFail(err) }
  };

  if (process.env.GSO_RVC_DELETE) {
    try {
      for (let i = 0; i < 60 && phase !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 1000));
      const target = String(process.env.GSO_RVC_DELETE);
      const del = await mainWindow.webContents.executeJavaScript(
        'window.api.rvcDelete({ path: ' + JSON.stringify(target) + ' })'
      );
      log('RVC_DELETE ' + JSON.stringify(del));
    } catch (err) {
      log('RVC_DELETE fail ' + err);
    }
    setTimeout(() => app.exit(0), 800);
    return;
  }
  if (process.env.GSO_TRAIN_RUN === '1') {
    try {
      const dir = String(process.env.GSO_TRAIN_DIR || '');
      const exp = String(process.env.GSO_TRAIN_EXP || 'langdu');
      const s2 = Number(process.env.GSO_TRAIN_S2 || 8);
      const s1 = Number(process.env.GSO_TRAIN_S1 || 30);
      const batch = Number(process.env.GSO_TRAIN_BATCH || 2);
      const role = String(process.env.GSO_TRAIN_ROLE || 'read');
      if (process.env.GSO_TRAIN_SKIP_PREP !== '1') {
        const inspect = await mainWindow.webContents.executeJavaScript(
          'window.api.trainInspect({ dir: ' + JSON.stringify(dir) + ' })'
        );
        log('TRAIN_RUN inspect=' + JSON.stringify(inspect));
        const prep = await mainWindow.webContents.executeJavaScript(
          'window.api.trainPrepare({ inputDir: ' + JSON.stringify(dir) + ', expName: ' + JSON.stringify(exp) + ' })'
        );
        log('TRAIN_RUN prepare=' + JSON.stringify(prep).slice(0, 300));
        if (!prep || !prep.ok) { setTimeout(() => app.exit(1), 500); return; }
      } else {
        log('TRAIN_RUN skip prepare');
      }
      const fit = await mainWindow.webContents.executeJavaScript(
        'window.api.trainStart({ expName: ' + JSON.stringify(exp) + ', s2Epochs: ' + s2 + ', s1Epochs: ' + s1 + ', batch: ' + batch + ' })'
      );
      log('TRAIN_RUN start=' + JSON.stringify(fit).slice(0, 300));
      await mainWindow.webContents.executeJavaScript(
        'window.api.setVoiceRole({ name: ' + JSON.stringify(exp.toLowerCase()) + ', role: ' + JSON.stringify(role) + ' })'
      );
      log('TRAIN_RUN done ok=' + !!(fit && fit.ok));
    } catch (err) {
      log('TRAIN_RUN fail ' + err);
    }
    setTimeout(() => app.exit(0), 800);
    return;
  }
  if (process.env.GSO_QA === '1') {
    const errors = [];
    mainWindow.webContents.on('console-message', (_e, level, message) => {
      if (level >= 2) errors.push(String(message).slice(0, 200));
    });
    const js = (code) => mainWindow.webContents.executeJavaScript(code);
    const out = [];
    const rec = (name, ok, detail) => out.push({ name, ok, detail: String(detail || '').slice(0, 200) });

    try {
      for (let i = 0; i < 90 && phase !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 2000));
      rec('phase', phase === 'ready', phase);

      const api = await js(`(async () => {
        const r = {};
        try { r.voices = (await window.api.voices()).pairs.length; } catch (e) { r.voicesErr = String(e); }
        try { r.refs = (await window.api.refs()).length; } catch (e) { r.refsErr = String(e); }
        try { r.models = (await window.api.listModels()).length; } catch (e) { r.modelsErr = String(e); }
        try { r.outputs = (await window.api.listOutputs()).length; } catch (e) { r.outputsErr = String(e); }
        try { r.rvc = (await window.api.rvcInfo()).ok; } catch (e) { r.rvcErr = String(e); }
        try {
          const b = await window.api.bookParse({ text: '第一章 开始\\n今天天气不错。我们出发吧。\\n第二章 结束\\n路上很安静。', maxChars: 3000 });
          r.chapters = b.chapters ? b.chapters.length : -1;
          r.bookSentences = b.chapters ? b.chapters.reduce((s, c) => s + c.sentences.length, 0) : -1;
        } catch (e) { r.bookErr = String(e); }
        return r;
      })()`);
      rec('voices', api.voices >= 1, JSON.stringify(api));
      rec('refs', api.refs >= 1, api.refs);
      rec('models', api.models >= 4, api.models);
      rec('outputs', api.outputs >= 0, api.outputs);
      rec('rvc', api.rvc === true, api.rvc);
      rec('bookParse', api.chapters === 2 && api.bookSentences >= 3, 'chapters=' + api.chapters + ' sentences=' + api.bookSentences);

      // 逐个标签页点开，检查是否渲染 + 有没有报错
      const tabs = ['单句', '批量', '音频书', '翻唱', '训练', '设置'];
      for (const t of tabs) {
        const res = await js(`(async () => {
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const btn = [...document.querySelectorAll('.seg button')].find(b => b.textContent.trim() === '${t}');
          if (!btn) return { ok: false, reason: 'no-tab' };
          btn.click();
          await wait(700);
          const main = document.querySelector('main');
          return { ok: !!(main && main.innerText.trim().length > 20), len: main ? main.innerText.trim().length : 0 };
        })()`);
        rec('tab:' + t, res.ok, JSON.stringify(res));
        await snap('qa-' + t + '.png');
      }

      // 使用指南 F1
      const guide = await js(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F1' }));
        await wait(500);
        const open = !!document.querySelector('.guide');
        const esc = new KeyboardEvent('keydown', { key: 'Escape' });
        window.dispatchEvent(esc);
        await wait(400);
        return { open, closed: !document.querySelector('.guide') };
      })()`);
      rec('guide', guide.open && guide.closed, JSON.stringify(guide));

      // 主题切换
      const theme = await js(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        window.dispatchEvent(new CustomEvent('vs-theme', { detail: 'light' }));
        await wait(300);
        const bg = getComputedStyle(document.body).backgroundColor;
        window.dispatchEvent(new CustomEvent('vs-theme', { detail: 'warm' }));
        await wait(300);
        return bg;
      })()`);
      rec('theme', /^rgb\(24[0-9]|^rgb\(25[0-9]/.test(theme), theme);

      rec('consoleErrors', errors.length === 0, errors.slice(0, 5).join(' | '));
    } catch (err) {
      rec('qa', false, String(err).slice(0, 300));
    }
    if (process.env.GSO_QA_FULL === '1') {
      const refs = await js('window.api.refs()');
      const ref = refs && refs[0] ? refs[0] : null;
      rec('ref:list', !!ref, ref ? ref.name : 'no-ref');

      if (ref) {
        const t0 = Date.now();
        const single = await js(`(async () => {
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const tabOne = [...document.querySelectorAll('.seg button')].find(b => b.textContent.trim() === '单句');
          if (tabOne) { tabOne.click(); await wait(800); }
          const ta = document.querySelector('textarea');
          if (!ta) return { ok: false, reason: 'no-textarea' };
          ta.value = '这是一次自动测试。';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(300);
          const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('合成语音'));
          if (!btn) return { ok: false, reason: 'no-button' };
          if (btn.disabled) return { ok: false, reason: 'disabled' };
          btn.click();
          for (let i = 0; i < 90; i++) {
            await wait(1000);
            const a = document.querySelector('audio');
            if (a && a.src && a.src.indexOf('data:audio') === 0) return { ok: true, size: a.src.length };
          }
          return { ok: false, reason: 'timeout' };
        })()`);
        rec('tts:single', single.ok, JSON.stringify(single) + ' ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');

        const trim = await js(`(async () => {
          try {
            const r = await window.api.trimRef({ src: ${JSON.stringify(ref.path)}, start: 0, end: 4, name: 'qa-trim', save: true });
            return r;
          } catch (e) { return { ok: false, error: String(e) }; }
        })()`);
        rec('ref:trim', trim && trim.ok, JSON.stringify(trim).slice(0, 120));
        if (trim && trim.ok && trim.path) {
          const del = await js(`window.api.deleteRef({ path: ${JSON.stringify(trim.path)} })`);
          rec('ref:delete', del && del.ok !== false, JSON.stringify(del).slice(0, 120));
        }

        const batch = await js(`(async () => {
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const tabs = [...document.querySelectorAll('.seg button')];
          const tb = tabs.find(b => b.textContent.trim() === '批量');
          if (!tb) return { ok: false, reason: 'no-tab' };
          tb.click();
          await wait(700);
          const ta = document.querySelector('textarea');
          if (!ta) return { ok: false, reason: 'no-textarea' };
          ta.value = '第一句测试。第二句测试。';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await wait(300);
          const mk = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('重建队列'));
          if (!mk) return { ok: false, reason: 'no-build' };
          mk.click();
          await wait(700);
          const rows = document.querySelectorAll('.q-row').length;
          if (!rows) return { ok: false, reason: 'queue-empty' };
          const run = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('开始批量合成'));
          if (!run) return { ok: false, reason: 'no-run' };
          if (run.disabled) return { ok: false, reason: 'run-disabled' };
          run.click();
          for (let i = 0; i < 180; i++) {
            await wait(1000);
            const states = [...document.querySelectorAll('.q-state')].map(el => el.textContent.trim());
            const done = states.filter(s => s === '完成').length;
            const failed = states.filter(s => s === '失败').length;
            if (states.length && done + failed === states.length) {
              return { ok: done > 0, done, failed, rows: states.length, sec: i + 1 };
            }
          }
          return { ok: false, reason: 'timeout' };
        })()`);
        rec('batch:run', batch.ok, JSON.stringify(batch));
      }

      const book = await js(`(async () => {
        try {
          const p = await window.api.bookParse({ text: '第一章 测试\\n今天天气不错。我们出发吧。\\n第二章 测试\\n路上很安静。', maxChars: 3000 });
          if (!p.ok) return { ok: false, error: 'parse failed' };
          const voices = (await window.api.voices()).pairs;
          const v = voices[0];
          const refs = await window.api.refs();
          const r = await window.api.bookStart({
            name: 'QA有声书',
            chapters: p.chapters.map(c => ({ index: c.index, title: c.title, chars: c.chars, sentences: c.sentences.slice() })),
            voice: { sovits: v.sovits, gpt: v.gpt, name: v.name },
            ref: { path: refs[0].path, text: refs[0].text || '' },
            params: { speed: 1 },
            gapSec: 0.4
          });
          return { ok: r.ok !== false, dir: r.dir, m4a: !!r.m4a, srt: !!r.srt, failures: (r.failures || []).length, error: r.error || '' };
        } catch (e) { return { ok: false, error: String(e) }; }
      })()`);
      rec('book:start', book.ok, JSON.stringify(book).slice(0, 200));

      const inspect = await js(`(async () => {
        try {
          const r = await window.api.trainInspect({ dir: ${JSON.stringify(path.join(payloadRoot(), 'output'))} });
          return { ok: r.ok !== false, files: r.count, error: r.error || '' };
        } catch (e) { return { ok: false, error: String(e) }; }
      })()`);
      rec('train:inspect', inspect.ok && inspect.files > 0, JSON.stringify(inspect).slice(0, 160));

      const guard = await js(`(async () => {
        try {
          const models = await window.api.listModels();
          const active = models.find(m => m.active);
          if (!active) return { ok: false, reason: 'no-active' };
          const r = await window.api.deleteModel({ path: active.path });
          return { blocked: !r.ok, msg: r.error || '' };
        } catch (e) { return { blocked: false, msg: String(e) }; }
      })()`);
      rec('models:guard', guard.blocked === true, JSON.stringify(guard).slice(0, 160));
    }
    if (process.env.GSO_QA_EXTRA === '1') {
      const resume = await js(`(async () => {
        try {
          const list = await window.api.bookList();
          if (!list.length) return { ok: false, reason: 'no-book' };
          const d = list[0];
          const voices = (await window.api.voices()).pairs;
          const refs = await window.api.refs();
          const r = await window.api.bookResume({ dir: d.dir, voice: voices[0], ref: { path: refs[0].path, text: refs[0].text || '' }, gapSec: 0.4 });
          return { ok: r.ok !== false, m4a: !!r.m4a, srt: !!r.srt, error: r.error || '' };
        } catch (e) { return { ok: false, error: String(e) }; }
      })()`);
      rec('book:resume', resume.ok, JSON.stringify(resume).slice(0, 160));

      const cancel = await js(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const tb = [...document.querySelectorAll('.seg button')].find(b => b.textContent.trim() === '批量');
        if (tb) tb.click();
        await wait(700);
        const ta = document.querySelector('textarea');
        if (!ta) return { ok: false, reason: 'no-textarea' };
        ta.value = '第一句。第二句。第三句。第四句。';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(300);
        const mk = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('重建队列'));
        mk.click();
        await wait(500);
        const run = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('开始批量合成'));
        if (!run || run.disabled) return { ok: false, reason: 'cannot-run' };
        run.click();
        await wait(3500);
        const stop = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '取消');
        if (!stop) return { ok: false, reason: 'no-cancel' };
        stop.click();
        for (let i = 0; i < 60; i++) {
          await wait(500);
          const again = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('开始批量合成'));
          if (again && !again.disabled) {
            const states = [...document.querySelectorAll('.q-state')].map(e => e.textContent.trim());
            return { ok: true, states };
          }
        }
        return { ok: false, reason: 'still-running' };
      })()`);
      rec('batch:cancel', cancel.ok, JSON.stringify(cancel).slice(0, 200));

      const badDir = await js(`window.api.openDir({ path: 'D:\\\\__nope__' })`);
      rec('openDir:bad', badDir && badDir.ok === false, JSON.stringify(badDir));

      const outputs = await js(`(async () => {
        const list = await window.api.listOutputs();
        if (!list.length) return { ok: false, reason: 'no-outputs' };
        return { ok: true, idempotent: list.every(o => typeof o.dur === 'number' && o.sizeMB >= 0) };
      })()`);
      rec('outputs:shape', outputs.ok && outputs.idempotent, JSON.stringify(outputs));
    }
    if (process.env.GSO_QA_TRAIN === '1') {
      const src = path.join(process.env.APPDATA, 'weavevoice', 'refs');
      const dirs = fs.readdirSync(src).filter((f) => /\.wav$/i.test(f)).slice(0, 3);
      const inputDir = path.join(app.getPath('temp'), 'qa-train-src');
      fs.mkdirSync(inputDir, { recursive: true });
      for (const f of dirs) fs.copyFileSync(path.join(src, f), path.join(inputDir, f));
      const steps = [];
      mainWindow.webContents.on('ipc-message', () => {});
      const t0 = Date.now();
      const r = await js(`window.api.trainPrepare({ inputDir: ${JSON.stringify(inputDir)}, expName: 'qa_voice' })`);
      rec('train:prepare', !!(r && r.ok), JSON.stringify(r || {}).slice(0, 200) + ' ' + ((Date.now() - t0) / 1000).toFixed(0) + 's');
      const list = await js(`window.api.trainInspect({ dir: ${JSON.stringify(path.join(payloadRoot(), 'output', 'qa_voice_sliced'))} })`);
      rec('train:sliced', !!(list && list.ok && list.count > 0), JSON.stringify(list).slice(0, 120));
    }

    if (process.env.GSO_QA_FIT === '1') {
      const events = [];
      mainWindow.webContents.executeJavaScript('1');
      const t0 = Date.now();
      const p = js(`window.api.trainStart({ expName: 'qa_voice', s2Epochs: 1, s1Epochs: 10, batch: 1 })`);
      // 等 100 秒看它有没有真跑起来，然后取消
      await new Promise((r) => setTimeout(r, Number(process.env.GSO_QA_FIT_WAIT) || 100000));
      const stats = await js(`(async () => {
        try {
          const s = await window.api.state();
          return { phase: s.phase };
        } catch (e) { return { error: String(e) }; }
      })()`);
      const cancel = await js('window.api.trainCancel()');
      const r = await p;
      rec('train:start', !!(r && r.ok), JSON.stringify(r || {}).slice(0, 240) + ' ' + ((Date.now() - t0) / 1000).toFixed(0) + 's phase=' + (stats.phase || stats.error));
    }
    log('QA_RESULT ' + JSON.stringify({ pass: out.filter((x) => x.ok).length, total: out.length, out }));
    await snap('qa-final.png');
    setTimeout(() => app.exit(0), 600);
    return;
  }

  if (process.env.GSO_RVC_TEST === '1') {
    try {
      for (let i = 0; i < 90 && phase !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 2000));
      const opts = {
        input: process.env.GSO_RVC_INPUT || '',
        model: process.env.GSO_RVC_MODEL || '',
        index: process.env.GSO_RVC_INDEX || '',
        indexRate: 0.75,
        pitch: 0,
        separate: true
      };
      const res = await mainWindow.webContents.executeJavaScript(
        'window.api.rvcConvert(' + JSON.stringify(opts) + ')'
      );
      log('RVC_TEST: ' + JSON.stringify(res));
      await snap('shot-rvc.png');
    } catch (err) { log('RVC_TEST fail: ' + err); }
    setTimeout(() => app.exit(0), 800);
    return;
  }


  if (process.env.GSO_BOOK_TEST === '2') {
    try {
      for (let i = 0; i < 90 && phase !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 2000));
      const out = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const tab = [...document.querySelectorAll('.nav-item, .seg button')].find(b => (b.textContent || '').trim().includes('音频书');
        if (!tab) return 'NO_TAB';
        tab.click();
        await wait(800);
        const expand = [...document.querySelectorAll('.book .row button')].find(b => b.textContent.trim() === '展开');
        if (!expand) return 'NO_EXPAND';
        expand.click();
        await wait(1200);
        const redo = [...document.querySelectorAll('.book .detail button')].find(b => b.textContent.trim() === '重做');
        if (!redo) return 'NO_REDO';
        redo.click();
        return 'REDO_CLICKED';
      })()`);
      log('BOOK2_TEST: ' + out);
      for (let i = 0; i < 180; i += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await mainWindow.webContents.executeJavaScript(`(() => {
          const busy = [...document.querySelectorAll('.book .detail button')].some(b => b.textContent.includes('重做中'));
          const alert = document.querySelector('.book .alert');
          return { busy, alert: alert ? alert.textContent : '' };
        })()`);
        if (!st.busy) { log('BOOK2_TEST done, alert=' + st.alert); break; }
      }
      await snap('shot-book2.png');
    } catch (err) { log('BOOK2_TEST fail: ' + err); }
    setTimeout(() => app.exit(0), 800);
    return;
  }

  if (process.env.GSO_BOOK_TEST === '1') {
    try {
      for (let i = 0; i < 90 && phase !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 2000));
      const bookText = '第一章 开端\n今天天气不错。我们一起出去走走吧。\n第二章 继续\n古之学者必有师。师者，所以传道授业解惑也。';
      const out = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const tab = [...document.querySelectorAll('.nav-item, .seg button')].find(b => (b.textContent || '').trim().includes('音频书');
        if (!tab) return 'NO_TAB';
        tab.click();
        await wait(600);
        const ta = document.querySelector('textarea');
        if (!ta) return 'NO_TEXTAREA';
        ta.value = ${JSON.stringify(bookText)};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(400);
        const startBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '开始生成');
        if (!startBtn) return 'NO_START_BTN';
        startBtn.click();
        return 'STARTED';
      })()`);
      log('BOOK_TEST: ' + out);
      for (let i = 0; i < 240; i += 1) {
        await new Promise((r) => setTimeout(r, 2000));
        const st = await mainWindow.webContents.executeJavaScript(`(() => {
          const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '开始生成');
          const ok = document.querySelector('.book .ok');
          const alert = document.querySelector('.book .alert');
          const pct = (document.querySelector('.book .editor-head .muted') || {}).textContent || '';
          return { idle: !!btn, ok: ok ? ok.textContent : '', alert: alert ? alert.textContent : '', pct };
        })()`);
        if (st.ok) { log('BOOK_TEST ok: ' + st.ok); break; }
        if (st.idle && i > 5) { log('BOOK_TEST idle, alert=' + st.alert + ' pct=' + st.pct); break; }
      }
      await snap('shot-book.png');
    } catch (err) {
      log('BOOK_TEST fail: ' + err);
    }
    setTimeout(() => app.exit(0), 800);
    return;
  }

  if (process.env.GSO_SHOT_MODE || process.env.GSO_SHOT_TRAIN === '1') {
    try {
      const labelMap = { single: '单句', batch: '批量', book: '音频书', profile: '测声', cover: '翻唱', train: '训练', settings: '设置', guide: '设置' };
      const want = labelMap[process.env.GSO_SHOT_MODE || 'train'] || '训练';
      await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const tab = [...document.querySelectorAll('.nav-item, .seg button')].find(b => (b.textContent || '').trim().includes('${want}'));
        if (tab) tab.click();
        await wait(1200);
        if ('${process.env.GSO_SHOT_MODE || ''}' === 'profile') {
          const go = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('开始分析'));
          if (go && !go.disabled) go.click();
          for (let i = 0; i < 90; i++) { await wait(1000); if (document.querySelector('.range')) break; }
          if ('${process.env.GSO_PROFILE_GO || ''}' === '1') {
            const goBtn = [...document.querySelectorAll('.song-go')].find(b => !b.disabled);
            if (goBtn) { goBtn.click(); await wait(1200); }
          }
        }
        if ('${process.env.GSO_SHOT_MODE || ''}' === 'guide') {
          const gb = [...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '使用指南');
          if (gb) gb.click();
          await wait(700);
        }
        return 'ok';
      })()`);

      if (process.env.GSO_THEME) {
        const th = String(process.env.GSO_THEME).replace(/[^a-z]/g, '');
        await mainWindow.webContents.executeJavaScript(
          "document.documentElement.dataset.theme = '" + th + "';" +
          "window.dispatchEvent(new CustomEvent('vs-theme', { detail: '" + th + "' }));"
        );
        await new Promise((r) => setTimeout(r, 400));
      }
      const img = await mainWindow.webContents.capturePage();
      const shotName = 'shot-' + (process.env.GSO_SHOT_MODE || 'train') + (process.env.GSO_THEME ? '-' + process.env.GSO_THEME : '') + '.png';
      fs.writeFileSync(path.join(shotDir, shotName), img.toPNG());
      console.log('SELFTEST_SHOT:' + shotName);
    } catch (err) {
      console.log('SELFTEST_SHOT:fail ' + err);
    }
    setTimeout(() => app.exit(0), 500);
    return;
  }
  let n = 0;
  const shotTimer = setInterval(async () => {
    n += 1;
    try {
      const img = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(shotDir, 'shot-' + n + '.png'), img.toPNG());
    } catch (err) { softFail(err) }
  }, 5000);
  try {
    const out = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const ta = document.querySelector('textarea');
      if (!ta) return 'NO_TEXTAREA:' + (document.body.innerText || '').slice(0, 120);
      ta.value = '今天天气不错，我们一起出去走走吧。';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(500);
      const btn = [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes('合成语音'));
      if (!btn) return 'NO_BUTTON';
      if (btn.disabled) return 'BUTTON_DISABLED';
      btn.click();
      for (let i = 0; i < 150; i++) {
        await wait(1000);
        const a = document.querySelector('audio');
        if (a && a.src && a.src.indexOf('data:audio') === 0) return 'OK ' + a.src.length;
        const err = document.querySelector('.alert');
        if (err) return 'ERR ' + err.textContent;
      }
      return 'TIMEOUT';
    })()`);
    try { await mainWindow.webContents.executeJavaScript((function(){const m=document.querySelector('.main'); if(m) m.scrollTop=320;})()); } catch (err) { softFail(err) }
    await new Promise((r) => setTimeout(r, 500));
    await snap('shot-single.png');
    log('SELFTEST: ' + out);
    console.log('SELFTEST_RESULT:' + out);

    let batchOk = false;
    let batchInfo = 'skipped';
    if (String(out).startsWith('OK')) {
      const out2 = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const pick = (t) => [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes(t));
        const seg = [...document.querySelectorAll('.seg button')].find(b => b.textContent.trim() === '批量');
        if (!seg) return 'NO_SEG';
        seg.click();
        await wait(400);
        const ta2 = document.querySelector('textarea');
        if (!ta2) return 'NO_TEXTAREA2';
        ta2.value = '今天天气不错，我们一起出去走走吧。古之学者必有师。';
        ta2.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(300);
        const build = pick('按文本重建队列');
        if (!build) return 'NO_BUILD';
        build.click();
        await wait(500);
        const start = pick('开始批量合成');
        if (!start) return 'NO_START';
        start.click();
        for (let i = 0; i < 200; i++) {
          await wait(1000);
          const rows = document.querySelectorAll('.q-row').length;
          const done = document.querySelectorAll('.q-state.done').length;
          const failed = document.querySelectorAll('.q-state.failed').length;
          if (rows && done + failed === rows) break;
        }
        const ex = pick('导出 zip');
        if (ex && !ex.disabled) ex.click();
        return 'rows=' + document.querySelectorAll('.q-row').length + ' done=' + document.querySelectorAll('.q-state.done').length;
      })()`);
      await new Promise((r) => setTimeout(r, 3000));
      const wavs = lastBatchDir && fs.existsSync(lastBatchDir)
        ? fs.readdirSync(lastBatchDir).filter((f) => f.endsWith('.wav')) : [];
      const zip = lastBatchDir ? lastBatchDir.replace(/[\\/]$/, '') + '.zip' : '';
      const zipOk = zip && fs.existsSync(zip);
      batchOk = wavs.length >= 1 && zipOk;
      batchInfo = out2 + ' wav=' + wavs.length + ' zip=' + (zipOk ? fs.statSync(zip).size + 'B' : 'missing');
      console.log('SELFTEST_BATCH:' + batchInfo);
      await snap('shot-batch.png');
    }

    let trimOk = false;
    let trimInfo = 'skipped';
    if (String(out).startsWith('OK')) {
      const out3 = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const pick = (t) => [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes(t));
        const single = [...document.querySelectorAll('.seg button')].find(b => b.textContent.trim() === '单句');
        if (single) single.click();
        await wait(400);
        const refBtn = [...document.querySelectorAll('.ref')].find(b => /_5\.9s/.test(b.textContent) && !/clip/.test(b.textContent));
        if (refBtn) { refBtn.click(); await wait(900); }
        const cv = document.querySelector('.wave-cv');
        if (!cv) return 'NO_CANVAS';
        const before = document.querySelectorAll('.ref').length;
        const rect = cv.getBoundingClientRect();
        const x1 = rect.left + rect.width * 0.1;
        const x2 = rect.left + rect.width * 0.9;
        cv.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: x1, clientY: rect.top + 10 }));
        window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x2, clientY: rect.top + 10 }));
        window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: x2, clientY: rect.top + 10 }));
        await wait(600);
        const preview = pick('试听选区');
        let seenPreview = false;
        if (preview) preview.click();
        for (let i = 0; i < 30; i++) { await wait(500); if (document.querySelector('.preview-audio')) { seenPreview = true; break; } }
        const saveBtn = pick('保存为新参考');
        if (saveBtn) saveBtn.click();
        for (let i = 0; i < 40; i++) { await wait(500); if (document.querySelectorAll('.ref').length > before) break; }
        const after = document.querySelectorAll('.ref').length;
        return 'refs ' + before + '->' + after + ' preview=' + (seenPreview ? 'yes' : 'no');
      })()`);
      await new Promise((r) => setTimeout(r, 1200));
      const refsFiles = (() => {
        try { return fs.readdirSync(path.join(app.getPath('userData'), 'refs')).filter((f) => f.endsWith('.wav')); } catch (_) { return []; }
      })();
      trimOk = refsFiles.length >= 1 && String(out3).includes('preview=yes');
      await snap('shot-trim.png');
      trimInfo = out3 + ' files=' + refsFiles.length;
      console.log('SELFTEST_TRIM:' + trimInfo);
    }

    let trainOk = false;
    let trainInfo = 'skipped';
    if (process.env.GSO_TRAIN_DIR && String(out).startsWith('OK')) {
      const out4 = await mainWindow.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise(r => setTimeout(r, ms));
        const pick = (t) => [...document.querySelectorAll('button')].find(b => (b.textContent || '').includes(t));
        const tab = [...document.querySelectorAll('.nav-item, .seg button')].find(b => (b.textContent || '').trim().includes('训练');
        if (!tab) return 'NO_TRAIN_TAB';
        tab.click();
        await wait(900);
        const nums = [...document.querySelectorAll('.train input[type=number]')];
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const setVal = (el, v) => { setter.call(el, String(v)); el.dispatchEvent(new Event('input', { bubbles: true })); };
        if (nums.length >= 3) { setVal(nums[0], 2); setVal(nums[1], 3); setVal(nums[2], 1); }
        await wait(300);
        const prep = pick('开始处理');
        if (!prep) return 'NO_PREPARE';
        if (prep.disabled) return 'PREPARE_DISABLED';
        prep.click();
        let prepared = false;
        for (let i = 0; i < 700; i++) {
          await wait(1000);
          const tb = pick('开始训练');
          if (tb && !tb.disabled) { prepared = true; break; }
          const al = document.querySelector('.alert');
          if (al && /处理失败/.test(al.textContent)) return 'PREP_FAIL ' + al.textContent.slice(0, 80);
        }
        if (!prepared) return 'PREP_TIMEOUT';
        pick('开始训练').click();
        for (let i = 0; i < 900; i++) {
          await wait(1000);
          if (document.querySelector('.train-done')) return 'TRAIN_OK';
          const al = document.querySelector('.alert');
          if (al && /训练失败/.test(al.textContent)) return 'TRAIN_FAIL ' + al.textContent.slice(0, 80);
        }
        return 'TRAIN_TIMEOUT';
      })()`);
      await new Promise((r) => setTimeout(r, 2000));
      const sov = (() => { try { return fs.readdirSync(path.join(payloadRoot(), 'SoVITS_weights_v2Pro')).filter((f) => f.startsWith('selftest_voice')); } catch (_) { return []; } })();
      const gpt = (() => { try { return fs.readdirSync(path.join(payloadRoot(), 'GPT_weights_v2Pro')).filter((f) => f.startsWith('selftest_voice')); } catch (_) { return []; } })();
      trainOk = sov.length > 0 && gpt.length > 0;
      trainInfo = out4 + ' sovits=' + sov.length + ' gpt=' + gpt.length;
      console.log('SELFTEST_TRAIN:' + trainInfo);
    }
    clearInterval(shotTimer);
    try {
      const img = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(shotDir, 'shot-final.png'), img.toPNG());
    } catch (err) { softFail(err) }
    const pass = String(out).startsWith('OK') && batchOk && trimOk && (!process.env.GSO_TRAIN_DIR || trainOk);
    setTimeout(() => app.exit(pass ? 0 : 1), 800);
  } catch (err) {
    clearInterval(shotTimer);
    console.log('SELFTEST_RESULT:EXCEPTION ' + err);
    app.exit(1);
  }
}

// ---------- voices / refs ----------

function currentVoiceName() {
  try {
    const cfg = readConfig();
    if (cfg && cfg.currentVoice) return String(cfg.currentVoice);
    const yaml = require('js-yaml');
    const cfgPath = path.join(payloadRoot(), 'GPT_SoVITS', 'configs', 'tts_infer.yaml');
    const doc = yaml.load(fs.readFileSync(cfgPath, 'utf8')) || {};
    const v = (doc.custom && doc.custom.vits_weights_path) || '';
    const m = /([^/\\]+?)_e\d+_s\d+\.pth$/i.exec(v) || /([^/\\]+?)\.pth$/i.exec(v);
    return m ? m[1].toLowerCase() : '';
  } catch (_) {
    return '';
  }
}

function voiceRoles() {
  const cfg = readConfig();
  return (cfg && cfg.voiceRoles) || {};
}

// 没设置过就按名字猜：名字里带 sing / 唱 的按唱歌音色算
function guessRole(name, roles) {
  if (roles && roles[name]) return roles[name];
  return /sing|唱/i.test(name) ? 'sing' : 'read';
}

function listVoices() {
  const root = payloadRoot();
  const roles = voiceRoles();
  const collect = (prefix, ext) => {
    const map = new Map(); // key -> { rel, mtime }
    if (!fs.existsSync(root)) return map;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      const dir = path.join(root, entry.name);
      for (const f of fs.readdirSync(dir)) {
        if (!f.toLowerCase().endsWith(ext)) continue;
        const key = (f.split(/[-_]/)[0] || f).toLowerCase();
        const st = fs.statSync(path.join(dir, f));
        const cur = map.get(key);
        if (!cur || st.mtimeMs > cur.mtime) {
          map.set(key, { rel: path.posix.join(entry.name, f), mtime: st.mtimeMs });
        }
      }
    }
    return map;
  };

  const sovits = collect('SoVITS_weights', '.pth');
  const gpt = collect('GPT_weights', '.ckpt');

  const pairs = [];
  for (const [key, s] of sovits) {
    const g = gpt.get(key);
    pairs.push({
      name: key,
      role: guessRole(key, roles),
      sovits: s.rel,
      gpt: g ? g.rel : '',
      sovitsFile: path.basename(s.rel),
      gptFile: g ? path.basename(g.rel) : ''
    });
  }
  // 朗读音色排前面：批量/音频书默认取第一条朗读音色
  pairs.sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'read' ? -1 : 1));
  return { pairs };
}

function refsDir() {
  return path.join(app.getPath('userData'), 'refs');
}
function refsIndexFile() {
  return path.join(refsDir(), 'index.json');
}
function readRefs() {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(refsIndexFile(), 'utf8').replace(/^\uFEFF/, '')); } catch (_) { return []; }
  if (!Array.isArray(list)) return [];
  const alive = list.filter((r) => r && r.path && fs.existsSync(r.path));
  if (alive.length !== list.length) writeRefs(alive); // 清理已删除的文件
  return alive;
}
function writeRefs(list) {
  try {
    fs.mkdirSync(refsDir(), { recursive: true });
    fs.writeFileSync(refsIndexFile(), JSON.stringify(list, null, 2));
  } catch (err) { softFail(err) }
}

// 参考音频去重 + 规范命名（参考01-4.7s.wav）。外部文件先复制进来，不动原文件。
function normalizeRefs(list) {
  const dir = refsDir();
  fs.mkdirSync(dir, { recursive: true });
  const seen = new Set();
  const kept = [];
  for (const r of list) {
    let h = '';
    try { h = require('crypto').createHash('sha1').update(fs.readFileSync(r.path)).digest('hex'); } catch (err) { softFail(err) }
    if (h && seen.has(h)) continue;
    if (h) seen.add(h);
    let cur = r.path;
    if (!path.resolve(cur).toLowerCase().startsWith(path.resolve(dir).toLowerCase())) {
      const copy = path.join(dir, `.import-${Date.now()}-${kept.length}.wav`);
      try { fs.copyFileSync(cur, copy); cur = copy; } catch (err) { softFail(err) }
    }
    kept.push({ path: cur, text: r.text || '' });
  }
  // 两阶段改名，避免互相覆盖
  const tmp = kept.map((r, i) => {
    const t = path.join(dir, `.stage-${i}.wav`);
    try { if (path.resolve(r.path) !== path.resolve(t)) fs.renameSync(r.path, t); } catch (_) { return r.path; }
    return t;
  });
  const out = tmp.map((p, i) => {
    const dur = wavSeconds(p).toFixed(1);
    const name = `参考${String(i + 1).padStart(2, '0')}-${dur}s`;
    const target = path.join(dir, name + '.wav');
    let finalPath = p;
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
      fs.renameSync(p, target);
      finalPath = target;
    } catch (err) { softFail(err) }
    return { name: path.basename(finalPath, '.wav'), path: finalPath, text: kept[i].text };
  });
  writeRefs(out);
  return out;
}

function seedRefs() {
  let list = readRefs();
  if (list.length) {
    // 旧版本会生成 参考1_xxx_5.9s_clip_4.7s 这类名字，启动时自动整理一次
    const dirty = list.some((r) => /_clip|参考\d+_/i.test(r.name || ''));
    if (dirty) {
      try { list = normalizeRefs(list); } catch (err) { softFail(err) }
    }
    // 补收目录里存在但索引里没有的 wav（版本升级/迁移后容易丢）
    try {
      const dir = refsDir();
      const known = new Set(list.map((r) => path.basename(r.path).toLowerCase()));
      let added = 0;
      for (const f of fs.readdirSync(dir)) {
        if (!/\.wav$/i.test(f)) continue;
        if (known.has(f.toLowerCase())) continue;
        list.push({ name: f.replace(/\.wav$/i, ''), path: path.join(dir, f), text: '' });
        added += 1;
      }
      if (added) writeRefs(list);
    } catch (err) { softFail(err) }
    return list;
  }
  const seedDir = P('output/参考音频');
  if (!fs.existsSync(seedDir)) return list;
  const texts = {
    '参考1_嗟乎师道_5.9s.wav': '嗟乎，师道之不传也久矣，遇人之无惑也难以。',
    '参考2_师者_5.4s.wav': '师者，所以传道授业解惑也，人非生而知之者。',
    '参考3_是故无贵无贱_6.6s.wav': '是故无贵无贱，无长无少，道之所存，师之所存也。'
  };
  const out = [];
  for (const f of fs.readdirSync(seedDir)) {
    if (!f.toLowerCase().endsWith('.wav')) continue;
    out.push({ name: f.replace(/\.wav$/i, ''), path: path.join(seedDir, f), text: texts[f] || '' });
  }
  if (out.length) writeRefs(out);
  return out;
}

// ---------- tts ----------

function postTts(body) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1', port: apiPort, path: '/tts', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      timeout: 180000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          return reject(new Error('HTTP ' + res.statusCode + ': ' + Buffer.concat(chunks).toString('utf8').slice(0, 300)));
        }
        resolve(Buffer.concat(chunks));
      });
    });
    req.on('timeout', () => req.destroy(new Error('合成超时')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

// ---------- ipc ----------

ipcMain.handle('state', () => ({
  phase, error: lastError, payload: payloadRoot(), apiPort: apiPort,
  hasModels: payloadReady() ? hasAllModels(payloadRoot()) : false,
  testTrainDir: process.env.GSO_TRAIN_DIR || '',
  version: app.getVersion()
}));
ipcMain.handle('boot', async () => { await boot(); return true; });
ipcMain.handle('voices', () => (payloadReady() ? listVoices() : { pairs: [], sovits: [], gpt: [] }));
// 收集一个音色在本地占用的全部数据：权重 / 训练目录 / 切片 / 标注 / 角色配置
function voiceAssets(name) {
  const root = payloadRoot();
  const key = String(name || '').trim();
  const out = { name: key, files: [], dirs: [], role: null };
  if (!key) return out;

  const weightsRoot = fs.existsSync(root) ? fs.readdirSync(root) : [];
  for (const dirName of weightsRoot) {
    if (!/^(SoVITS|GPT)_weights/.test(dirName)) continue;
    const dir = path.join(root, dirName);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.toLowerCase().endsWith('.pth') && !f.toLowerCase().endsWith('.ckpt')) continue;
      const base = f.split(/[-_.]/)[0].toLowerCase();
      if (base === key.toLowerCase()) out.files.push(path.join(dir, f));
    }
  }

  const logDir = path.join(root, 'logs', key);
  if (fs.existsSync(logDir)) out.dirs.push(logDir);

  const outputDir = path.join(root, 'output');
  if (fs.existsSync(outputDir)) {
    for (const f of fs.readdirSync(outputDir)) {
      const low = f.toLowerCase();
      const hit = low === key.toLowerCase() + '_sliced' || low === key.toLowerCase() + '_asr'
        || low.startsWith(key.toLowerCase() + '_sliced') || low.startsWith(key.toLowerCase() + '_asr');
      if (hit) out.dirs.push(path.join(outputDir, f));
    }
    for (const f of fs.readdirSync(outputDir)) {
      if (f.toLowerCase() === key.toLowerCase() + '.txt' || f.toLowerCase() === key.toLowerCase() + '.list') {
        out.files.push(path.join(outputDir, f));
      }
    }
  }

  const roles = voiceRoles();
  if (roles[key]) out.role = roles[key];

  return out;
}

function voiceAssetsSize(assets) {
  let bytes = 0;
  const walk = (p) => {
    try {
      const st = fs.lstatSync(p);
      if (st.isDirectory()) {
        for (const f of fs.readdirSync(p)) walk(path.join(p, f));
      } else {
        bytes += st.size;
      }
    } catch (err) { softFail(err) }
  };
  assets.files.forEach(walk);
  assets.dirs.forEach(walk);
  return bytes;
}


// 删除音色：连带训练数据一起删（不可恢复）

ipcMain.handle('refs', () => seedRefs());
ipcMain.handle('open-folder', () => shell.openPath(payloadRoot()));
ipcMain.handle('open-logs', () => shell.openPath(path.join(app.getPath('userData'), 'logs')));

ipcMain.handle('open-dir', (_e, { path: p }) => {
  try {
    if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) return { ok: false, error: '目录不存在' };
    shell.openPath(p);
    return { ok: true };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});
ipcMain.handle('voices:openDir', async () => {
  try {
    const dir = path.join(app.getPath('userData'), 'voices');
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) return { ok: false, error: err };
    return { ok: true, path: dir };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});
// 清理残留的翻唱中间目录（异常退出会留下 rvc_* 半成品）
function cleanupStaleRvcDirs(maxAgeHours = 2) {
  try {
    const out = path.join(payloadRoot(), 'output');
    if (!fs.existsSync(out)) return 0;
    const now = Date.now();
    let removed = 0;
    for (const name of fs.readdirSync(out)) {
      if (!/^rvc_/.test(name)) continue;
      const full = path.join(out, name);
      try {
        const st = fs.statSync(full);
        if (!st.isDirectory()) continue;
        if (now - st.mtimeMs > maxAgeHours * 3600 * 1000) {
          fs.rmSync(full, { recursive: true, force: true });
          removed += 1;
        }
      } catch (_) {}
    }
    if (removed) log('清理残留中间目录：' + removed + ' 个');
    return removed;
  } catch (err) { softFail(err); return 0; }
}

// 系统通知（任务完成时提醒，最小化也能看到）
function notifyDone(title, body) {
  try {
    const { Notification } = require('electron');
    if (!Notification.isSupported()) return;
    const n = new Notification({ title, body, silent: false });
    n.on('click', () => { try { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } catch (_) {} });
    n.show();
  } catch (_) {}
}

function coverLogPath() {
  const dir = path.join(payloadRoot(), 'output');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, '翻唱日志.log');
}
function coverLog(msg) {
  try {
    const d = new Date();
    const ts = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
      + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
    fs.appendFileSync(coverLogPath(), '[' + ts + '] ' + String(msg) + '\r\n', 'utf8');
  } catch (_) {}
}

ipcMain.handle('open-cover-log', async () => {
  try {
    const p = coverLogPath();
    if (!fs.existsSync(p)) fs.writeFileSync(p, '', 'utf8');
    const err = await shell.openPath(p);
    return { ok: !err, error: err || '', path: p };
  } catch (err) { return { ok: false, error: err.message }; }
});

// 成品后处理：人声加强 / 去噪（fast=不用分离，strong=分离后重混）
ipcMain.handle('cover-boost', async (_e, opts) => {
  try {
    const src = String((opts && opts.path) || '');
    const mode = String((opts && opts.mode) || 'fast');
    if (!src || !fs.existsSync(src)) return { ok: false, error: '找不到文件' };
    const payload = payloadRoot();
    const ff = path.join(payload, 'runtime', 'ffmpeg.exe');
    const outDir = coverOutputDir();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const base = path.basename(src).replace(/\.[^.]+$/, '');
    const say = (stage, extra) => send('cover:boost', Object.assign({ stage }, extra || {}));

    if (mode === 'fast') {
      say('boost');
      const out = path.join(outDir, base + '_去噪加强_' + stamp + '.wav');
      const filt = 'afftdn=nr=12:nf=-28,highpass=f=70,'
        + 'equalizer=f=250:t=q:w=1:g=-2,'
        + 'equalizer=f=1200:t=q:w=1.2:g=2.5,'
        + 'equalizer=f=2600:t=q:w=1.2:g=3.5,'
        + 'equalizer=f=6000:t=q:w=1.5:g=1.5,'
        + 'alimiter=limit=0.97:level=false,loudnorm=I=-15:TP=-1.5:LRA=11';
      const r = await runProc(ff, ['-y', '-v', 'error', '-i', src, '-af', filt, '-ar', '48000', '-ac', '2', out], {});
      if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: '处理失败：' + (r.err || '').slice(-200) };
      coverLog('后处理(快速)：' + path.basename(out));
      notifyDone('处理完成', path.basename(out));
      return { ok: true, path: out, mode };
    }

    // strong：分离 → 测电平 → 配平（人声比伴奏高 4dB）→ 混音
    say('separating');
    const work = path.join(payload, 'output', 'boost_' + stamp);
    fs.mkdirSync(work, { recursive: true });
    const sepScript = pyScript('uvr_separate.py');
    const rt = pythonRuntime(payload);
    const env = Object.assign({}, process.env, {
      PATH: path.join(payload, 'runtime') + ';' + process.env.PATH,
      PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
      PYTHONPATH: rt.useBase ? payload + ';' + rt.site : payload
    });
    const sep = await new Promise((resolve) => {
      const p = spawn(rt.exe, ['-u', sepScript, '--input', src, '--outdir', work, '--payload', payload, '--ffmpeg', ff, '--model', 'HP2_all_vocals', '--device', 'cpu'], { env, windowsHide: true });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', (code) => resolve({ code, out }));
    });
    const m = [...String(sep.out).matchAll(/\{"type": "done"[^}]*\}/g)].map((x) => { try { return JSON.parse(x[0]); } catch (_) { return null; } }).filter(Boolean).pop();
    if (!m || !fs.existsSync(m.vocal) || !fs.existsSync(m.inst)) return { ok: false, error: '分离失败：' + String(sep.out).slice(-200) };

    say('mixing');
    const lufs = async (file) => {
      const r = await runProc(ff, ['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-'], {});
      const txt = (r.out || '') + (r.err || '');
      const hits = [...txt.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)].map((x) => Number(x[1]));
      return hits.length ? hits[hits.length - 1] : null;
    };
    const lv = await lufs(m.vocal);
    const li = await lufs(m.inst);
    let gv = 1.0;
    let gi = 1.0;
    if (lv !== null && li !== null) {
      const delta = (lv + 4) - li;           // 把伴奏压到人声下方 4dB
      gi = Math.pow(10, Math.max(-18, Math.min(12, -delta)) / 20);
    } else { gv = 3.4; gi = 0.8; }
    const out = path.join(outDir, base + '_人声加强_' + stamp + '.wav');
    const filt = `[0:a]afftdn=nr=14:nf=-26,highpass=f=80,adeclick=w=55:o=90,volume=${gv.toFixed(3)},aresample=48000[v];`
      + `[1:a]volume=${gi.toFixed(3)},aresample=48000[i];`
      + '[v][i]amix=inputs=2:normalize=0:duration=shortest:dropout_transition=2,loudnorm=I=-15:TP=-1.5:LRA=11,alimiter=limit=0.97';
    const mx = await runProc(ff, ['-y', '-v', 'error', '-i', m.vocal, '-i', m.inst, '-filter_complex', filt, '-ar', '48000', '-ac', '2', out], {});
    fs.rmSync(work, { recursive: true, force: true });
    if (mx.code !== 0 || !fs.existsSync(out)) return { ok: false, error: '混音失败' };
    coverLog('后处理(强力)：人声 ' + (lv || 0).toFixed(1) + ' LUFS / 伴奏 ' + (li || 0).toFixed(1) + ' LUFS → 伴奏x' + gi.toFixed(2) + ' → ' + path.basename(out));
    notifyDone('处理完成', path.basename(out));
    return { ok: true, path: out, mode };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('cover-history', () => {
  const cfg = readConfig();
  return { ok: true, history: Array.isArray(cfg.coverHistory) ? cfg.coverHistory : [], last: cfg.coverLast || null };
});

// 最终成品统一输出到一个目录：默认 D:\织声成品（可用 config.outputDir / WEAVE_OUTPUT_DIR 覆盖，D 盘不可用时回退到旧 Switch Output）
function coverOutputDir() {
  const root = app.isPackaged ? path.dirname(app.getPath('exe')) : path.join(__dirname, '..');
  let custom = '';
  try { custom = String((readConfig() || {}).outputDir || process.env.WEAVE_OUTPUT_DIR || '').trim(); } catch (_) {}
  const cands = [];
  if (custom) cands.push(custom);
  cands.push('D:\\织声成品');
  cands.push(path.join(root, 'Switch Output'));
  for (const dir of cands) {
    try {
      if (!dir) continue;
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.wv-write-test');
      fs.writeFileSync(probe, '1');
      fs.unlinkSync(probe);
      return dir;
    } catch (_) {}
  }
  const fallback = path.join(root, 'Switch Output');
  try { fs.mkdirSync(fallback, { recursive: true }); } catch (_) {}
  return fallback;
}

ipcMain.handle('cover-outputs', () => {
  try {
    const dir = coverOutputDir();
    const files = fs.readdirSync(dir)
      .filter((f) => /\.(wav|mp3)$/i.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        const st = fs.statSync(full);
        return { name: f, path: full, sizeMB: +(st.size / 1048576).toFixed(1), mtime: st.mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    return { ok: true, dir, files };
  } catch (err) { return { ok: false, error: err.message, files: [] }; }
});

ipcMain.handle('cover-delete', async (_e, payload) => {
  try {
    const dir = coverOutputDir();
    const target = path.join(dir, path.basename(String(payload && payload.path || '')));
    if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('open-cover-output', async () => {
  const dir = coverOutputDir();
  try {
    const err = await shell.openPath(dir);
    return { ok: !err, error: err || '' };
  } catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('open-output', async () => {
  const dir = coverOutputDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) { log('打开输出目录失败: ' + err); return { ok: false, error: err }; }
    return { ok: true, path: dir };
  } catch (e) {
    log('打开输出目录异常: ' + e);
    return { ok: false, error: String(e.message || e) };
  }
});

ipcMain.handle('pick-payload', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择运行时包（payload.7z）', properties: ['openFile'],
    filters: [{ name: '运行时包', extensions: ['7z', '001'] }]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false };
  setPhase('installing');
  try {
    await extractPayload(r.filePaths[0], payloadRoot());
    writeConfig({ payloadArchive: r.filePaths[0] });
    await boot();
    return { ok: true };
  } catch (err) {
    setPhase('error', { error: String(err.message || err) });
    return { ok: false };
  }
});

ipcMain.handle('download-models', async () => {
  try {
    await ensureModels(payloadRoot(), {
      onPhase: (p) => send('phase', p),
      onProgress: (p) => send('download-progress', p),
      onLog: (l) => log(l)
    });
    await boot();
    return { ok: true };
  } catch (err) {
    setPhase('error', { error: String(err.message || err) });
    return { ok: false };
  }
});

// 导入 txt / md 文本（音频书用）

// 选音频文件（翻唱用）
ipcMain.handle('pick-audio', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择歌曲',
    properties: ['openFile'],
    filters: [
      { name: '音频', extensions: ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'wma'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  const p = r.filePaths[0];
  let sizeMB = 0;
  try { sizeMB = +(fs.statSync(p).size / 1048576).toFixed(1); } catch (err) { softFail(err) }
  return { ok: true, path: p, name: path.basename(p), sizeMB };
});

ipcMain.handle('import-ref', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择参考音频（3~10 秒）', properties: ['openFile'],
    filters: [{ name: '音频', extensions: ['wav', 'mp3', 'flac', 'm4a', 'ogg'] }]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false };
  const src = r.filePaths[0];
  const name = path.basename(src, path.extname(src));
  const dst = path.join(refsDir(), name + path.extname(src));
  fs.mkdirSync(refsDir(), { recursive: true });
  fs.copyFileSync(src, dst);
  const list = readRefs();
  const item = { name, path: dst, text: '' };
  list.unshift(item);
  writeRefs(list);
  return { ok: true, item };
});

ipcMain.handle('update-ref-text', (_e, { path: p, text }) => {
  const list = readRefs().map((r) => (r.path === p ? Object.assign({}, r, { text }) : r));
  writeRefs(list);
  return true;
});

async function setVoice(sovits, gpt) {
  try {
    const m = /([^/\\\\]+?)_e\\d+_s\\d+\\.pth$/i.exec(String(sovits || '')) || /([^/\\\\]+?)\\.pth$/i.exec(String(sovits || ''));
    if (m) writeConfig({ currentVoice: m[1].toLowerCase() });
  } catch (err) { softFail(err) }
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: apiPort, path: p, timeout: 60000 }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => resolve({ code: res.statusCode, body: Buffer.concat(c).toString('utf8') }));
    }).on('error', reject);
  });
  try {
    if (gpt) {
      const r = await get('/set_gpt_weights?weights_path=' + encodeURIComponent(gpt));
      if (r.code !== 200) throw new Error(r.body.slice(0, 200));
    }
    if (sovits) {
      const r = await get('/set_sovits_weights?weights_path=' + encodeURIComponent(sovits));
      if (r.code !== 200) throw new Error(r.body.slice(0, 200));
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

ipcMain.handle('select-voice', async (_e, { sovits, gpt }) => {
  const m = /([^/\\\\]+?)_e\\d+_s\\d+\\.pth$/i.exec(String(sovits || '')) || /([^/\\\\]+?)\\.pth$/i.exec(String(sovits || ''));
  if (m) writeConfig({ currentVoice: m[1].toLowerCase() });
  return setVoice(sovits, gpt);
});

ipcMain.handle('tts', async (_e, opts) => {
  const t0 = Date.now();
  try {
    const body = {
      text: opts.text,
      text_lang: opts.textLang || 'zh',
      ref_audio_path: opts.refPath,
      prompt_text: opts.refText || '',
      prompt_lang: opts.promptLang || 'zh',
      top_k: opts.topK ?? 15,
      top_p: opts.topP ?? 1,
      temperature: opts.temperature ?? 1,
      text_split_method: opts.splitMethod || 'cut0',
      batch_size: 1,
      speed_factor: opts.speed ?? 1,
      seed: opts.seed ?? -1,
      media_type: 'wav',
      repetition_penalty: 1.35,
      sample_steps: opts.sampleSteps ?? 8,
      parallel_infer: true,
      use_flash_attention: false
    };
    // 模型对个别句子会吐静音：换 seed → 保守参数 → 按逗号拆句
    const robust = await synthRobust(body, opts.text);
    const buf = autoGain(robust.buf);
    if (!buf) throw new Error('这段反复合成都没声音，换个说法或再点一次');
    const outDir = path.join(payloadRoot(), 'output');
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, outputName(String(opts.text || '')));
    fs.writeFileSync(file, buf);
    return {
      ok: true, base64: buf.toString('base64'), path: file,
      bytes: buf.length, elapsed: ((Date.now() - t0) / 1000).toFixed(1)
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('read-audio', (_e, { path: p }) => {
  try {
    return { ok: true, base64: fs.readFileSync(p).toString('base64') };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('trim-ref', async (_e, { src, start, end, name, save }) => {
  try {
    const ff = path.join(payloadRoot(), 'runtime', 'ffmpeg.exe');
    if (!fs.existsSync(ff)) throw new Error('缺少 ffmpeg');
    const dur = Math.max(0.3, end - start);
    let out;
    if (save) {
      const safe = String(name || 'ref').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
      fs.mkdirSync(refsDir(), { recursive: true });
      // 不覆盖已有文件，更不覆盖源文件
      const base = path.join(refsDir(), `${safe}_${dur.toFixed(1)}s`);
      let candidate = `${base}.wav`;
      let n = 2;
      while (fs.existsSync(candidate) || path.resolve(candidate) === path.resolve(String(src || ''))) {
        candidate = `${base}-${n}.wav`;
        n += 1;
        if (n > 99) break;
      }
      out = candidate;
    } else {
      out = path.join(app.getPath('temp'), `gso-preview-${Date.now()}.wav`);
    }
    await new Promise((resolve, reject) => {
      const p = spawn(ff, ['-y', '-v', 'error', '-ss', String(start), '-t', String(dur),
        '-i', src, '-ac', '1', '-ar', '32000', out], { windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-300) || 'ffmpeg 失败'))));
    });
    if (save) {
      const list = readRefs();
      const item = { name: path.basename(out, '.wav'), path: out, text: '' };
      list.unshift(item);
      writeRefs(list);
      return { ok: true, item, base64: fs.readFileSync(out).toString('base64') };
    }
    return { ok: true, base64: fs.readFileSync(out).toString('base64') };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// 输出文件命名：<文本前 12 字>_<MMdd-HHmm>.wav，重名自动加序号
function stampShort(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function outputName(text) {
  const clean = String(text || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '')
    .replace(/[，。！？、；：""''（）《》…—]/g, '')
    .slice(0, 12) || '合成';
  const base = `${clean}_${stampShort()}`;
  const dir = path.join(payloadRoot(), 'output');
  let name = base + '.wav';
  let i = 2;
  while (fs.existsSync(path.join(dir, name))) {
    name = `${base}-${i}.wav`;
    i += 1;
  }
  return name;
}

// ---------- 参考音频管理 ----------

const wavDurCache = new Map();
function wavSeconds(file, sizeHint) {
  try {
    const size = sizeHint === undefined ? fs.statSync(file).size : sizeHint;
    const key = file + ':' + size;
    const hit = wavDurCache.get(key);
    if (hit !== undefined) return hit;
    const fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(36);
    try {
      fs.readSync(fd, head, 0, 36, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (head.toString('ascii', 0, 4) !== 'RIFF') {
      wavDurCache.set(key, 0);
      return 0;
    }
    const channels = head.readUInt16LE(22) || 1;
    const rate = head.readUInt32LE(24) || 32000;
    const bits = head.readUInt16LE(34) || 16;
    const dur = Math.max(0, size - 44) / (rate * channels * (bits / 8));
    if (wavDurCache.size > 3000) wavDurCache.clear();
    wavDurCache.set(key, dur);
    return dur;
  } catch (_) {
    return 0;
  }
}
function safeBase(name) {
  return String(name || 'ref')
    .replace(/_clip(?:_.*)?$/i, '')
    .replace(/\.wav$/i, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 40);
}

ipcMain.handle('refs:delete', (_e, { path: p }) => {
  try {
    const list = readRefs().filter((r) => r.path !== p);
    writeRefs(list);
    try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch (err) { softFail(err) }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// 去重 + 规范命名：参考01-4.7s.wav / 参考02-5.9s.wav …
ipcMain.handle('refs:tidy', () => {
  try {
    const before = readRefs().length;
    const list = normalizeRefs(readRefs());
    return { ok: true, list, total: before, kept: list.length };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// ---------- 模型 / 生成记录 ----------





// ---------- 批量合成 ----------

let batchCancel = false;
let lastBatchDir = '';

function wavDuration(buf) {
  // 32 kHz / 16-bit / mono PCM，头部约 44 字节
  return Math.max(0, (buf.length - 44)) / (32000 * 2);
}

// 有些训练轮次的模型输出电平过低：峰值低于 0.08 时拉到 0.85，避免听不见
function autoGain(buf) {
  try {
    if (!buf || buf.length < 1000) return buf;
    let peak = 0;
    for (let i = 44; i + 1 < buf.length; i += 2) {
      const v = Math.abs(buf.readInt16LE(i));
      if (v > peak) peak = v;
    }
    if (peak === 0 || peak >= 0.08 * 32768) return buf;
    const k = (0.85 * 32768) / peak;
    const out = Buffer.from(buf);
    for (let i = 44; i + 1 < out.length; i += 2) {
      const v = Math.round(out.readInt16LE(i) * k);
      out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i);
    }
    return out;
  } catch (_) {
    return buf;
  }
}
function wavRms(buf) {
  if (buf.length < 1000) return 0;
  let sum = 0;
  let n = 0;
  // 跳过 44 字节头，按 int16 采样统计
  for (let i = 44; i + 1 < buf.length; i += 2) {
    const v = buf.readInt16LE(i) / 32768;
    sum += v * v;
    n += 1;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

// 拼接多段 wav（同格式：32k 单声道 16bit）
function concatWavBuffers(list) {
  const bufs = list.filter((b) => b && b.length > 44);
  if (!bufs.length) return null;
  if (bufs.length === 1) return bufs[0];
  const head = bufs[0];
  const rate = head.readUInt32LE(24);
  const channels = head.readUInt16LE(22);
  const bits = head.readUInt16LE(34);
  const body = Buffer.concat(bufs.map((b) => b.subarray(44)));
  const out = Buffer.alloc(44 + body.length);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + body.length, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * channels * (bits / 8), 28);
  out.writeUInt16LE(channels * (bits / 8), 32);
  out.writeUInt16LE(bits, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(body.length, 40);
  body.copy(out, 44);
  return out;
}

function splitClauses(text) {
  const parts = String(text)
    .replace(/\s+/g, '')
    .split(/(?<=[，,、；;：:])/)
    .map((s) => s.trim())
    .filter(Boolean);
  // 太短的碎片并到前一段，避免合成出半截语气
  const merged = [];
  for (const p of parts) {
    if (merged.length && merged[merged.length - 1].length < 6) merged[merged.length - 1] += p;
    else merged.push(p);
  }
  return merged;
}

/**
 * 稳一点的合成：正常参数 → 保守参数 → 按逗号拆句分别合成再拼
 * 返回 { buf, attempts, split }
 */
async function synthRobust(body, text) {
  const attempts = [];
  const ok = (b) => b && b.length >= 2000 && wavRms(b) >= 0.003;
  for (const seed of [body.seed ?? -1, 666, 2024, 1234]) {
    try {
      const got = await postTts(Object.assign({}, body, { seed }));
      attempts.push(seed);
      if (ok(got)) return { buf: got, attempts, split: 0 };
    } catch (_) { attempts.push(seed); }
  }
  // 保守参数：步数更高、温度更低、重复惩罚更小
  const stable = Object.assign({}, body, {
    top_k: 12, top_p: 0.9, temperature: 0.8,
    repetition_penalty: 1.2, sample_steps: 16
  });
  for (const seed of [777, 4321]) {
    try {
      const got = await postTts(Object.assign({}, stable, { seed }));
      attempts.push(seed);
      if (ok(got)) return { buf: got, attempts, split: 0 };
    } catch (_) { attempts.push(seed); }
  }
  // 拆句兜底
  const clauses = splitClauses(text);
  if (clauses.length > 1) {
    const parts = [];
    for (const clause of clauses) {
      let got = null;
      for (const seed of [-1, 666, 2024]) {
        try {
          const b = await postTts(Object.assign({}, body, { text: clause, seed }));
          attempts.push(seed);
          if (ok(b)) { got = b; break; }
        } catch (_) { attempts.push(seed); }
      }
      if (got) parts.push(got);
    }
    const merged = concatWavBuffers(parts);
    if (ok(merged)) return { buf: merged, attempts, split: clauses.length };
  }
  return { buf: null, attempts, split: 0 };
}

async function synthOne(opts) {
  const body = {
    text: opts.text,
    text_lang: 'zh',
    ref_audio_path: opts.refPath,
    prompt_text: opts.refText || '',
    prompt_lang: 'zh',
    top_k: opts.topK ?? 15,
    top_p: opts.topP ?? 1,
    temperature: opts.temperature ?? 1,
    text_split_method: 'cut0',
    batch_size: 1,
    speed_factor: opts.speed ?? 1,
    seed: opts.seed ?? -1,
    media_type: 'wav',
    repetition_penalty: 1.35,
    sample_steps: opts.sampleSteps ?? 8,
    parallel_infer: true,
    use_flash_attention: false
  };
  return postTts(body);
}

ipcMain.handle('batch-cancel', () => { batchCancel = true; return true; });

ipcMain.handle('batch-run', async (_e, opts) => {
  batchCancel = false;
  const items = opts.items || [];
  const dir = path.join(payloadRoot(), 'output', 'batch_' + stampShort());
  fs.mkdirSync(dir, { recursive: true });
  const results = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const idx = item.index != null ? item.index : i;
    if (batchCancel) {
      send('batch:item', { index: idx, status: 'canceled' });
      break;
    }
    send('batch:item', { index: idx, status: 'running' });
    const t0 = Date.now();
    let ok = false;
    let lastErr = '';
    // 单句失败：换 seed → 保守参数 → 拆句（与单句合成同一套兜底）
    const baseBody = {
      text: item.text,
      text_lang: 'zh',
      ref_audio_path: opts.refPath,
      prompt_text: opts.refText || '',
      prompt_lang: 'zh',
      top_k: opts.topK ?? 15,
      top_p: opts.topP ?? 1,
      temperature: opts.temperature ?? 1,
      text_split_method: 'cut0',
      batch_size: 1,
      speed_factor: opts.speed ?? 1,
      seed: -1,
      media_type: 'wav',
      repetition_penalty: 1.35,
      sample_steps: opts.sampleSteps ?? 8,
      parallel_infer: true,
      use_flash_attention: false
    };
    const robust = await synthRobust(baseBody, item.text);
    const buf = autoGain(robust.buf);
    if (buf) {
      const label = String(item.text || '')
        .replace(/[\s\u3000]+/g, '')
        .replace(/[\\/:*?"<>|\r\n\t，。！？、；：""''（）《》…—]/g, '')
        .slice(0, 12) || 'audio';
      const file = path.join(dir, String(idx + 1).padStart(3, '0') + '_' + label + '.wav');
      fs.writeFileSync(file, buf);
      const rec = { index: idx, ok: true, path: file, bytes: buf.length, dur: wavDuration(buf), elapsed: ((Date.now() - t0) / 1000).toFixed(1) };
      results.push(rec);
      send('batch:item', Object.assign({ status: 'done' }, rec));
      ok = true;
    } else {
      lastErr = '反复合成都没声音（可换个说法）';
    }
    if (!ok) {
      results.push({ index: i, ok: false, error: lastErr });
      send('batch:item', { index: i, status: 'failed', error: lastErr });
    }
  }

  lastBatchDir = dir;
  const allOk = results.filter((r) => r.ok).length;
  send('batch:done', { dir, ok: allOk, total: items.length });
  return { ok: true, dir, results };
});

ipcMain.handle('batch-export', async (_e, { dir }) => {
  try {
    const z = sevenZip();
    const zipPath = dir.replace(/[\\/]$/, '') + '.zip';
    await new Promise((resolve, reject) => {
      const p = spawn(z, ['a', '-tzip', '-r', zipPath, '*'], { cwd: dir, windowsHide: true });
      let err = '';
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-200)))));
    });
    shell.showItemInFolder(zipPath);
    return { ok: true, path: zipPath };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// ---------- 训练流水线 ----------

let trainProc = null;
let trainCanceled = false;

function asciiJson(obj) {
  // 训练脚本用默认编码读配置（cp936），非 ASCII 必须转义
  return JSON.stringify(obj).replace(/[^\x20-\x7E]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function yamlStr(s) {
  const esc = String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/[^\x20-\x7E]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return '"' + esc + '"';
}

function runPy(args, env, onLine, opts) {
  return new Promise((resolve) => {
    const root = payloadRoot();
    const rt = pythonRuntime(root);
    const py = rt.exe;
    const e = Object.assign({}, process.env, {
      PATH: path.join(root, 'runtime') + ';' + process.env.PATH,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      NLTK_DATA: path.join(root, 'runtime', 'nltk_data'),
      OPEN_JTALK_DICT_DIR: path.join(process.env.LOCALAPPDATA || root, 'GPT-SoVITS', 'open_jtalk_dic_utf_8-1.11')
    }, env || {});
    // 工具脚本要能 import tools.* / text.*：把 payload 根和目标脚本目录都放进 PYTHONPATH
    const extra = opts && opts.pyPath ? ';' + opts.pyPath : '';
    e.PYTHONPATH = rt.useBase ? (root + ';' + rt.site + extra) : (root + extra);
    const cwd = (opts && opts.cwd) || root;
    const p = spawn(py, args, { cwd, env: e, windowsHide: true });
    trainProc = p;
    let out = '';
    const handle = (d) => {
      const text = String(d);
      out += text;
      if (out.length > 20000) out = out.slice(-12000);
      text.split(/\r?\n/).filter(Boolean).slice(-4).forEach((l) => onLine && onLine(l));
    };
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', handle);
    p.stderr.on('data', handle);
    p.on('error', (err) => { trainProc = null; resolve({ code: -1, out: String(err) }); });
    p.on('exit', (code) => { trainProc = null; resolve({ code, out }); });
  });
}


ipcMain.handle('train:list-audio', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: '选择训练素材（文件夹里放 wav/mp3/flac）',
    properties: ['openDirectory']
  });
  if (r.canceled || !r.filePaths.length) return { ok: false };
  const dir = r.filePaths[0];
  const exts = new Set(['.wav', '.mp3', '.flac', '.m4a', '.ogg', '.aac', '.opus', '.oga', '.wma', '.aif', '.aiff', '.ape', '.mka', '.mp4', '.webm', '.m4b']);
  let files = [];
  try {
    // 递归扫描（最多 5 层子目录），和体检脚本的收集范围保持一致；全民K歌等下载目录常带子文件夹
    const walk = (d, depth) => {
      let names = [];
      try { names = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of names) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) {
          if (depth < 5 && !ent.name.startsWith('.') && !/^\$/.test(ent.name)) walk(full, depth + 1);
        } else if (ent.isFile() && exts.has(path.extname(ent.name).toLowerCase())) {
          files.push(path.relative(dir, full));
        }
      }
    };
    walk(dir, 0);
    files.sort();
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
  return { ok: true, dir, count: files.length, files: files.slice(0, 50) };
});

// 训练素材体检：librosa 分析时长 / 有声占比 / 噪声 / 音量 / 音域 / 稳定度 / 总分
ipcMain.handle('train:profile', async (_e, payload) => {
  try {
    const dir = String((payload && payload.dir) || '');
    if (!dir || !fs.existsSync(dir)) return { ok: false, error: '素材目录不存在' };
    const root = payloadRoot();
    const rt = pythonRuntime(root);
    const script = pyScript('dataset_profile.py');
    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
      PYTHONPATH: rt.useBase ? root + ';' + rt.site : root
    });
    const r = await new Promise((resolve) => {
      const ff = path.join(root, 'runtime', 'ffmpeg.exe');
      const pyArgs = ['-u', script, '--input', dir, '--max-files', '80', '--max-seconds', '180'];
      if (fs.existsSync(ff)) pyArgs.push('--ffmpeg', ff);
      const p = spawn(rt.exe, pyArgs, { env, windowsHide: true });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', (e) => resolve({ code: -1, out, err: err + String((e && e.message) || e) }));
      p.on('close', (code) => resolve({ code, out, err }));
    });
    const lines = String(r.out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try { return JSON.parse(lines[i]); } catch (_) {}
    }
    return { ok: false, error: String(r.err || '体检失败').slice(-200) || '体检失败' };
  } catch (err) { return { ok: false, error: String(err.message || err) }; }
});




// ---------- 自动更新 ----------

function sendUpdater() {
  send('updater', updaterState);
}

function initUpdater() {
  if (!autoUpdater || !app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => { updaterState = { status: 'checking', percent: 0 }; sendUpdater(); });
  autoUpdater.on('update-available', (info) => {
    updaterState = { status: 'available', percent: 0, version: info.version };
    sendUpdater();
  });
  autoUpdater.on('update-not-available', () => { updaterState = { status: 'latest', percent: 0 }; sendUpdater(); });
  autoUpdater.on('download-progress', (p) => {
    updaterState = { status: 'downloading', percent: Math.round(p.percent) };
    sendUpdater();
  });
  autoUpdater.on('update-downloaded', (info) => {
    updaterState = { status: 'downloaded', percent: 100, version: info.version };
    sendUpdater();
    if (mainWindow && !mainWindow.isDestroyed()) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        buttons: ['立刻重启更新', '稍后'],
        defaultId: 0,
        cancelId: 1,
        title: '发现新版本',
        message: '织声 ' + info.version + ' 已下载完成，重启即可生效。'
      }).then((r) => { if (r.response === 0) autoUpdater.quitAndInstall(); });
    }
  });
  autoUpdater.on('error', (err) => {
    updaterState = { status: 'error', percent: 0, error: String(err.message || err) };
    sendUpdater();
  });

  setTimeout(() => {
    autoUpdater.checkForUpdates().catch((err) => {
      updaterState = { status: 'error', percent: 0, error: String(err.message || err) };
      sendUpdater();
    });
  }, 8000);
}

ipcMain.handle('updater:state', () => updaterState);
ipcMain.handle('updater:check', async () => {
  if (!autoUpdater || !app.isPackaged) return { ok: false, error: '开发环境不支持自动更新' };
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});
ipcMain.handle('updater:install', () => {
  if (autoUpdater) autoUpdater.quitAndInstall();
  return true;
});

// ---------- window ----------

// ---------- 音频书 ----------
const book = require('./book')({ app, payloadRoot, log, send, synthOne, setVoice, synthRobust });
book.register(ipcMain);

// ---------- 翻唱（RVC） ----------
let rvcProc = null;

function rvcCandidates() {
  const list = [];
  if (process.env.RVC_ROOT) list.push(process.env.RVC_ROOT);
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'config.json'), 'utf8'));
    if (cfg.rvcRoot) list.push(cfg.rvcRoot);
  } catch (err) { softFail(err) }
  list.push(path.join(path.dirname(app.getPath('exe')), 'rvc'));
  list.push('E:\\01-项目开发\\RVC');
  return list;
}

function rvcRoot() {
  for (const p of rvcCandidates()) {
    if (!p) continue;
    // 自带 .venv（手动安装）或由本程序安装（.weavevoice-rvc.json 标记）
    if (fs.existsSync(path.join(p, '.venv', 'Scripts', 'python.exe'))
      || fs.existsSync(path.join(p, '.weavevoice-rvc.json'))) return p;
  }
  return '';
}

// ---------- 补丁热更新（自建服务器 / 任意静态托管）----------
// 服务器目录放两个文件：
//   latest.json  {"version":"1.0.1","build":2,"asar":"app.asar","sha256":"...","size":13000000,"notes":"..."}
//   app.asar     新版本的程序包（就是 resources\app.asar）
const DEFAULT_PATCH_URL = 'http://47.116.205.108';

function patchBase() {
  const cfg = readConfig();
  return String((cfg && cfg.patchUrl) || process.env.GSO_PATCH_BASE || DEFAULT_PATCH_URL).replace(/\/+$/, '');
}

function httpGetText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const follow = (u, depth) => {
      const lib = u.startsWith('https:') ? require('https') : require('http');
      const req = lib.get(u, { headers: { 'User-Agent': 'WeaveVoice' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 6) {
          res.resume();
          return follow(new URL(res.headers.location, u).toString(), depth + 1);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve(body));
      });
      req.on('error', reject);
      if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('超时')));
    };
    follow(url, 0);
  });
}

async function patchCheck() {
  const base = patchBase();
  if (!base) return { ok: false, error: '没有配置更新服务器地址（设置里填写 patchUrl）' };
  try {
    const raw = (await httpGetText(base + '/latest.json', 8000)).replace(/^\uFEFF/, '');
    const info = JSON.parse(raw);
    const cfg = readConfig();
    const cur = app.getVersion();
    const curBuild = Number((cfg && cfg.patchBuild) || 0);
    const hp = String(info.version || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
    const cp = String(cur || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
    let vcmp = 0;
    for (let i = 0; i < 3; i += 1) {
      const a = hp[i] || 0; const b = cp[i] || 0;
      if (a !== b) { vcmp = a > b ? 1 : -1; break; }
    }
    const newer = vcmp > 0 || (vcmp === 0 && Number(info.build || 0) > curBuild);
    return { ok: true, current: cur, build: curBuild, remote: info, newer };
  } catch (err) {
    return { ok: false, error: '检查失败：' + err.message };
  }
}

ipcMain.handle('config:get', () => readConfig());
ipcMain.handle('config:set', (_e, patch) => { try { writeConfig(patch || {}); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; } });

ipcMain.handle('patch:check', () => patchCheck());

ipcMain.handle('patch:restart', () => { applyPendingPatchSync(); app.relaunch(); setTimeout(() => app.exit(0), 300); return { ok: true }; });

// ---------- 启动时自动检查并在退出时自动应用 ----------
let pendingPatch = null; // { info, zip }

async function autoPatchCheck() {
  if (!app.isPackaged) return; // 开发环境（electron .）不自动打补丁，避免覆盖源码/污染 electron 目录
  const base = patchBase();
  if (!base) return;
  const cfg = readConfig();
  if (cfg.autoUpdate === false) return;
  try {
    const r = await patchCheck();
    if (!r.ok || !r.newer) return;
    const info = r.remote;
    if (cfg.skipPatch && String(cfg.skipPatch) === String(info.version)) { log('已跳过版本 ' + info.version); return; }
    const zipPath = path.join(app.getPath('temp'), 'wv-auto-' + (info.build || Date.now()) + '.zip');
    send('patch:progress', { stage: 'auto-download', percent: 0, info });
    await httpsDownload(base + '/' + String(info.zip || 'app.zip'), zipPath, (got, total) => {
      if (total) send('patch:progress', { stage: 'auto-download', percent: Math.round((got / total) * 100), info });
    });
    if (info.sha256) {
      const got = require('crypto').createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
      if (got.toLowerCase() !== String(info.sha256).toLowerCase()) {
        fs.rmSync(zipPath, { force: true });
        throw new Error('校验失败');
      }
    }
    pendingPatch = { info, zip: zipPath };
    send('patch:pending', { version: info.version, build: info.build, notes: info.notes || '' });
    log('新版本已下载完成（' + info.version + '），退出后自动应用');
  } catch (err) {
    log('自动更新检查失败：' + err.message);
  }
}

function applyPendingPatchSync() {
  log('[patch] 退出检查：pending=' + (pendingPatch ? pendingPatch.zip : '无') + ' 存在=' + (pendingPatch ? fs.existsSync(pendingPatch.zip) : false));
  if (!pendingPatch || !fs.existsSync(pendingPatch.zip)) return false;
  const appDir = path.join(process.resourcesPath, 'app');
  const stage = path.join(app.getPath('temp'), 'wv-auto-stage');
  try {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    const r = require('child_process').spawnSync(sevenZip(), ['x', '-y', '-o' + stage, pendingPatch.zip], { windowsHide: true });
    if (r.status !== 0) { log('[patch] 解压失败 status=' + r.status); return false; }
    const walk = (src, dst) => {
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dst, name);
        if (fs.statSync(s).isDirectory()) { fs.mkdirSync(d, { recursive: true }); walk(s, d); }
        else { try { fs.copyFileSync(s, d); } catch (err) { softFail(err); } }
      }
    };
    let okN = 0; let badN = 0;
    const _copy = fs.copyFileSync;
    walk(stage, appDir);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(pendingPatch.zip, { force: true });
    writeConfig({ patchBuild: Number(pendingPatch.info.build) || 0, patchVersion: String(pendingPatch.info.version || '') });
    log('退出时已应用新版本 ' + (pendingPatch.info.version || ''));
    return true;
  } catch (err) {
    softFail(err);
    return false;
  }
}

ipcMain.handle('patch:apply', async (_e, info) => {
  const base = patchBase();
  if (!base) return { ok: false, error: '没有配置更新服务器地址' };
  const zipName = String((info && (info.zip || info.asar)) || 'app.zip');
  const url = base + '/' + zipName;
  const appDir = path.join(process.resourcesPath, 'app');
  const tmpZip = path.join(app.getPath('temp'), 'wv-patch-app.zip');
  try {
    send('patch:progress', { stage: 'download', percent: 0 });
    await httpsDownload(url, tmpZip, (got, total) => {
      if (total) send('patch:progress', { stage: 'download', percent: Math.round((got / total) * 100) });
    });
    if (info && info.sha256) {
      const got = require('crypto').createHash('sha256').update(fs.readFileSync(tmpZip)).digest('hex');
      if (got.toLowerCase() !== String(info.sha256).toLowerCase()) {
        fs.rmSync(tmpZip, { force: true });
        throw new Error('校验失败，文件可能不完整');
      }
    }
    send('patch:progress', { stage: 'ready', percent: 100 });
    writeConfig({ patchBuild: Number(info && info.build) || 0, patchVersion: String((info && info.version) || '') });

    // 直接就地覆盖 resources\app（asar:false 打包，文件不被长期占用），然后重启
    send('patch:progress', { stage: 'extract', percent: 100 });
    const z = sevenZip();
    const stage = path.join(app.getPath('temp'), 'wv-app-stage');
    fs.rmSync(stage, { recursive: true, force: true });
    fs.mkdirSync(stage, { recursive: true });
    const rx = await new Promise((resolve) => {
      const pr = spawn(z, ['x', '-y', '-o' + stage, tmpZip], { windowsHide: true });
      let out = '';
      pr.stdout.on('data', (d) => { out += d; });
      pr.stderr.on('data', (d) => { out += d; });
      pr.on('close', (code) => resolve({ code, out }));
    });
    if (rx.code !== 0) throw new Error('解压失败：' + rx.out.slice(-200));

    let copied = 0;
    let locked = 0;
    const walk = (src, dst) => {
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        const d = path.join(dst, name);
        const st = fs.statSync(s);
        if (st.isDirectory()) {
          fs.mkdirSync(d, { recursive: true });
          walk(s, d);
        } else {
          try { fs.copyFileSync(s, d); copied += 1; } catch (err) { locked += 1; softFail(err); }
        }
      }
    };
    let okN = 0; let badN = 0;
    const _copy = fs.copyFileSync;
    walk(stage, appDir);
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(tmpZip, { force: true });
    log('补丁已写入：' + copied + ' 个文件' + (locked ? '（' + locked + ' 个被占用，未替换）' : ''));

    app.relaunch();
    setTimeout(() => app.exit(0), 800);
    return { ok: true, restarting: true, copied, locked };
  } catch (err) {
    send('patch:progress', { stage: 'failed', error: err.message });
    return { ok: false, error: err.message };
  }
});
const RVC_BUNDLE_MIRRORS = [
  'http://47.116.205.108/rvc-lite-train.zip',   // 带训练组件（48k 底模）
  'http://47.116.205.108/rvc-lite.zip',
  'https://github.com/DAKEZZ52/weavevoice/releases/download/weavevoice-v1.0.0/rvc-lite.zip',
  'https://gh-proxy.com/https://github.com/DAKEZZ52/weavevoice/releases/download/weavevoice-v1.0.0/rvc-lite.zip'
];
const RVC_BUNDLE_URL = process.env.GSO_RVC_BUNDLE || RVC_BUNDLE_MIRRORS[0];

function httpsDownload(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const part = dest + '.part';
    let start = 0;
    try { if (fs.existsSync(part)) { const st = fs.statSync(part); if (st.size > 0) start = st.size; } } catch (_) {}
    const follow = (u, depth) => {
      const lib = u.startsWith('https:') ? require('https') : require('http');
      const headers = { 'User-Agent': 'WeaveVoice' };
      if (start > 0) headers.Range = 'bytes=' + start + '-';
      const req = lib.get(u, { headers }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && depth < 6) {
          res.resume();
          return follow(new URL(res.headers.location, u).toString(), depth + 1);
        }
        if (res.statusCode === 416) {
          res.resume();
          try { fs.unlinkSync(part); } catch (_) {}
          start = 0;
          return follow(u, depth);
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
        if (res.statusCode === 200) { start = 0; try { if (fs.existsSync(part)) fs.unlinkSync(part); } catch (_) {} }
        const total = Number(res.headers['content-length'] || 0) + (res.statusCode === 206 ? start : 0);
        // 磁盘空间预检：下载 + 解压约需 2.2 倍体积
        try {
          const disk = require('./models').checkDisk(path.dirname(dest), Math.round(total * 2.2));
          if (total > 0 && !disk.ok) {
            res.resume();
            return reject(new Error('磁盘空间不足：需要约 ' + (disk.need / 1073741824).toFixed(1) + ' GB，可用 ' + (disk.free / 1073741824).toFixed(1) + ' GB'));
          }
        } catch (_) {}
        let got = 0;
        const out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
        res.on('data', (d) => {
          got += d.length;
          if (onProgress) onProgress(start + got, total);
        });
        res.on('error', (e) => { try { out.end(); } catch (_) {} reject(e); });
        res.pipe(out);
        out.on('finish', () => out.close(() => {
          try {
            const full = start + got;
            if (res.complete === false) return reject(new Error('连接中断（保留 .part 可续传）'));
            if (total > 0 && full !== total) return reject(new Error('下载不完整：' + full + '/' + total));
            fs.renameSync(part, dest);
            resolve(dest);
          } catch (e) { reject(e); }
        }));
        out.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(60000, () => { req.destroy(new Error('下载超时')); });
    };
    follow(url, 0);
  });
}

// ---------- 训练包 / 音色目录 ----------
function packRootDir() { return path.join(payloadRoot(), 'training'); }
function packInstalled() { try { return fs.existsSync(path.join(packRootDir(), '.pack.json')); } catch (_) { return false; } }
function trainingRvcRoot() {
  if (!packInstalled()) return '';
  const dir = packRootDir();
  for (const c of [path.join(dir, 'rvc'), path.join(dir, 'RVC'), dir]) {
    try { if (fs.existsSync(path.join(c, 'infer')) && fs.existsSync(path.join(c, 'train'))) return c; } catch (_) {}
  }
  return '';
}
function contentvecOnnxPath(voiceMeta) {
  const cands = [];
  try { if (readConfig && readConfig().slimOnnx) cands.push(path.join(payloadRoot(), 'onnx', 'contentvec-768.int8.onnx')); } catch (_) {}
  if (voiceMeta && voiceMeta.contentvec_onnx) cands.push(voiceMeta.contentvec_onnx);
  if (process.env.WEAVEVOICE_CONTENTVEC_ONNX) cands.push(process.env.WEAVEVOICE_CONTENTVEC_ONNX);
  cands.push(path.join(payloadRoot(), 'onnx', 'contentvec-768.onnx'), path.join(payloadRoot(), 'onnx', 'contentvec-256.onnx'),
    path.join(payloadRoot(), 'models', 'onnx', 'contentvec-768.onnx'), path.join(__dirname, '..', 'assets', 'onnx', 'contentvec-768.onnx'));
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return '';
}
let packMod = null, voicesMod = null, sharedModelsMod = null;

try { packMod = require('./pack')({ ipcMain, app, fs, path, spawn, send, log, payloadRoot, dialog, mainWindow, readConfig, writeConfig }); } catch (err) { softFail(err); }
try { voicesMod = require('./voices')({ ipcMain, app, fs, path, spawn, payloadRoot, pythonRuntime, pyScript, rvcRoot, dialog, coverOutputDir, log, mainWindow: () => mainWindow, trainingRvcRoot }); } catch (err) { softFail(err); }
try { sharedModelsMod = require('./sharedModels')({ ipcMain, app, payloadRoot, fs, path, send, log, readConfig, writeConfig, dialog, mainWindow: () => mainWindow, mainWindowFn: () => mainWindow }); } catch (err) { softFail(err); }

let rvcTrainMod = null;
try {
  rvcTrainMod = require('./rvctrain')({
    ipcMain, send, rvcRoot, payloadRoot, pythonRuntime, fs, path, log, app, coverLog, coverOutputDir, notifyDone,
    isGpuBusy: () => !!(rvcProc || trainProc || (singMod && singMod.isBusy && singMod.isBusy())),
    trainingRvcRoot, packInstalled, voices: voicesMod
  });
} catch (err) { softFail(err) }

// ---------- K歌（导入 / 分离 / RVC 转换 / 混音导出 / 缓存） ----------
let singMod = null;
try {
  singMod = require('./sing')({
    ipcMain, send, rvcRoot, payloadRoot, pythonRuntime, pyScript, asciiIndexPath, fs, path, log, app, dialog, shell,
    coverLog, coverOutputDir, notifyDone, readConfig, writeConfig,
    mainWindow: () => mainWindow,
    packInstalled,
    // 6GB 显存：UVR / RVC / GPT-SoVITS 串行，有别的任务在跑就拒绝
    isGpuBusy: () => !!(rvcProc || trainProc || (rvcTrainMod && rvcTrainMod.isBusy && rvcTrainMod.isBusy())),
    // K歌转换前暂停 TTS 服务释放显存，结束后恢复
    pauseTts: async () => {
      if (apiProc && apiProc.exitCode === null) {
        try { killApi(); } catch (err) { softFail(err) }
        await new Promise((res) => setTimeout(res, 2500));
      }
    },
    resumeTts: async () => { try { await boot(); } catch (err) { softFail(err) } }
  });
} catch (err) { softFail(err); }

// ---------- 舞台跟唱：目标 F0 / 录音 / 评分 / 历史 / 导出 ----------
try {
  require('./singmic')({ ipcMain, app, fs, path, spawn, payloadRoot, pythonRuntime, pyScript, coverOutputDir, log, rvcRoot, sing: singMod });
} catch (err) { softFail(err); }

// ---------- 项目资产 / 版本 / 任务队列 ----------
try {
  require('./projects')({ ipcMain, app, fs, path, spawn, send, log, coverOutputDir, payloadRoot, pythonRuntime, pyScript, sing: singMod });
} catch (err) { softFail(err); }

// ---------- 音频输入输出设置（音频后端/设备/ASIO 探测） ----------
try {
  require('./audio')({ ipcMain, app, fs, path, spawn, payloadRoot, pythonRuntime, pyScript, send, log });
} catch (err) { softFail(err); }

ipcMain.handle('rvc:import', async (_e, opts) => {
  const root = rvcRoot();
  if (!root) return { ok: false, error: '还没有安装 RVC，请先点「下载并安装 RVC」' };
  const wdir = path.join(root, 'assets', 'weights');
  const idir = path.join(root, 'assets', 'indices');
  fs.mkdirSync(wdir, { recursive: true });
  fs.mkdirSync(idir, { recursive: true });
  let files = (opts && opts.paths) || [];
  if (!files.length) {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: '选择 RVC 模型（.pth 和 .index 可以一起选）',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'RVC 模型', extensions: ['pth', 'index'] },
        { name: '全部文件', extensions: ['*'] }
      ]
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
    files = r.filePaths;
  }
  const imported = [];
  for (const src of files) {
    if (!fs.existsSync(src)) continue;
    const ext = path.extname(src).toLowerCase();
    const dstDir = ext === '.index' ? idir : wdir;
    const dst = path.join(dstDir, path.basename(src));
    try { fs.copyFileSync(src, dst); imported.push(path.basename(src)); } catch (err) { softFail(err) }
    // 只选了 .pth 时，把同目录里名字匹配的 .index 一起带上
    if (ext === '.pth') {
      const base = path.parse(src).name;
      try {
        const sibs = fs.readdirSync(path.dirname(src)).filter((f) => /\.index$/i.test(f) && f.toLowerCase().includes(base.toLowerCase()));
        for (const s of sibs) {
          fs.copyFileSync(path.join(path.dirname(src), s), path.join(idir, s));
          if (!imported.includes(s)) imported.push(s);
        }
      } catch (err) { softFail(err) }
    }
  }
  log('导入 RVC 模型：' + imported.join(', '));
  return { ok: true, imported };
});

ipcMain.handle('rvc:install', async (_e, opts) => {
  const payload = payloadRoot();
  const target = opts && opts.target ? String(opts.target) : path.join(path.dirname(app.getPath('exe')), 'rvc');
  let localZip = String((opts && opts.localPath) || '');
  if (!localZip && opts && opts.pickFile) {
    const pick = await dialog.showOpenDialog(mainWindow, {
      title: '选择离线包 rvc-lite-train.zip 或 rvc-lite.zip',
      properties: ['openFile'],
      filters: [{ name: 'RVC 离线包', extensions: ['zip'] }]
    });
    if (pick.canceled || !pick.filePaths.length) return { ok: false, canceled: true };
    localZip = pick.filePaths[0];
  }
  const url = String((opts && opts.url) || RVC_BUNDLE_URL);
  const say = (stage, extra) => send('rvc:install', Object.assign({ stage }, extra || {}));
  try {
    fs.mkdirSync(target, { recursive: true });
    let zip = localZip;
    if (!zip) {
      zip = path.join(app.getPath('temp'), 'rvc-lite.zip');
      say('download', { percent: 0 });
      const mirrors = process.env.GSO_RVC_BUNDLE ? [process.env.GSO_RVC_BUNDLE] : RVC_BUNDLE_MIRRORS;
      let lastErr = null;
      for (const u of mirrors) {
        try {
          await httpsDownload(u, zip, (got, total) => {
            if (total) say('download', { percent: Math.round((got / total) * 100), got, total });
          });
          // 校验：opts.sha256 或同目录 SHA256SUMS；都不存在时下载函数已核对文件大小
          let expect = String((opts && opts.sha256) || '').toLowerCase();
          if (!expect) {
            try {
              const mdl = require('./models');
              let dirU = '';
              try { dirU = new URL(u).toString().replace(/[^/]+$/, ''); } catch (_) { dirU = u.replace(/[^/]+$/, ''); }
              const rS = await mdl.fetchText(dirU + 'SHA256SUMS', 5000);
              if (rS.ok) {
                const map = mdl.parseSums(rS.text);
                const base = path.basename((() => { try { return new URL(u).pathname; } catch (_) { return u; } })());
                if (map[base]) expect = map[base];
              }
            } catch (_) {}
          }
          if (expect) {
            const gotHash = await require('./models').sha256File(zip);
            if (gotHash !== expect) { try { fs.unlinkSync(zip); } catch (_) {} throw new Error('SHA256 校验失败'); }
            log('RVC 包 SHA256 校验通过');
          }
          lastErr = null;
          break;
        } catch (e) { lastErr = e; log('RVC 包下载失败，切换备用源：' + u); }
      }
      if (lastErr) throw lastErr;
    }
    say('extract', { percent: 100 });
    const z = sevenZip();
    const rx = await new Promise((resolve) => {
      const pr = spawn(z, ['x', '-y', '-o' + target, zip], { windowsHide: true });
      let out = '';
      pr.stdout.on('data', (d) => { out += d; });
      pr.stderr.on('data', (d) => { out += d; });
      pr.on('close', (code) => resolve({ code, out }));
    });
    if (rx.code !== 0) throw new Error('解压失败：' + rx.out.slice(-200));
    if (!fs.existsSync(path.join(target, 'train', 'preprocess.py')) || !fs.existsSync(path.join(target, 'assets'))) {
      throw new Error('解压校验失败：RVC 包缺少 train/preprocess.py 或 assets 目录（压缩包可能损坏，请重试或换源）');
    }

    say('deps');
    const py = pythonRuntime(payload);
    const libDir = path.join(target, '.pylibs');
    fs.mkdirSync(libDir, { recursive: true });
    const wheels = fs.readdirSync(path.join(target, 'wheels')).filter((f) => f.endsWith('.whl'))
      .map((f) => path.join(target, 'wheels', f));
    const pyEnv = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
    if (py.useBase) pyEnv.PYTHONPATH = py.site;
    const pip = await new Promise((resolve) => {
      const pr = spawn(py.exe, ['-m', 'pip', 'install', '--no-deps', '--no-warn-script-location', '--target', libDir, ...wheels], { env: pyEnv, windowsHide: true });
      let out = '';
      pr.stdout.on('data', (d) => { out += d; });
      pr.stderr.on('data', (d) => { out += d; });
      pr.on('close', (code) => resolve({ code, out }));
    });
    if (pip.code !== 0) throw new Error('依赖安装失败：' + pip.out.slice(-300));

    fs.writeFileSync(path.join(target, '.weavevoice-rvc.json'), JSON.stringify({
      installedAt: new Date().toISOString(), python: py.exe, payloadSite: py.site, libs: libDir, version: 1
    }, null, 2), 'utf8');
    writeConfig({ rvcRoot: target });
    say('done');
    log('RVC 安装完成：' + target);
    return { ok: true, root: target };
  } catch (err) {
    say('failed', { error: err.message });
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('rvc:delete', (_e, { path: weightPath }) => {
  try {
    const rroot = rvcRoot();
    if (!rroot) return { ok: false, error: '没有找到 RVC 安装' };
    const wdir = path.join(rroot, 'assets', 'weights');
    const idir = path.join(rroot, 'assets', 'indices');
    const full = path.resolve(String(weightPath || ''));
    if (!full.toLowerCase().startsWith(path.resolve(wdir).toLowerCase())) {
      return { ok: false, error: '只能删除 assets/weights 里的模型' };
    }
    if (!fs.existsSync(full)) return { ok: false, error: '模型文件不存在' };
    const file = path.basename(full);
    const base = file.replace(/_e\d+_s\d+\.pth$/i, '').replace(/\.pth$/i, '');
    const deleted = [];
    let bytes = 0;
    const del = (p) => {
      try {
        const st = fs.statSync(p);
        fs.rmSync(p, { force: true });
        bytes += st.size;
        deleted.push(path.basename(p));
      } catch (err) { softFail(err) }
    };
    del(full);
    if (fs.existsSync(idir)) {
      for (const f of fs.readdirSync(idir)) {
        if (!f.toLowerCase().endsWith('.index')) continue;
        if (f.toLowerCase().startsWith(base.toLowerCase())) del(path.join(idir, f));
      }
    }
    return { ok: true, deleted, freedMB: +(bytes / 1048576).toFixed(1), base };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

ipcMain.handle('rvc:prune', () => {
  try {
    const root = rvcRoot();
    if (!root) return { ok: false, error: '没有找到 RVC 安装' };
    const wdir = path.join(root, 'assets', 'weights');
    if (!fs.existsSync(wdir)) return { ok: false, error: '没有 weights 目录' };
    const epochRe = /_e\d+_s\d+\.pth$/i;
    const groups = new Map();
    for (const f of fs.readdirSync(wdir)) {
      if (!f.endsWith('.pth')) continue;
      const st = fs.statSync(path.join(wdir, f));
      const base = f.replace(epochRe, '');
      const isEpoch = epochRe.test(f);
      if (!groups.has(base)) groups.set(base, []);
      groups.get(base).push({ f, mtime: st.mtimeMs, size: st.size, isEpoch });
    }
    let deleted = 0;
    let freed = 0;
    for (const [base, list] of groups) {
      const epoch = list.filter((x) => x.isEpoch).sort((a, b) => b.mtime - a.mtime);
      // 每个音色只留最新的一个检查点，其余删除（正式模型不动）
      for (const item of epoch.slice(1)) {
        try {
          fs.unlinkSync(path.join(wdir, item.f));
          deleted += 1;
          freed += item.size;
        } catch (err) { softFail(err) }
      }
    }
    return { ok: true, deleted, freedMB: +(freed / 1048576).toFixed(1) };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
});

// 变调建议：分析所选歌曲的中位音高，给出 ±12 半音建议
ipcMain.handle('pitch-hint', async (_e, payload) => {
  try {
    const file = String(payload && payload.path || '');
    if (!file || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
    const payload2 = payloadRoot();
    const rt = pythonRuntime(payload2);
    const script = pyScript('pitch_hint.py');
    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
      PYTHONPATH: rt.useBase ? payload2 + ';' + rt.site : payload2
    });
    // 可选：目标音色参考音频（payload.ref 文件/目录），或按模型名从训练目录 logs/<音色>/0_gt_wavs 取参考样本
    const args = ['-u', script, '--input', file];
    let ref = String((payload && payload.ref) || '');
    if (!ref && payload && payload.model) {
      const root = rvcRoot();
      const base = String(payload.model).replace(/_e\d+_s\d+\.pth$/i, '').replace(/\.pth$/i, '');
      if (root && base) {
        const cand = path.join(root, 'logs', base, '0_gt_wavs');
        if (fs.existsSync(cand)) ref = cand;
      }
    }
    if (ref) args.push('--ref', ref);
    const r = await new Promise((resolve) => {
      const p = spawn(rt.exe, args, { env, windowsHide: true });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('close', (code) => resolve({ code, out, err }));
    });
    const line = String(r.out || '').trim().split(/\r?\n/).pop() || '';
    try { return JSON.parse(line); } catch (_) { return { ok: false, error: (r.err || '').slice(-200) || '分析失败' }; }
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('rvc:info', () => {
  const root = rvcRoot();
  const voices = (() => { try { return voicesMod ? voicesMod.list() : []; } catch (_) { return []; } })();
  const trainingReady = !!(packMod && packMod.isInstalled());
  if (!root && !voices.length) {
    return {
      ok: true, root: '', models: [], indices: [], voices: [],
      baseOnly: !trainingReady, pthSkipped: 0,
      hint: '还没有音色：请导入自己的 ONNX 音色（model.onnx + 可选 index.index），可在翻唱页点「导入」或到「设置 → 音色目录 → 导入已有模型…」'
    };
  }
  const models = [];
  let pthSkipped = 0;
  const wdir = root ? path.join(root, 'assets', 'weights') : '';
  if (!trainingReady && wdir && fs.existsSync(wdir)) {
    try { pthSkipped += fs.readdirSync(wdir).filter((f) => f.endsWith('.pth')).length; } catch (_) {}
  }
  // 基础包（未安装训练包）只认 model.onnx：.pth 需要训练包导出 ONNX 后再用
  if (trainingReady && wdir && fs.existsSync(wdir)) {
    for (const f of fs.readdirSync(wdir)) {
      if (!f.endsWith('.pth')) continue;
      const full = path.join(wdir, f);
      const st = fs.statSync(full);
      const base = f.replace(/\.[^.]+$/, '');
      const idir = path.join(root, 'assets', 'indices');
      let indexPath = '';
      try { if (fs.existsSync(idir)) { const hit = fs.readdirSync(idir).find((x) => x.endsWith('.index') && x.toLowerCase().includes(base.toLowerCase())); if (hit) indexPath = path.join(idir, hit); } } catch (_) {}
      models.push({ name: f, path: full, sizeMB: +(st.size / 1048576).toFixed(1), mtime: st.mtimeMs, engine: 'pth', hasIndex: !!indexPath, indexPath });
    }
  }
  const idx = [];
  if (root) {
    const idir = path.join(root, 'assets', 'indices');
    if (fs.existsSync(idir)) {
      for (const f of fs.readdirSync(idir)) {
        if (f.endsWith('.index')) idx.push({ name: f, path: path.join(idir, f) });
      }
    }
  }
  // 音色目录（voices）：导入/训练/导出 ONNX 的模型与索引
  for (const v of voices) {
    try {
      if (!trainingReady && v.engine !== 'onnx') { pthSkipped += 1; continue; }
      const st = fs.statSync(v.model);
      models.push({
        name: v.name + (v.engine === 'onnx' ? '.onnx' : '.pth'), path: v.model, sizeMB: +(st.size / 1048576).toFixed(1),
        mtime: st.mtimeMs, engine: v.engine, voiceId: v.id, hasIndex: !!v.hasIndex, indexPath: v.index || '',
        sr: v.sampleRate || 0, dim: v.dim || 0, version: v.version || ''
      });
      if (v.hasIndex && v.index) idx.push({ name: v.id + '_index.index', path: v.index, voiceId: v.id });
    } catch (_) {}
  }
  models.sort((a, b) => b.mtime - a.mtime); // 最新的模型排最前
  let hint = (!trainingReady && pthSkipped > 0)
    ? ('基础包只支持 model.onnx：检测到 ' + pthSkipped + ' 个 .pth 模型，请安装训练包后用「导出 ONNX」转换（设置 → 音色目录 → 导出 ONNX）')
    : '';
  if (!hint && !models.length) hint = '还没有音色：请导入自己的 ONNX 音色（model.onnx + 可选 index.index），可在翻唱页点「导入」或到「设置 → 音色目录 → 导入已有模型…」';
  return { ok: true, root, models, indices: idx, voices: trainingReady ? voices : voices.filter((v) => v.engine === 'onnx'), baseOnly: !trainingReady, pthSkipped, hint };
});

// 定位打包后的 python 脚本（兼容 asar / 非 asar 两种打包）
function pyScript(name) {
  const cands = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'app', 'electron', 'py', name),
        path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'py', name)
      ]
    : [path.join(__dirname, 'py', name)];
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
  return cands[0];
}

function runProc(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, Object.assign({ windowsHide: true }, opts || {}));
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; if (opts && opts.onLine) String(d).split(/\r?\n/).filter(Boolean).forEach(opts.onLine); });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

// faiss 的 C 层打不开含中文的路径，索引统一复制到纯 ASCII 的临时目录
function asciiIndexPath(indexPath) {
  const dir = path.join(app.getPath('temp'), 'weavevoice-rvc');
  fs.mkdirSync(dir, { recursive: true });
  const dst = path.join(dir, 'index.idx');
  try {
    if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(indexPath).size) {
      fs.copyFileSync(indexPath, dst);
    }
    return dst;
  } catch (_) {
    return '';
  }
}

ipcMain.handle('rvc:cancel', () => {
  if (rvcProc) {
    try { spawn('taskkill', ['/PID', String(rvcProc.pid), '/T', '/F'], { windowsHide: true }); } catch (err) { softFail(err) }
    rvcProc = null;
  }
  return { ok: true };
});

// ---------- 测声：音域与音色分析 ----------
// RVC 推理补 index_k 支持（幂等）：通过环境变量 RVC_INDEX_K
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
ipcMain.handle('rvc:convert', async (_e, opts) => {
  if (rvcProc) return { ok: false, error: '正在处理中，请先停止' };
  if (singMod && singMod.isBusy()) return { ok: false, error: 'K歌任务正在运行，请等它结束再翻唱' };
  const isOnnx = /\.onnx$/i.test(String(opts.model || ''));
  if (!isOnnx && !(packMod && packMod.isInstalled())) {
    return { ok: false, error: '基础包只支持 model.onnx：请安装训练包后用「导出 ONNX」把该 .pth 音色转换为 ONNX（设置 → 音色目录 → 导出 ONNX）' };
  }
  const root = rvcRoot();
  if (!root && !isOnnx) return { ok: false, error: '没有找到 RVC 安装' };
  const input = String(opts.input || '');
  coverLog('=== 开始转换 === 输入=' + input + ' 模型=' + String(opts.model || '') + ' 索引=' + (opts.index ? '有' : '无') + ' indexRate=' + opts.indexRate + ' protect=' + opts.protect + ' pitch=' + opts.pitch + ' balance=' + opts.balance + ' autoMix=' + opts.autoMix + ' separate=' + opts.separate);
  writeConfig({ coverLast: { input, model: String(opts.model || ''), index: String(opts.index || ''), indexRate: Number(opts.indexRate), protect: Number(opts.protect), indexK: Number(opts.indexK) || 8, pitch: Number(opts.pitch) || 0, balance: Number(opts.balance), autoMix: opts.autoMix !== false, separate: opts.separate !== false } });
  if (!fs.existsSync(input)) { coverLog('输入文件不存在，终止'); return { ok: false, error: '输入文件不存在' }; }

  const payload = payloadRoot();
  const py = pythonRuntime(payload);
  const rvcLocal = fs.existsSync(path.join(root, '.weavevoice-rvc.json'));
  const rvcPy = rvcLocal ? py.exe : path.join(root, '.venv', 'Scripts', 'python.exe');
  const ff = path.join(payload, 'runtime', 'ffmpeg.exe');
    const outDir = coverOutputDir();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const work = path.join(payload, 'output', 'rvc_' + stamp); // 中间文件放 payload\output，成品才进 Switch Output
  fs.mkdirSync(work, { recursive: true });
  const baseName = path.basename(input).replace(/\.[^.]+$/, '').slice(0, 30);

  const send2 = (stage, extra) => send('rvc:progress', Object.assign({ stage }, extra || {}));

  try {
    let vocal = input;
    let inst = '';
    if (opts.separate !== false) {
      send2('separating');
      coverLog('阶段：分离人声/伴奏 开始');
      const sepStart = Date.now();
      log('翻唱：开始分离 ' + path.basename(input));
      const sepScript = pyScript('uvr_separate.py');
      const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' });
      if (py.useBase) env.PYTHONPATH = py.site;
      const r = await runProc(py.exe, ['-u', sepScript, '--input', input, '--outdir', work,
        '--payload', payload, '--ffmpeg', ff, '--model', opts.sepModel || 'HP2_all_vocals', '--device', 'cpu'], { env });
      let done = null;
      for (const line of r.out.split(/\r?\n/)) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const o = JSON.parse(line);
          if (o.type === 'done') done = o;
          if (o.type === 'error') throw new Error(o.message);
        } catch (err) { softFail(err) }
      }
      if (!done) {
        const why = String(r.out || '').slice(-200) || String(r.err || '').slice(-200);
        log('翻唱：人声分离失败，降级为不分离：' + why);
        coverLog('阶段：分离失败，降级为不分离（直接用原曲）');
        vocal = input;
        inst = '';
      } else {
        log('翻唱：分离完成 ' + Math.round((Date.now() - sepStart) / 1000) + 's code=' + r.code);
        vocal = done.vocal;
        inst = done.inst;
      }
    }

    send2('loading-model');
    coverLog('阶段：加载模型');
    // 释放显存：暂停 TTS 服务
    try { killApi(); } catch (err) { softFail(err) }
    await new Promise((res) => setTimeout(res, 2500));

    const conv = path.join(work, 'converted_vocal.wav');
    let idxPath = String(opts.index || '');
    if (!idxPath) { const sib = path.join(path.dirname(String(opts.model || '')), 'index.index'); try { if (fs.existsSync(sib)) idxPath = sib; } catch (_) {} }
    const indexK = Math.max(1, Math.min(64, Number(opts.indexK) || 8));
    let convCmd, convArgs, convOpts;
    if (isOnnx) {
      // ---- 基础包 ONNX 推理（不依赖 torch）----
      const cv = contentvecOnnxPath(null);
      if (!cv) throw new Error('缺少 ContentVec ONNX（基础包需要 payload/onnx/contentvec-768.onnx）');
      let onnxModel2 = String(opts.model);
      let cfgF0 = {};
      try { cfgF0 = readConfig() || {}; if (cfgF0.slimOnnx) { const si = onnxModel2.replace(/\.onnx$/i, '.int8.onnx'); if (fs.existsSync(si)) onnxModel2 = si; } } catch (_) {}
      const f0MethodO = String(cfgF0.onnxF0 || process.env.WEAVEVOICE_ONNX_F0 || 'harvest') === 'dio' ? 'dio' : 'harvest';
      const envO = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        PATH: path.join(payload, 'runtime') + ';' + process.env.PATH, PYTHONPATH: py.useBase ? py.site : ''
      });
      convArgs = ['-u', pyScript('rvc_onnx.py'), '--model-onnx', onnxModel2, '--contentvec-onnx', cv,
        '--input', vocal, '--output', conv, '--f0-method', f0MethodO,
        '--pitch', String(Number(opts.pitch) || 0), '--protect', String(Number(opts.protect) || 0.33),
        '--index-rate', String(Number(opts.indexRate) || 0), '--index-k', String(indexK)];
      if (idxPath && fs.existsSync(idxPath)) { const ap = asciiIndexPath(idxPath); if (ap) convArgs.push('--index', ap); }
      convCmd = py.exe;
      convOpts = { env: envO, windowsHide: true };
    } else {
      ensureRvcIndexK(root);
      const idxArg = [];
      if (idxPath && fs.existsSync(idxPath)) {
        const ap = asciiIndexPath(idxPath);
        if (ap) idxArg.push('--index', ap, '--index-rate', String(Number(opts.indexRate) || 0.75));
      } else {
        idxArg.push('--index-rate', '0');
      }
      // 程序自装的 RVC 用的是 payload 里的 python（依赖在 payload\runtime\Lib\site-packages）
      const rvcPyPath = rvcLocal
        ? [root, py.useBase ? py.site : '', path.join(root, '.pylibs')].filter(Boolean).join(';')
        : root;
      const env2 = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1',
        RVC_CUDA_GRAPH: '0', RVC_INDEX_K: String(indexK), PYTHONPATH: rvcPyPath
      });
      convCmd = rvcPy;
      convArgs = ['-u', '-m', 'infer.cli', '--model', String(opts.model),
        '--input', vocal, '--output', conv, '--f0-method', 'rmvpe', '--protect', String(Number(opts.protect) || 0.33),
        '--pitch', String(Number(opts.pitch) || 0), '--format', 'wav', '--overwrite'].concat(idxArg);
      convOpts = { cwd: root, env: env2, windowsHide: true };
    }
    send2('converting');
    coverLog('阶段：转换音色 开始 → ' + path.basename(conv) + (isOnnx ? '（ONNX 基础引擎）' : ''));
    log('翻唱：开始转换 ' + path.basename(vocal));
    const proc = spawn(convCmd, convArgs, convOpts);
    rvcProc = proc;
    const res = await new Promise((resolve) => {
      let err = '';
      proc.stderr.on('data', (d) => { err += d; });
      proc.on('close', (code) => resolve({ code, err }));
    });
    rvcProc = null;
    log('翻唱：转换结束 code=' + res.code + ' 文件=' + (fs.existsSync(conv) ? '有' : '无'));
    coverLog('阶段：转换音色 结束 code=' + res.code + ' 输出=' + (fs.existsSync(conv) ? '有' : '无') + (res.err ? (' err=' + String(res.err).slice(-200)) : ''));
    if (res.code !== 0 || !fs.existsSync(conv)) throw new Error('转换失败: ' + (res.err || '').slice(-300));

    send2('mixing');
    let outFile = conv;
    if (inst) {
      const voiceTag = String(path.basename(String(opts.model || ''), '.pth') || 'vocal');
      outFile = path.join(outDir, `翻唱_${baseName}_${voiceTag}_${stamp}.wav`);
      // 人声 / 伴奏平衡：balance 0..100（越大越偏人声），默认 60 偏人声
      // 自动融合：先测两条轨的响度，把伴奏配到人声下方固定分贝，再用 balance 当"人声优先度"微调
      const bal = Math.max(0, Math.min(100, Number(opts.balance) >= 0 ? Number(opts.balance) : 60)) / 100;
      const lufsOf = async (file) => {
        try {
          const r = await runProc(ff, ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"], {});
          const txt = (r.out || "") + (r.err || "");
          const hits = [...txt.matchAll(/I:\s*(-?\d+(?:\.\d+)?)\s*LUFS/g)].map((m) => Number(m[1]));
          return hits.length ? hits[hits.length - 1] : null;
        } catch (_) { return null; }
      };
      let vocalGain = (0.9 + bal * 0.8).toFixed(3);
      let instGain = (1.30 - bal * 0.75).toFixed(3);
      let fused = false;
      if (opts.autoMix !== false) {
        const lv = await lufsOf(conv);
        const li = await lufsOf(inst);
        if (lv !== null && li !== null) {
          // balance 0 → 人声与伴奏同响度；balance 100 → 人声高 8 dB
          const offset = -2 + bal * 10;
          const delta = (li + offset) - lv;   // 要让伴奏落到人声下方 offset，需给伴奏的增益
          const gv = 1.0;
          const gi = Math.pow(10, Math.max(-14, Math.min(14, delta)) / 20);
          vocalGain = gv.toFixed(3);
          instGain = gi.toFixed(3);
          fused = true;
          log("翻唱：自动融合 人声 " + lv.toFixed(1) + " LUFS / 伴奏 " + li.toFixed(1) + " LUFS → 伴奏增益 x" + instGain + "（目标人声高 " + offset.toFixed(1) + " dB）");
        }
      }
      if (!fused) log("翻唱：混音平衡 vocal=" + vocalGain + " inst=" + instGain);
      const filt = `[0:a]volume=${vocalGain},aresample=48000[v];[1:a]volume=${instGain},aresample=48000[i];[v][i]amix=inputs=2:normalize=0:duration=shortest:dropout_transition=2,alimiter=limit=0.97`;
log('翻唱：混音平衡 vocal=' + vocalGain + ' inst=' + instGain);
      coverLog('阶段：混音 人声x' + vocalGain + ' 伴奏x' + instGain + (fused ? '（自动融合）' : ''));
      const m = await runProc(ff, ['-y', '-v', 'error', '-i', conv, '-i', inst, '-filter_complex', filt, '-ar', '44100', '-ac', '2', outFile], {});
      if (m.code !== 0) throw new Error('混音失败');
    } else {
      outFile = path.join(outDir, `翻唱_${baseName}_${stamp}_干声.wav`);
      fs.copyFileSync(conv, outFile);
    }

    // 打分：源人声 vs 转换人声，告诉用户这首歌和音色搭不搭
    send2('scoring');
    let score = null;
    try {
      const scoreScript = pyScript('rvc_score.py');
      const envS = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
      if (py.useBase) envS.PYTHONPATH = py.site;
      const sr = await runProc(py.exe, ['-u', scoreScript, vocal, conv], { env: envS });
      for (const line of sr.out.split(/\r?\n/)) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try { const o = JSON.parse(s); if (o.ok) score = o; } catch (err) { softFail(err) }
      }
    } catch (err) { softFail(err) }

    try { await boot(); } catch (err) { softFail(err) }
    // 只保留成品：按设置删掉本次的中间目录（人声/伴奏/转换中间文件）
    try {
      const cfg = readConfig();
      if (cfg.cleanTemp && work && fs.existsSync(work)) {
        fs.rmSync(work, { recursive: true, force: true });
        log('翻唱：已清理中间文件 ' + path.basename(work));
      }
    } catch (err) { softFail(err) }
    coverLog('完成 成品=' + outFile + ' 用时统计见上');
    notifyDone('翻唱完成', path.basename(outFile));
    try {
      const cfgH = readConfig();
      const hist = Array.isArray(cfgH.coverHistory) ? cfgH.coverHistory : [];
      hist.unshift({ time: new Date().toISOString(), path: outFile, name: path.basename(outFile) });
      writeConfig({ coverHistory: hist.slice(0, 50) });
    } catch (err) { softFail(err) }
    send2('done', { path: outFile, score });
    return { ok: true, path: outFile, dir: work, vocal, inst, score };
  } catch (err) {
    try { await boot(); } catch (err) { softFail(err) }
    log('翻唱失败：' + String(err.message || err));
    coverLog('失败：' + String(err.message || err));
    notifyDone('翻唱失败', String(err.message || err).slice(0, 80));
    return { ok: false, error: String(err.message || err) };
  }
});

// ---------- 悬浮歌词窗口（置顶无边框透明小窗） ----------
let floatWin = null;
let floatLocked = false;
let floatBoundsTimer = null;

function floatStatus() { return { open: !!(floatWin && !floatWin.isDestroyed()), locked: floatLocked }; }
function sendFloatStatus() {
  const st = floatStatus();
  try { send('float:status', st); } catch (_) {}
  try { if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('float:status', st); } catch (_) {}
}

function createFloatWindow() {
  if (floatWin && !floatWin.isDestroyed()) { try { floatWin.show(); } catch (_) {} return floatWin; }
  const cfg = readConfig();
  const b = cfg.floatBounds || {};
  let x = typeof b.x === 'number' ? b.x : undefined;
  let y = typeof b.y === 'number' ? b.y : undefined;
  if (x === undefined || y === undefined) {
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      x = Math.round(wa.x + (wa.width - 460) / 2);
      y = Math.round(wa.y + wa.height - 160);
    } catch (_) {}
  }
  floatWin = new BrowserWindow({
    width: b.width || 460, height: b.height || 118, x, y,
    frame: false, transparent: true, hasShadow: false, resizable: false, movable: true,
    minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, alwaysOnTop: true,
    show: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  try { floatWin.setAlwaysOnTop(true, 'screen-saver'); } catch (_) {}
  floatWin.loadFile(path.join(__dirname, 'float.html'));
  floatWin.once('ready-to-show', () => { try { if (floatWin && !floatWin.isDestroyed()) floatWin.show(); } catch (_) {} });
  floatWin.on('moved', () => {
    if (floatBoundsTimer) clearTimeout(floatBoundsTimer);
    floatBoundsTimer = setTimeout(() => {
      try { if (floatWin && !floatWin.isDestroyed()) writeConfig({ floatBounds: floatWin.getBounds() }); } catch (_) {}
    }, 400);
  });
  floatWin.on('closed', () => { floatWin = null; floatLocked = false; sendFloatStatus(); });
  return floatWin;
}

ipcMain.handle('float:open', () => {
  createFloatWindow();
  floatLocked = false;
  try { floatWin.setIgnoreMouseEvents(false); } catch (_) {}
  sendFloatStatus();
  return Object.assign({ ok: true }, floatStatus());
});
ipcMain.handle('float:close', () => {
  try { if (floatWin && !floatWin.isDestroyed()) floatWin.destroy(); } catch (_) {}
  floatWin = null; floatLocked = false; sendFloatStatus();
  return { ok: true, open: false, locked: false };
});
ipcMain.handle('float:toggle', () => {
  if (floatWin && !floatWin.isDestroyed()) {
    try { floatWin.destroy(); } catch (_) {}
    floatWin = null; floatLocked = false; sendFloatStatus();
    return Object.assign({ ok: true }, floatStatus());
  }
  createFloatWindow();
  sendFloatStatus();
  return Object.assign({ ok: true }, floatStatus());
});
ipcMain.handle('float:state', () => floatStatus());
ipcMain.handle('float:setLock', (_e, payload) => {
  floatLocked = !!(payload && payload.locked);
  try { if (floatWin && !floatWin.isDestroyed()) floatWin.setIgnoreMouseEvents(floatLocked, { forward: true }); } catch (_) {}
  sendFloatStatus();
  return Object.assign({ ok: true }, floatStatus());
});
ipcMain.handle('float:update', (_e, payload) => {
  try { if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send('float:state', payload || {}); } catch (_) {}
  return true;
});

function createWindow() {
  const savedBounds = (() => { try { const c = readConfig(); return c.winBounds || null; } catch (_) { return null; } })();
  mainWindow = new BrowserWindow({
    width: (savedBounds && savedBounds.width) || 1024,
    height: (savedBounds && savedBounds.height) || 660,
    x: savedBounds && typeof savedBounds.x === 'number' ? savedBounds.x : undefined,
    y: savedBounds && typeof savedBounds.y === 'number' ? savedBounds.y : undefined,
    minWidth: 900, minHeight: 600,
    backgroundColor: '#14171c', show: false, autoHideMenuBar: true,
    title: '织声',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true
    }
  });

  if (DEV_URL) mainWindow.loadURL(DEV_URL);
  else if (process.env.GSO_SHOT_MODE) {
    const shotHash = 'mode=' + (process.env.GSO_SHOT_MODE === 'guide' ? 'settings' : process.env.GSO_SHOT_MODE) + (process.env.GSO_PROFILE_CLIP ? '&clip=' + encodeURIComponent(process.env.GSO_PROFILE_CLIP) : '');
mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { hash: shotHash });
  } else if (process.env.GSO_SHOT_TRAIN === '1') {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { hash: 'mode=train' });
  } else mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));

  mainWindow.once('ready-to-show', () => mainWindow.show());
  // 权限：只放行本应用窗口的麦克风（media-audio），其它一律拒绝
  try {
    const wc = mainWindow.webContents;
    const ses = wc.session;
    ses.setPermissionRequestHandler((contents, permission, callback, details) => {
      if (permission === 'media' && contents && contents.id === wc.id) {
        const types = (details && details.mediaTypes) || [];
        if (!types.length || (types.includes('audio') && !types.includes('video'))) { callback(true); return; }
      }
      callback(false);
    });
    ses.setPermissionCheckHandler((contents, permission) => {
      if (permission === 'media' && contents && contents.id === wc.id) return true;
      return false;
    });
  } catch (err) { softFail(err); }
  mainWindow.webContents.on('console-message', (_e, level, msg) => {
    if (process.env.GSO_SELFTEST === '1') console.log('[renderer]', msg);
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    try { if (floatWin && !floatWin.isDestroyed()) floatWin.destroy(); } catch (_) {}
    floatWin = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.whenReady().then(() => {
    initLogFile();
    logLine('app start ' + app.getVersion() + ' / ' + process.platform + ' / electron ' + process.versions.electron);
    // K歌本地媒体协议（wvmedia://）
    try { if (singMod) protocol.handle('wvmedia', (req) => singMod.handleMedia(req)); } catch (err) { softFail(err); }
    migrateUserData();
    createWindow();
    boot();
    initUpdater();
    setTimeout(() => { autoPatchCheck(); }, 8000);
    setTimeout(() => { cleanupStaleRvcDirs(2); }, 12000);
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

process.on('uncaughtException', (err) => {
  logLine('UNCAUGHT ' + (err && err.stack ? err.stack : String(err)));
});
process.on('unhandledRejection', (err) => {
  logLine('UNHANDLED ' + String(err && err.stack ? err.stack : err));
});

app.on('before-quit', () => { try { if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) writeConfig({ winBounds: mainWindow.getBounds() }); } catch (_) {} try { applyPendingPatchSync(); } catch (err) { softFail(err) } quitting = true; killApi(); if (trainProc && trainProc.exitCode === null) { try { spawn('taskkill', ['/PID', String(trainProc.pid), '/T', '/F'], { windowsHide: true }); } catch (err) { softFail(err) } } });
app.on('window-all-closed', () => { quitting = true; killApi(); app.quit(); });
