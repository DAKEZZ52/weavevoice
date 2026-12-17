'use strict';

// 音频输入输出设置：持久化（%APPDATA%\weavevoice\settings\audio.json）、设备探测（sounddevice/ASIO）、
// ASIO duplex 引擎进程管理。系统设备（WASAPI 共享）的选择/播放/采集在渲染进程用 WebAudio 完成。
module.exports = function setupAudio(ctx) {
  const { ipcMain, app, fs, path, spawn, payloadRoot, pythonRuntime, pyScript, send, log } = ctx;

  const DEFAULTS = {
    backend: 'system',          // system | asio
    inputId: '',                // WebAudio 输入设备 deviceId，空=系统默认
    outputId: '',               // WebAudio 输出设备 deviceId，空=系统默认
    sampleRate: 48000,          // 44100 | 48000
    bufferSize: 'normal',       // low(128) | normal(256) | stable(512)
    inputChannels: 1,           // 1 | 2
    outputChannels: 2,          // 1 | 2
    latencyOffsetMs: 0,         // 麦克风延迟校准，-200..200
    noiseGateDb: -45,           // 噪声阈值（dBFS）：低于它的输入当静音（实时音高门限）
    monitor: false,             // 输入监听开关（舞台页使用）
    asioHostApi: '',            // ASIO hostapi 索引（字符串）
    asioInputDevice: '',
    asioOutputDevice: '',
    asioBlockSize: 256
  };

  const settingsFile = () => path.join(app.getPath('userData'), 'settings', 'audio.json');

  function clampNum(v, lo, hi, dflt) {
    const n = Number(v);
    if (!isFinite(n)) return dflt;
    return Math.max(lo, Math.min(hi, n));
  }

  function readAudioSettings() {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(settingsFile(), 'utf8').replace(/^\uFEFF/, '')) || {}; } catch (_) { raw = {}; }
    const out = Object.assign({}, DEFAULTS, raw);
    out.backend = out.backend === 'asio' ? 'asio' : 'system';
    out.sampleRate = Number(out.sampleRate) === 44100 ? 44100 : 48000;
    out.bufferSize = ['low', 'normal', 'stable'].includes(out.bufferSize) ? out.bufferSize : 'normal';
    out.inputChannels = Number(out.inputChannels) === 2 ? 2 : 1;
    out.outputChannels = Number(out.outputChannels) === 1 ? 1 : 2;
    out.latencyOffsetMs = clampNum(out.latencyOffsetMs, -200, 200, 0);
    out.noiseGateDb = clampNum(out.noiseGateDb, -70, -20, -45);
    out.monitor = !!out.monitor;
    out.asioBlockSize = clampNum(out.asioBlockSize, 32, 2048, 256);
    out.inputId = String(out.inputId || '');
    out.outputId = String(out.outputId || '');
    out.asioHostApi = out.asioHostApi === undefined || out.asioHostApi === null ? '' : String(out.asioHostApi);
    out.asioInputDevice = out.asioInputDevice === undefined || out.asioInputDevice === null ? '' : String(out.asioInputDevice);
    out.asioOutputDevice = out.asioOutputDevice === undefined || out.asioOutputDevice === null ? '' : String(out.asioOutputDevice);
    return out;
  }

  function writeAudioSettings(patch) {
    const cur = readAudioSettings();
    const next = Object.assign({}, cur, patch && typeof patch === 'object' ? patch : {});
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2), 'utf8');
    return readAudioSettings();
  }

  ipcMain.handle('audio:get', () => readAudioSettings());
  ipcMain.handle('audio:set', (_e, patch) => {
    try { return { ok: true, settings: writeAudioSettings(patch) }; }
    catch (err) { return { ok: false, error: String(err && err.message || err) }; }
  });
  ipcMain.handle('audio:reset', () => {
    try { return { ok: true, settings: writeAudioSettings(DEFAULTS) }; }
    catch (err) { return { ok: false, error: String(err && err.message || err) }; }
  });

  function pyEnv() {
    const payload = payloadRoot();
    const rt = pythonRuntime(payload);
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' });
    if (rt.useBase) env.PYTHONPATH = rt.site;
    return { payload, rt, env };
  }

  // ---------- 探测：sounddevice / 主机 API（WASAPI、ASIO…）/ 设备 ----------
  let probeCache = null;
  function runProbe() {
    return new Promise((resolve) => {
      try {
        const { payload, rt, env } = pyEnv();
        const script = pyScript('audio_probe.py');
        const p = spawn(rt.exe, ['-u', script, '--payload', payload], { env, windowsHide: true });
        let out = '';
        let err = '';
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', (d) => { err += d; });
        const timer = setTimeout(() => { try { p.kill(); } catch (_) {} }, 20000);
        p.on('close', (code) => {
          clearTimeout(timer);
          const lines = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
          let json = null;
          for (const l of lines) { try { const o = JSON.parse(l); if (o && o.ok !== undefined) json = o; } catch (_) {} }
          const res = json || { ok: false, sounddevice: false, reason: '音频探测器无输出：' + (String(err || '').slice(-200) || ('exit ' + code)), hostapis: [], devices: [], asio: [] };
          resolve(res);
        });
        p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, sounddevice: false, reason: String(e && e.message || e), hostapis: [], devices: [], asio: [] }); });
      } catch (e) {
        resolve({ ok: false, sounddevice: false, reason: String(e && e.message || e), hostapis: [], devices: [], asio: [] });
      }
    });
  }

  ipcMain.handle('audio:probe', async () => {
    probeCache = await runProbe();
    try { log('[audio] probe sounddevice=' + !!probeCache.sounddevice + (probeCache.reason ? ' (' + probeCache.reason + ')' : '')); } catch (_) {}
    return probeCache;
  });

  // ---------- ASIO duplex 引擎（依赖 sounddevice；没有就返回明确原因） ----------
  let engineProc = null;
  function engineArgs(s) {
    const args = ['-u', pyScript('audio_engine.py'),
      '--samplerate', String(s.sampleRate || 48000),
      '--blocksize', String(s.asioBlockSize || 256),
      '--input-channels', String(s.asioInputDevice === '' ? 0 : (s.inputChannels || 1)),
      '--output-channels', String(s.outputChannels || 2),
      '--monitor', s.monitor ? '1' : '0'];
    if (s.asioHostApi !== '') args.push('--hostapi', String(s.asioHostApi));
    if (s.asioInputDevice !== '') args.push('--input-device', String(s.asioInputDevice));
    if (s.asioOutputDevice !== '') args.push('--output-device', String(s.asioOutputDevice));
    return args;
  }

  ipcMain.handle('audio:asioStart', async (_e, payload) => {
    if (engineProc && engineProc.exitCode === null) return { ok: true, already: true };
    if (!probeCache) probeCache = await runProbe();
    if (!probeCache.sounddevice) {
      const msg = probeCache.reason || 'payload 的 Python 未安装 sounddevice（可选安装：pip install sounddevice）';
      return { ok: false, error: 'ASIO 后端不可用：' + msg };
    }
    try {
      const s = Object.assign(readAudioSettings(), payload && typeof payload === 'object' ? payload : {});
      const { env } = pyEnv();
      const p = spawn(pythonRuntime(payloadRoot()).exe, engineArgs(s), { env, windowsHide: true });
      engineProc = p;
      let buf = '';
      p.stdout.on('data', (d) => {
        buf += d;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const l of lines) {
          const t = l.trim();
          if (!t.startsWith('{')) continue;
          try { send('audio:asio-event', JSON.parse(t)); } catch (_) {}
        }
      });
      p.stderr.on('data', (d) => { try { log('[audio] engine: ' + String(d).trim().slice(0, 200)); } catch (_) {} });
      p.on('close', (code) => {
        if (engineProc === p) engineProc = null;
        send('audio:asio-event', { type: 'exit', code });
      });
      p.on('error', (e) => { send('audio:asio-event', { type: 'error', message: String(e && e.message || e) }); });
      try { log('[audio] ASIO 引擎已启动 pid=' + p.pid); } catch (_) {}
      return { ok: true };
    } catch (err) { return { ok: false, error: 'ASIO 引擎启动失败：' + String(err && err.message || err) }; }
  });

  ipcMain.handle('audio:asioStop', () => {
    if (engineProc) {
      try { spawn('taskkill', ['/PID', String(engineProc.pid), '/T', '/F'], { windowsHide: true }); } catch (_) {}
      engineProc = null;
    }
    return { ok: true };
  });

  app.on('before-quit', () => { try { if (engineProc) { spawn('taskkill', ['/PID', String(engineProc.pid), '/T', '/F'], { windowsHide: true }); } } catch (_) {} });
};
