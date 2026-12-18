'use strict';

// 舞台跟唱：目标 F0 曲线（缓存）、录音落盘（AudioWorklet PCM → wav）、评分、历史、导出
module.exports = function setupSingMic(ctx) {
  const { ipcMain, app, fs, path, spawn, payloadRoot, pythonRuntime, pyScript, coverOutputDir, log, sing } = ctx;

  function pyEnv() {
    const payload = payloadRoot();
    const rt = pythonRuntime(payload);
    const env = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' });
    if (rt.useBase) env.PYTHONPATH = rt.site;
    return { payload, rt, env };
  }

  function runPy(scriptName, args, timeoutMs) {
    return new Promise((resolve) => {
      try {
        const { rt, env } = pyEnv();
        const p = spawn(rt.exe, ['-u', pyScript(scriptName)].concat(args || []), { env, windowsHide: true });
        let out = '';
        let err = '';
        p.stdout.on('data', (d) => { out += d; });
        p.stderr.on('data', (d) => { err += d; });
        let done = false;
        const timer = setTimeout(() => { if (!done) { try { p.kill(); } catch (_) {} resolve({ code: -1, out, err: err + ' [timeout]' }); done = true; } }, timeoutMs || 180000);
        p.on('error', (e) => { if (!done) { clearTimeout(timer); done = true; resolve({ code: -1, out, err: String(e && e.message || e) }); } });
        p.on('close', (code) => { if (done) return; clearTimeout(timer); done = true; resolve({ code, out, err }); });
      } catch (e) { resolve({ code: -1, out: '', err: String(e && e.message || e) }); }
    });
  }

  function lastJson(out) {
    const lines = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.startsWith('{'));
    for (let i = lines.length - 1; i >= 0; i -= 1) { try { return JSON.parse(lines[i]); } catch (_) {} }
    return null;
  }

  function latestAi(meta, dir) {
    const list = [];
    const ai = (meta && meta.ai) || {};
    for (const k of Object.keys(ai)) {
      const p = path.join(dir, ai[k].file || '');
      try { if (fs.existsSync(p)) list.push({ key: k, path: p, at: String(ai[k].at || ''), file: ai[k].file }); } catch (_) {}
    }
    list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return list[0] || null;
  }

  // ---------- 目标 F0 曲线（按歌曲缓存到 <sing>/<id>/target_f0.json） ----------
  async function ensureTargetF0(id) {
    const dir = sing.dirOf(id);
    const meta = dir && sing.readMeta(dir);
    if (!meta) return { ok: false, error: '没有找到歌曲缓存' };
    const aiSrc = latestAi(meta, dir);
    const vocals = path.join(dir, 'vocals.wav');
    const src = (aiSrc && fs.existsSync(aiSrc.path)) ? aiSrc.path : (fs.existsSync(vocals) ? vocals : '');
    if (!src) return { ok: false, error: '还没有可分析的人声（先点「准备AI人声」）' };
    let mtime = 0;
    try { mtime = fs.statSync(src).mtimeMs; } catch (_) {}
    // 目标 F0 按「歌曲（源人声）内容 hash」缓存：target_f0_<sha1前16位>.json
    let hash = '';
    try {
      const crypto = require('crypto');
      const h = crypto.createHash('sha1');
      const fd = fs.openSync(src, 'r');
      const buf = Buffer.alloc(1 << 20);
      let n = 0;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
      fs.closeSync(fd);
      hash = h.digest('hex').slice(0, 16);
    } catch (_) {}
    const cache = path.join(dir, 'target_f0_' + (hash || 'nohash') + '.json');
    let cached = null;
    try { cached = JSON.parse(fs.readFileSync(cache, 'utf8')); } catch (_) { cached = null; }
    if (cached && Array.isArray(cached.f0) && cached.f0.length && (!hash || cached.hash === hash)) {
      return {
        ok: true, cached: true, path: cache, source: path.basename(src),
        hop: cached.hop || 0.01, duration: cached.duration || meta.duration || 0,
        frames: cached.f0.length, voicedRatio: cached.voicedRatio || 0, f0: cached.f0
      };
    }
    const r = await runPy('sing_target_f0.py', ['--input', src, '--output', cache, '--hop', '0.01', '--fmin', '65', '--fmax', '1000'], 300000);
    const j = lastJson(r.out);
    if (!j || !j.ok) return { ok: false, error: '提取目标音高失败：' + ((j && j.error) || String(r.err || '').slice(-200) || '未知') };
    try {
      const cur = JSON.parse(fs.readFileSync(cache, 'utf8'));
      cur.source = path.basename(src);
      cur.sourceMtimeMs = mtime;
      cur.hash = hash;
      cur.cacheKey = 'target_f0_' + (hash || 'nohash');
      fs.writeFileSync(cache, JSON.stringify(cur), 'utf8');
      return {
        ok: true, cached: false, path: cache, source: path.basename(src),
        hop: cur.hop || 0.01, duration: cur.duration || 0,
        frames: (cur.f0 || []).length, voicedRatio: cur.voicedRatio || 0, f0: cur.f0 || [], sec: j.sec
      };
    } catch (e) { return { ok: false, error: '写目标曲线缓存失败：' + (e.message || e) }; }
  }

  ipcMain.handle('sing:targetF0', async (_e, payload) => {
    try { return await ensureTargetF0(String((payload && payload.id) || '')); }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  // 智能变调推荐：歌曲原唱人声 vs 目标音色声域（音色训练目录的切片，找不到用歌曲已有的 AI 人声当代理）
  ipcMain.handle('sing:pitchAdvice', async (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      const dir = sing.dirOf(id);
      if (!dir) return { ok: false, error: '没有找到歌曲缓存' };
      const vocals = path.join(dir, 'vocals.wav');
      const src = fs.existsSync(vocals) ? vocals : path.join(dir, 'song.wav');
      if (!fs.existsSync(src)) return { ok: false, error: '找不到歌曲人声' };
      const args = ['--input', src];
      let ref = '';
      const mb = String((payload && payload.model) || '').replace(/_e\d+_s\d+\.pth$/i, '').replace(/\.pth$/i, '');
      try {
        const root = ctx.rvcRoot ? ctx.rvcRoot() : '';
        if (root && mb) {
          const cand = path.join(root, 'logs', mb, '0_gt_wavs');
          if (fs.existsSync(cand)) ref = cand;
        }
      } catch (_) {}
      if (!ref) {
        const ai = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter((f) => /^ai_vocal_.*\.wav$/i.test(f)).sort();
        if (ai.length) ref = path.join(dir, ai[ai.length - 1]);
      }
      if (ref) args.push('--ref', ref);
      const r = await runPy('pitch_hint.py', args, 120000);
      const j = lastJson(r.out);
      if (!j || !j.ok) return { ok: false, error: (j && j.error) || String(r.err || '').slice(-200) || '分析失败' };
      return j;
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  // ---------- 录音：AudioWorklet PCM 分块 → wav ----------
  const recs = new Map();
  let recSeq = 0;

  ipcMain.handle('sing:recStart', (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      const dir = sing.dirOf(id);
      if (!dir || !fs.existsSync(dir)) return { ok: false, error: '没有找到歌曲缓存' };
      const sampleRate = Number(payload && payload.sampleRate) || 48000;
      const startTime = Number(payload && payload.startTime) || 0;
      recSeq += 1;
      const recId = 'rec_' + Date.now() + '_' + recSeq;
      recs.set(recId, { dir, sampleRate, parts: [], length: 0, startTime });
      return { ok: true, recId };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  ipcMain.handle('sing:recChunk', (_e, payload) => {
    try {
      const s = recs.get(payload && payload.recId);
      if (!s) return { ok: false, error: '录音会话不存在' };
      let arr = payload && payload.samples;
      if (!arr) return { ok: true };
      if (!(arr instanceof Float32Array)) arr = Float32Array.from(arr);
      if (s.length + arr.length > s.sampleRate * 1800) return { ok: false, error: '录音超过 30 分钟上限' };
      s.parts.push(arr);
      s.length += arr.length;
      return { ok: true, length: s.length };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  function writeWavMono16(file, parts, sampleRate) {
    let total = 0;
    for (const p of parts) total += p.length;
    const dataBytes = total * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataBytes, 40);
    let off = 44;
    for (const p of parts) {
      for (let i = 0; i < p.length; i += 1) {
        let v = p[i];
        if (!(v === v)) v = 0;
        if (v > 1) v = 1; else if (v < -1) v = -1;
        buf.writeInt16LE(Math.round(v * 32767), off);
        off += 2;
      }
    }
    fs.writeFileSync(file, buf);
    return total;
  }

  ipcMain.handle('sing:recFinish', (_e, payload) => {
    try {
      const recId = payload && payload.recId;
      const s = recs.get(recId);
      if (!s) return { ok: false, error: '录音会话不存在或已结束' };
      recs.delete(recId);
      const total = s.parts.reduce((n, p) => n + p.length, 0);
      if (total < s.sampleRate * 0.3) return { ok: false, error: '录音太短' };
      const recDir = path.join(s.dir, 'recs');
      fs.mkdirSync(recDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const file = path.join(recDir, 'rec_' + stamp + '.wav');
      writeWavMono16(file, s.parts, s.sampleRate);
      const meta = sing.readMeta(s.dir) || {};
      const history = readHistory();
      history.unshift({ ts: new Date().toISOString(), songId: meta.id || '', songName: meta.name || '', recPath: file, duration: Math.round(total / s.sampleRate * 100) / 100, startTime: s.startTime || 0, score: null });
      writeHistory(history.slice(0, 100));
      try { log('[跟唱] 录音保存 ' + file); } catch (_) {}
      return { ok: true, path: file, duration: Math.round(total / s.sampleRate * 100) / 100, sampleRate: s.sampleRate, startTime: s.startTime || 0 };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  ipcMain.handle('sing:recCancel', (_e, payload) => {
    try { if (payload && payload.recId) recs.delete(payload.recId); return { ok: true }; }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  // ---------- 历史记录（%APPDATA%\weavevoice\sing_history.json） ----------
  const historyFile = () => path.join(app.getPath('userData'), 'sing_history.json');
  function readHistory() {
    try { const j = JSON.parse(fs.readFileSync(historyFile(), 'utf8')); return Array.isArray(j) ? j : []; } catch (_) { return []; }
  }
  function writeHistory(list) {
    try { fs.writeFileSync(historyFile(), JSON.stringify(list, null, 2), 'utf8'); } catch (e) { try { log('[跟唱] 写历史失败 ' + (e.message || e)); } catch (_) {} }
  }
  ipcMain.handle('sing:history', () => ({ ok: true, items: readHistory() }));
  ipcMain.handle('sing:historyClear', () => { writeHistory([]); return { ok: true }; });
  ipcMain.handle('sing:historyDelete', (_e, payload) => {
    const ts = payload && payload.ts;
    const list = readHistory().filter((x) => x.ts !== ts);
    writeHistory(list);
    return { ok: true, items: list };
  });

  // ---------- 评分 ----------
  ipcMain.handle('sing:score', async (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      const recPath = String((payload && payload.recPath) || '');
      if (!recPath || !fs.existsSync(recPath)) return { ok: false, error: '找不到录音文件' };
      const dir = sing.dirOf(id);
      const meta = dir && sing.readMeta(dir);
      if (!meta) return { ok: false, error: '没有找到歌曲缓存' };
      const tf = await ensureTargetF0(id);
      if (!tf.ok) return tf;
      let startTime = Number(payload.startTime) || 0;
      if (!startTime) {
        const h = readHistory().find((x) => x.recPath === recPath);
        if (h && Number(h.startTime) > 0) startTime = Number(h.startTime);
      }
      const args = ['--target', tf.path, '--rec', recPath,
        '--offset-ms', String(Number(payload.offsetMs) || 0),
        '--start-ms', String(Math.round(startTime * 1000)),
        '--tempo', String(Number(payload.tempo) || 1),
        '--difficulty', String(payload.difficulty || 'standard')];
      if (Array.isArray(meta.lrc) && meta.lrc.length) {
        const linesFile = path.join(dir, 'score_lines.json');
        const linesForScore = meta.lrc.map((l) => {
          const o = { t: l.t, text: l.text || '' };
          if (Array.isArray(l.words) && l.words.length) {
            o.words = l.words.map((w) => ({ t: Number(w.t) || 0, d: Number(w.d) || 0, w: String(w.w || '') }));
          }
          return o;
        });
        fs.writeFileSync(linesFile, JSON.stringify(linesForScore), 'utf8');
        args.push('--lines', linesFile);
      }
      const r = await runPy('sing_score.py', args, 300000);
      const j = lastJson(r.out);
      if (!j || !j.ok) return { ok: false, error: '评分失败：' + ((j && j.error) || String(r.err || '').slice(-200) || '未知') };
      // 更新历史：找到同 recPath 的记录填分数；没有就新增
      const history = readHistory();
      const hit = history.find((x) => x.recPath === recPath);
      const entry = {
        ts: (hit && hit.ts) || new Date().toISOString(),
        songId: id, songName: meta.name || '', recPath,
        total: j.total, grade: j.grade, pitch: j.pitch, rhythm: j.rhythm,
        completeness: j.completeness, stability: j.stability,
        difficulty: j.difficulty, lines: j.lines || []
      };
      if (hit) Object.assign(hit, entry); else history.unshift(entry);
      writeHistory(history.slice(0, 100));
      return Object.assign({ ok: true, recPath }, j);
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  // ---------- 慢速版本（ffmpeg atempo 预渲染，保持音高，按歌曲缓存） ----------
  ipcMain.handle('sing:renderSlow', async (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      const factor = Math.round((Number(payload && payload.factor) || 0) * 100) / 100;
      if (!(factor > 0.5 && factor < 1)) return { ok: false, error: '只支持 0.8x / 0.9x 慢速' };
      const dir = sing.dirOf(id);
      const meta = dir && sing.readMeta(dir);
      if (!meta) return { ok: false, error: '没有找到歌曲缓存' };
      const tag = String(Math.round(factor * 100));
      const jobs = [];
      const add = (key, name) => {
        const src = path.join(dir, name);
        if (fs.existsSync(src)) jobs.push({ key, src, out: path.join(dir, 'slow' + tag + '_' + name) });
      };
      add('song', 'song.wav');
      add('inst', 'inst.wav');
      for (const f of fs.readdirSync(dir)) { if (/^ai_vocal_.*\.wav$/i.test(f)) add('ai:' + f, f); }
      const ff = path.join(payloadRoot(), 'runtime', 'ffmpeg.exe');
      const files = {};
      for (const job of jobs) {
        const have = fs.existsSync(job.out) && fs.statSync(job.out).size > 2000;
        if (!have) {
          const r = await new Promise((resolve) => {
            const p = spawn(ff, ['-y', '-v', 'error', '-i', job.src, '-filter:a', 'atempo=' + factor.toFixed(2), '-ar', '44100', '-ac', '2', job.out], { windowsHide: true });
            let err = '';
            p.stderr.on('data', (d) => { err += d; });
            p.on('error', (e) => resolve({ code: -1, err: String(e && e.message || e) }));
            p.on('close', (code) => resolve({ code, err }));
          });
          if (r.code !== 0 || !fs.existsSync(job.out)) return { ok: false, error: '慢速渲染失败：' + String(r.err || '').slice(-200) };
        }
        files[job.key] = path.basename(job.out);
      }
      return { ok: true, factor, files };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });

  // ---------- 导出录音（清唱 / 自唱+伴奏混音，wav 或 m4a） ----------
  function safeName(s) { return String(s || '').replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'song'; }

  ipcMain.handle('sing:exportRec', async (_e, payload) => {
    try {
      const id = String((payload && payload.songId) || '');
      const recPath = String((payload && payload.recPath) || '');
      const kind = payload && payload.kind === 'mix' ? 'mix' : 'vocal';
      const format = payload && payload.format === 'm4a' ? 'm4a' : 'wav';
      if (!recPath || !fs.existsSync(recPath)) return { ok: false, error: '找不到录音文件' };
      const dir = id ? sing.dirOf(id) : '';
      const meta = (dir && sing.readMeta(dir)) || {};
      const ff = path.join(payloadRoot(), 'runtime', 'ffmpeg.exe');
      const outDir = coverOutputDir();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const inst = dir ? path.join(dir, 'inst.wav') : '';
      const hasInst = kind === 'mix' && inst && fs.existsSync(inst);
      const preset = ['off', 'clean', 'pop', 'studio'].includes(payload && payload.preset) ? payload.preset : 'off';
      const chains = {
        off: 'aresample=48000',
        clean: 'aresample=48000,highpass=f=80,acompressor=threshold=-18dB:ratio=3:attack=10:release=150:makeup=2,alimiter=limit=0.97',
        pop: 'aresample=48000,highpass=f=80,equalizer=f=250:t=q:w=1.0:g=1.5,equalizer=f=3000:t=q:w=1.2:g=2,acompressor=threshold=-18dB:ratio=3:attack=8:release=140:makeup=2,aecho=0.8:0.75:45|70:0.25|0.18,alimiter=limit=0.97',
        studio: 'aresample=48000,highpass=f=70,equalizer=f=200:t=q:w=1.0:g=1,equalizer=f=2500:t=q:w=1.2:g=1.5,acompressor=threshold=-20dB:ratio=4:attack=6:release=120:makeup=3,aecho=0.8:0.8:55|85:0.32|0.24,alimiter=limit=0.97'
      };
      const vChain = chains[preset] || chains.off;
      const base = '跟唱_' + safeName(meta.name || id || 'song') + '_' + stamp + (kind === 'mix' ? '_混音' : '_清唱') + (preset !== 'off' ? '_' + preset : '');
      const out = path.join(outDir, base + '.' + format);
      const codec = format === 'm4a' ? ['-c:a', 'aac', '-b:a', '192k'] : [];
      let args;
      if (hasInst) {
        const filt = '[0:a]' + vChain + '[v];[1:a]aresample=48000,volume=0.75[i];[v][i]amix=inputs=2:normalize=0:duration=longest,alimiter=limit=0.97[out]';
        args = ['-y', '-v', 'error', '-i', recPath, '-i', inst, '-filter_complex', filt, '-map', '[out]', '-ar', '44100', '-ac', '2'].concat(codec, [out]);
      } else {
        args = ['-y', '-v', 'error', '-i', recPath, '-filter:a', vChain, '-ar', '44100', '-ac', '2'].concat(codec, [out]);
      }
      const r = await new Promise((resolve) => {
        const p = spawn(ff, args, { windowsHide: true });
        let err = '';
        p.stderr.on('data', (d) => { err += d; });
        p.on('error', (e) => resolve({ code: -1, err: String(e && e.message || e) }));
        p.on('close', (code) => resolve({ code, err }));
      });
      if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, error: '导出失败：' + String(r.err || '').slice(-200) };
      if (!audioHeaderValid(out)) {
        let sz = 0; try { sz = fs.statSync(out).size; } catch (_) {}
        let head = ''; try { head = Buffer.from(fs.readFileSync(out).subarray(0, 12)).toString('latin1'); } catch (_) {}
        try { fs.unlinkSync(out); } catch (_) {}
        return { ok: false, error: '输出音频文件头无效（渲染可能失败），已删除坏文件；ffmpeg=' + String(r.err || '').slice(-160) + ' size=' + sz + ' head=' + head.replace(/[^\x20-\x7e]/g, '?') };
      }
      return { ok: true, path: out, name: path.basename(out) };
    } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  });
};

// 音频文件头校验：RIFF/WAVE、fLaC、OggS、ID3/MP3 帧、ftyp(m4a/mp4)
function audioHeaderValid(file) {
  try {
    const fs2 = require('fs');
    const fd = fs2.openSync(file, 'r');
    const buf = Buffer.alloc(12);
    const n = fs2.readSync(fd, buf, 0, 12, 0);
    fs2.closeSync(fd);
    if (n < 4) return false;
    const sig = buf.toString('latin1', 0, 4);
    if (sig === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return true;
    if (sig === 'fLaC' || sig === 'OggS' || sig === 'ID3') return true;
    if (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0) return true;
    if (buf.toString('latin1', 4, 8) === 'ftyp') return true;
    return false;
  } catch (_) { return false; }
}
