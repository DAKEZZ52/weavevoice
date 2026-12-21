<script setup>
import Slider from '../components/Slider.vue';
import EmptyState from '../components/EmptyState.vue';
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { audioState, loadAudioState, refreshAudioDevices, saveAudioSettings, applySinkId, bufferLabel, estimateLatencyMs, isBluetooth } from '../audio';
import { openMic } from '../audio/mic.js';
import { audioStats } from '../audio/stats.js';
import { cacheStamp, stampCache, cacheLabel } from '../cacheInfo.js';

defineProps({ ready: { type: Boolean, default: false } });

const songs = ref([]);
const currentId = ref('');
const song = ref(null);
const error = ref('');
const importing = ref(false);
const preparing = ref(false);
const prepStage = ref('');
const prepMsg = ref('');
const info = ref({ ok: false, models: [], indices: [] });

const tab = ref('lyrics'); // lyrics | disc
const mode = ref('self'); // self | ai | duet
const guideVol = ref(60);
const aiAsOriginal = ref(false);
// 混音总线：伴奏 / AI人声 / 自己（监听）/ 混响 各自音量
const mixBus = ref({ inst: 1, ai: 1, self: 1, reverb: 0.15 });
const mixOpen = ref(false);
const exportPreset = ref('off');
const speed = ref(1);
const lrcOffset = ref(0); // ms，正数 = 歌词整体往后推

const playing = ref(false);
const curTime = ref(0);
const loopA = ref(null);
const loopB = ref(null);
const loopOn = ref(false);
const fullscreen = ref(false);
const stageLocked = ref(true);
const stagePwd = ref('');
const stagePwdErr = ref('');
const stagePwdInput = ref(null);
async function unlockStage() {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(stagePwd.value || '')));
    const hex = Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
    if (hex === 'bba1e2ba8839779c514d4c1ffc7f513795b85c2207a3cc180063edbcb1cb8cc1') {
      stageLocked.value = false;
      stagePwd.value = '';
      stagePwdErr.value = '';
      nextTick(() => { try { if (stagePwdInput.value) stagePwdInput.value.blur(); } catch (_) {} });
    } else {
      stagePwdErr.value = '密码错误';
    }
  } catch (_) {
    stagePwdErr.value = '解锁失败';
  }
}
function lockStage() {
  try { stopAudio(); } catch (_) {}
  try { stopMic(); } catch (_) {}
  try { playing.value = false; } catch (_) {}
  try {
    if (fullscreen.value) {
      fullscreen.value = false;
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    }
  } catch (_) {}
  stageLocked.value = true;
  stagePwd.value = '';
  stagePwdErr.value = '';
  nextTick(() => { try { if (stagePwdInput.value) stagePwdInput.value.focus(); } catch (_) {} });
}

const pasteOpen = ref(false);
const pasteText = ref('');
const searchOpen = ref(false);
const searchKeyword = ref('');
const searchItems = ref([]);
const searchBusy = ref(false);
const searchMsg = ref('');
const searchProvider = ref('');
// 搜词源（可配置，存 config.json 的 singLrcProvider）：auto / netease / kugou
const lrcProvider = ref('auto');
watch(lrcProvider, (v) => { try { window.api.configSet({ singLrcProvider: v }); } catch (_) {} });
const audioNote = ref('');
// 缓存同步时间（本地展示用）
const songsSyncAt = ref('');
const historySyncAt = ref('');
// 歌词编辑器
const lyricEditOpen = ref(false);
const lyricDraft = ref([]);
const lyricEditMsg = ref('');
const lyricSaving = ref(false);
// 本地搜歌过滤（离线）
const songQuery = ref('');
const filteredSongs = computed(() => {
  const q = String(songQuery.value || '').trim().toLowerCase();
  if (!q) return songs.value;
  return songs.value.filter((s) => String(s.name || s.id || '').toLowerCase().includes(q));
});
const searchTried = ref([]);
// 环境检查（启动前依赖：Python 包 / 模型 / RVC / 音源插件）
const envCheck = ref(null);
const envProblems = computed(() => ((envCheck.value && envCheck.value.checks) || []).filter((c) => !c.ok));
// 音频引擎健壮性：跟随门限 / 看门狗计数
const followGate = ref(1);
const watchdogCount = ref(0);
// 智能变调推荐（歌曲人声 vs 音色声域）
const pitchAdvice = ref(null);
const pitchShift = ref(0);
// 索引检索高级参数（翻唱/跟唱共用）
const idxRate = ref(0.75);
const idxK = ref(8);
const idxProtect = ref(0.4);
const idxAdvOpen = ref(false);
async function loadPitchAdvice() {
  if (!song.value) return;
  try {
    const info2 = await window.api.rvcInfo();
    if (info2 && info2.ok) info.value = info2;
    let model = '';
    const models = (info.value.models || []);
    if (models.length) {
      try {
        const h = await window.api.coverHistory();
        const last = h && h.last && h.last.model;
        if (last && models.some((m) => m.path === last)) model = last;
      } catch (_) {}
      if (!model) model = models[0].path;
    }
    const base = String(model).replace(/^.*[\\/]/, '').replace(/\.pth$/i, '').toLowerCase();
    const r = await window.api.singPitchAdvice({ id: song.value.id, model: base });
    pitchAdvice.value = (r && r.ok) ? r : null;
  } catch (_) { pitchAdvice.value = null; }
}
function applyPitchAdvice() {
  if (pitchAdvice.value && pitchAdvice.value.ok) {
    pitchShift.value = Number(pitchAdvice.value.shift) || 0;
  }
}
// 悬浮歌词窗口状态
const floatOpen = ref(false);
const floatLocked = ref(false);
let floatOffs = [];
async function refreshFloatState() {
  try {
    const st = await window.api.floatState();
    floatOpen.value = !!(st && st.open);
    floatLocked.value = !!(st && st.locked);
  } catch (_) {}
}
async function toggleFloat() {
  try {
    const st = floatOpen.value ? await window.api.floatClose() : await window.api.floatOpen();
    if (st && typeof st.open === 'boolean') floatOpen.value = st.open;
    if (st && typeof st.locked === 'boolean') floatLocked.value = st.locked;
    if (floatOpen.value) pushFloat();
  } catch (_) {}
}
async function toggleFloatLock() {
  try {
    const st = await window.api.floatSetLock(!floatLocked.value);
    if (st && typeof st.locked === 'boolean') floatLocked.value = st.locked;
  } catch (_) {}
}
function pushFloat() {
  if (!floatOpen.value || !window.api.floatUpdate) return;
  const lines = lrc.value;
  const idx = activeLine.value;
  const curLine = idx >= 0 ? lines[idx] : null;
  const lineText = curLine ? (curLine.text || '') : '';
  const nextLine = idx + 1 < lines.length ? (lines[idx + 1].text || '') : '';
  const dur = duration.value || 0;
  // KRC 逐字：把当前行的字时间表与当前字下标一起推给悬浮窗
  let words = null;
  let wordIndex = -1;
  if (curLine && curLine.words && curLine.words.length) {
    words = curLine.words.map((w) => ({ t: w.t, w: w.w }));
    wordIndex = wordIdx(curLine);
  }
  try {
    window.api.floatUpdate({
      songName: (song.value && song.value.name) || '',
      lineText,
      nextLine,
      words,
      wordIndex,
      progress: dur > 0 ? Math.min(1, curTime.value / dur) : 0,
      playing: playing.value,
      timeText: fmtTime(curTime.value) + ' / ' + fmtTime(dur)
    });
  } catch (_) {}
}

const outLabel = computed(() => {
  const id = audioState.settings.outputId;
  if (!id) return '系统默认输出';
  const d = audioState.outputs.find((o) => o.deviceId === id);
  return d ? d.label : '（输出设备已断开）';
});
const inLabel = computed(() => {
  const id = audioState.settings.inputId;
  if (!id) return '系统默认输入';
  const d = audioState.inputs.find((o) => o.deviceId === id);
  return d ? d.label : '（输入设备已断开）';
});
const audioSummary = computed(() => {
  const s = audioState.settings;
  return s.sampleRate + 'Hz · ' + bufferLabel(s.bufferSize) + ' · ~' + estimateLatencyMs(s) + 'ms';
});
const btHint = computed(() => isBluetooth(inLabel.value) || isBluetooth(outLabel.value) ? '蓝牙设备延迟较高，建议换有线耳机' : '');

// ---------- 舞台跟唱（阶段 2）：麦克风 / 实时音高 / 录音 / 评分 / 历史 ----------
const micMode = computed(() => mode.value === 'self' || mode.value === 'duet');
const micOn = ref(false);
const micErr = ref('');
const liveF0 = ref(0);
const liveConf = ref(0);
const liveRms = ref(0);
const targetF0 = ref(null); // { f0: Float32Array, hop, duration }
const targetBusy = ref(false);
const targetMsg = ref('');
const recState = ref('idle'); // idle | rec
const recSec = ref(0);
const recPath = ref('');
const recStartTime = ref(0);
let recLoopUsed = false;
let recTempo = 1;
const score = ref(null);
const scoreBusy = ref(false);
const scoreErr = ref('');
const history = ref([]);
const histOpen = ref(false);
const difficulty = ref('standard');
const beatTip = ref('');
const exportMsg = ref('');
const pitchCv = ref(null);
let mic = null;
let lastPitchAt = 0;
let wdBusy = false;
let lastMonAt = 0;
let lastStatsAt = 0;
let recId = '';
let recTimer = null;
let recStartAt = 0;
let pitchRaf = 0;
let replayAudio = null;
const expCache = new Map();
const beatState = { prevTv: false, prevUv: false, onset: null, tipTimer: 0 };

function targetHzAt(songT) {
  const tf = targetF0.value;
  if (!tf || !tf.f0 || !tf.f0.length) return 0;
  const i = Math.round(songT / (tf.hop || 0.01));
  if (i < 0 || i >= tf.f0.length) return 0;
  return tf.f0[i] || 0;
}
const targetHzNow = computed(() => targetHzAt(curTime.value - (Number(audioState.settings.latencyOffsetMs) || 0) / 1000));
const liveHz = computed(() => liveF0.value || 0);
const noiseGateLin = computed(() => Math.pow(10, (Number(audioState.settings.noiseGateDb != null ? audioState.settings.noiseGateDb : -45)) / 20));
const liveVoiced = computed(() => liveHz.value > 0 && liveConf.value >= 0.35 && liveRms.value >= noiseGateLin.value);
const pitchCents = computed(() => (targetHzNow.value > 0 && liveVoiced.value) ? 1200 * Math.log2(liveHz.value / targetHzNow.value) : null);
const pitchState = computed(() => {
  const c = pitchCents.value;
  if (c == null || !liveVoiced.value) return '';
  if (Math.abs(c) <= 50) return 'ok';
  return c > 0 ? 'high' : 'low';
});
const pitchText = computed(() => {
  const tz = targetHzNow.value;
  if (!tz && !liveVoiced.value) return '';
  if (!tz) return liveVoiced.value ? '多唱' : '';
  if (!liveVoiced.value) return '没唱';
  const c = pitchCents.value;
  if (c == null) return '';
  if (Math.abs(c) <= 50) return '准';
  return (c > 0 ? '偏高 +' : '偏低 ') + Math.round(c) + ' 音分';
});
const weakLines = computed(() => {
  const set = new Set();
  const sc = score.value;
  if (sc && Array.isArray(sc.lines)) sc.lines.forEach((ln, i) => { if (ln && ln.ok === false) set.add(i); });
  return set;
});

function fmtHist(ts) {
  try {
    const d = new Date(ts);
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  } catch (_) { return ''; }
}

async function loadHistory() {
  try {
    const r = await window.api.singHistory();
    if (r && r.ok) { history.value = r.items || []; stampCache('history'); historySyncAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false }); }
  } catch (_) {}
}
async function toggleHist() {
  histOpen.value = !histOpen.value;
  if (histOpen.value) await loadHistory();
}
async function clearHistory() {
  if (!window.confirm('清空跟唱历史（不删除录音文件）？')) return;
  try { await window.api.singHistoryClear(); } catch (_) {}
  history.value = [];
}
async function saveDifficulty() {
  try { await window.api.configSet({ singDifficulty: difficulty.value }); } catch (_) {}
}
watch(exportPreset, (v) => { try { window.api.configSet({ singPreset: v }); } catch (_) {} });

async function ensureTarget() {
  if (targetF0.value || targetBusy.value || !song.value) return;
  targetBusy.value = true;
  targetMsg.value = '正在分析目标音高…';
  try {
    const r = await window.api.singTargetF0({ id: song.value.id });
    if (r && r.ok && Array.isArray(r.f0) && r.f0.length) {
      targetF0.value = { f0: Float32Array.from(r.f0), hop: r.hop || 0.01, duration: r.duration || 0 };
      targetMsg.value = '';
    } else {
      targetMsg.value = (r && r.error) || '目标音高分析失败';
    }
  } catch (e) { targetMsg.value = String(e.message || e); }
  targetBusy.value = false;
}

function setBeatTip(t) {
  beatTip.value = t;
  if (beatState.tipTimer) clearTimeout(beatState.tipTimer);
  beatState.tipTimer = setTimeout(() => { beatTip.value = ''; beatState.tipTimer = 0; }, 1200);
}
function updateBeat() {
  const L = (Number(audioState.settings.latencyOffsetMs) || 0) / 1000;
  const tSong = curTime.value - L;
  const tv = targetHzAt(tSong) > 0;
  const uv = liveF0.value > 0 && liveConf.value >= 0.35;
  if (tv && !beatState.prevTv) beatState.onset = tSong;
  if (uv && !beatState.prevUv && beatState.onset != null) {
    const lat = tSong - beatState.onset;
    let tip = '';
    if (Math.abs(lat) <= 0.12) tip = '进拍';
    else if (lat > 0.4) tip = '掉拍';
    else if (lat > 0.12) tip = '慢了 ' + Math.round(lat * 1000) + 'ms';
    else tip = '抢拍';
    setBeatTip(tip);
    beatState.onset = null;
  } else if (!uv && beatState.onset != null && tSong - beatState.onset > 0.5) {
    setBeatTip('掉拍');
    beatState.onset = null;
  }
  beatState.prevTv = tv;
  beatState.prevUv = uv;
}

function drawPitch() {
  const cv = pitchCv.value;
  if (!cv) return;
  const w = cv.clientWidth || 420;
  const h = cv.clientHeight || 64;
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.floor(w * dpr) || cv.height !== Math.floor(h * dpr)) {
    cv.width = Math.floor(w * dpr);
    cv.height = Math.floor(h * dpr);
  }
  const g = cv.getContext('2d');
  if (!g) return;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const colAccent = (css.getPropertyValue('--accent') || '#ee7a33').trim();
  const colLine = (css.getPropertyValue('--line') || '#555').trim();
  const colMuted = (css.getPropertyValue('--muted-2') || '#888').trim();
  const colOk = (css.getPropertyValue('--ok') || '#3fa34d').trim();
  const colErr = (css.getPropertyValue('--err') || '#d9534f').trim();
  const fmin = 65;
  const fmax = 1000;
  const xOf = (f) => {
    if (!(f > 0)) return -1;
    const r = Math.log(f / fmin) / Math.log(fmax / fmin);
    return Math.max(0, Math.min(1, r)) * w;
  };
  // 两条轨：目标 / 你（按画布高度自适应）
  const yT = Math.round(h * 0.30);
  const yU = Math.round(h * 0.76);
  g.globalAlpha = 0.55;
  g.fillStyle = colLine;
  g.fillRect(28, yT, w - 32, 1);
  g.fillRect(28, yU, w - 32, 1);
  g.globalAlpha = 1;
  g.fillStyle = colMuted;
  g.font = '9px sans-serif';
  g.fillText('目标', 2, yT + 3.5);
  g.fillText('你', 2, yU + 3.5);
  const tz = targetHzAt(curTime.value - (Number(audioState.settings.latencyOffsetMs) || 0) / 1000);
  const tx = xOf(tz);
  if (tx >= 0) {
    g.fillStyle = colAccent;
    g.globalAlpha = 0.9;
    g.fillRect(tx - 2, yT - 10, 4, 11);
    g.globalAlpha = 1;
  }
  const ux = xOf(liveHz.value);
  if (ux >= 0) {
    const st = pitchState.value;
    g.fillStyle = st === 'ok' ? colOk : (st === 'low' ? colMuted : colErr);
    g.fillRect(ux - 2, yU - 10, 4, 11);
  }
  g.globalAlpha = 0.55;
  g.fillStyle = colMuted;
  for (const f of [100, 200, 400, 800]) {
    const x = xOf(f);
    g.fillRect(x, yT - 3, 1, 3);
    g.fillRect(x, yU - 3, 1, 3);
  }
  g.globalAlpha = 1;
}

function pitchLoop() {
  pitchRaf = requestAnimationFrame(pitchLoop);
  if (!micMode.value) return;
  const now = performance.now();
  if (micOn.value) {
    drawPitch();
    if (now - lastMonAt > 120) { lastMonAt = now; updateMonitor(); }
    if (now - lastStatsAt > 400) {
      lastStatsAt = now;
      try {
        const st = (mic && mic.getStats && mic.getStats()) || {};
        audioStats.latencyMs = st.latencyMs || 0;
        audioStats.sampleRate = st.sampleRate || 0;
        audioStats.frames = st.frames || 0;
        audioStats.dropped = st.dropped || 0;
        audioStats.level = liveRms.value || 0;
        audioStats.watchdog = watchdogCount.value;
        audioStats.ctxState = st.ctxState || '';
        audioStats.updatedAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      } catch (_) {}
    }
    watchdogCheck();
  }
  if (playing.value) updateBeat();
}
// 音频线程看门狗：2.5s 没收到 pitch 帧就尝试恢复（暂停 context → resume；否则重建采集链路；录音中不打断）
async function watchdogCheck() {
  if (!mic || !micOn.value || wdBusy) return;
  const now = performance.now();
  if (!lastPitchAt || now - lastPitchAt < 2500) return;
  wdBusy = true;
  watchdogCount.value += 1;
  try { window.api.diagLog && window.api.diagLog({ subsystem: 'audio', message: '音频线程 2.5s 无响应，看门狗恢复 #' + watchdogCount.value }); } catch (_) {}
  try {
    const st = (mic.getStats && mic.getStats()) || {};
    if (st.ctxState === 'suspended' && mic.ctx && mic.ctx.resume) {
      await mic.ctx.resume();
      lastPitchAt = performance.now();
      wdBusy = false;
      return;
    }
  } catch (_) {}
  if (recId) { wdBusy = false; lastPitchAt = now; return; }
  try { stopMic(); } catch (_) {}
  const ok = await ensureMic();
  if (ok) {
    if (mic && mic.suspendInput) mic.suspendInput(false);
    applyMix();
    lastPitchAt = performance.now();
    audioNote.value = '音频线程无响应，已自动恢复（第 ' + watchdogCount.value + ' 次）';
  }
  wdBusy = false;
}

async function ensureMic() {
  if (mic) return true;
  micErr.value = '';
  try {
    mic = await openMic({
      deviceId: audioState.settings.inputId || undefined,
      sampleRate: Number(audioState.settings.sampleRate) || 48000,
      channels: Number(audioState.settings.inputChannels) || 1,
      monitor: !!audioState.settings.monitor,
      outputId: audioState.settings.outputId || '',
      onPitch: (d) => { liveF0.value = d.f0 || 0; liveConf.value = d.conf || 0; liveRms.value = d.rms || 0; lastPitchAt = performance.now(); },
      onPcm: (samples) => { if (recId) window.api.singRecChunk({ recId, samples }); }
    });
    micOn.value = true;
    lastPitchAt = performance.now();
    if (mic && mic.suspendInput) mic.suspendInput(false);
    applyMix(); // 建立麦克风监听总线：按当前模式权重/自己/混响平滑设置
    const track = mic.stream.getAudioTracks()[0];
    if (track) track.addEventListener('ended', () => { micErr.value = '麦克风已断开'; stopMic(); finishRec(); });
    return true;
  } catch (e) {
    mic = null;
    micOn.value = false;
    const n = e && e.name;
    micErr.value = '麦克风打开失败：' + (n === 'NotFoundError' ? '找不到输入设备' : (n === 'NotAllowedError' ? '权限被拒绝' : String((e && e.message) || e)));
    return false;
  }
}
function stopMic() {
  if (mic) { try { mic.close(); } catch (_) {} }
  mic = null;
  micOn.value = false;
  liveF0.value = 0;
  liveConf.value = 0;
  liveRms.value = 0;
}

async function startRec() {
  if (!song.value) return;
  if (recId) await finishRec();
  scoreErr.value = '';
  exportMsg.value = '';
  recLoopUsed = false;
  recStartTime.value = curTime.value || 0;
  recTempo = Number(speed.value) || 1;
  try {
    const r = await window.api.singRecStart({ id: song.value.id, sampleRate: mic ? mic.sampleRate : (Number(audioState.settings.sampleRate) || 48000), startTime: recStartTime.value });
    if (!r || !r.ok) { scoreErr.value = (r && r.error) || '录音启动失败'; return; }
    recId = r.recId;
    recState.value = 'rec';
    recSec.value = 0;
    recStartAt = Date.now();
    if (mic) mic.startRec();
    if (recTimer) clearInterval(recTimer);
    recTimer = setInterval(() => { recSec.value = (Date.now() - recStartAt) / 1000; }, 200);
  } catch (e) { scoreErr.value = String(e.message || e); }
}

async function finishRec() {
  if (!recId) return;
  const id = recId;
  recId = '';
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (mic) mic.stopRec();
  await new Promise((r) => setTimeout(r, 140));
  recState.value = 'idle';
  let fin = null;
  try { fin = await window.api.singRecFinish({ recId: id }); } catch (e) { scoreErr.value = String(e.message || e); return; }
  if (!fin || !fin.ok) { if (fin && fin.error) scoreErr.value = fin.error; return; }
  recPath.value = fin.path;
  if ((fin.duration || 0) < 1.5) { scoreErr.value = '录音太短：唱 2 秒以上再停'; return; }
  if (recLoopUsed) { scoreErr.value = 'AB 循环练习不计分；关掉循环重唱一遍再评分'; await loadHistory(); return; }
  await runScore(fin.path);
}

async function runScore(path) {
  if (!song.value) return;
  scoreBusy.value = true;
  scoreErr.value = '';
  try {
    const r = await window.api.singScore({
      id: song.value.id, recPath: path,
      offsetMs: Number(audioState.settings.latencyOffsetMs) || 0,
      startTime: recStartTime.value,
      tempo: recTempo,
      difficulty: difficulty.value
    });
    if (r && r.ok) { score.value = r; scoreErr.value = ''; }
    else { scoreErr.value = (r && r.error) || '评分失败'; }
  } catch (e) { scoreErr.value = String(e.message || e); }
  scoreBusy.value = false;
  await loadHistory();
}

async function exportRec(kind, format, playIt) {
  if (!recPath.value || !song.value) return;
  const preset = exportPreset.value || 'off';
  const key = recPath.value + '|' + kind + '|' + format + '|' + preset;
  let r = (playIt && expCache.has(key)) ? expCache.get(key) : null;
  if (!r) {
    try { r = await window.api.singExportRec({ songId: song.value.id, recPath: recPath.value, kind, format, preset }); }
    catch (e) { r = { ok: false, error: String(e.message || e) }; }
    if (!r || !r.ok) { exportMsg.value = (r && r.error) || '导出失败'; return; }
    if (playIt) expCache.set(key, r);
  }
  exportMsg.value = '已导出：' + r.path;
  if (playIt) {
    try {
      if (replayAudio) replayAudio.pause();
      replayAudio = new Audio('wvmedia://out/' + encodeURIComponent(r.name));
      replayAudio.play().catch(() => {});
    } catch (_) {}
  }
}

async function replayHistory(h) {
  if (!h || !h.recPath) return;
  try {
    const r = await window.api.singExportRec({ songId: h.songId, recPath: h.recPath, kind: 'mix', format: 'wav' });
    if (!r || !r.ok) { exportMsg.value = (r && r.error) || '回放失败'; return; }
    if (replayAudio) replayAudio.pause();
    replayAudio = new Audio('wvmedia://out/' + encodeURIComponent(r.name));
    replayAudio.play().catch(() => {});
    exportMsg.value = '回放：' + r.name;
  } catch (e) { exportMsg.value = String(e.message || e); }
}

async function exportAiSing() {
  if (!song.value || !aiEntry.value) return;
  try {
    const r = await window.api.singSaveMix({ id: song.value.id, orig: 0, inst: song.value.hasInst ? 0.9 : 0, ai: 1, aiVocal: aiEntry.value.path });
    if (r && r.ok) exportMsg.value = '已导出 AI 演唱：' + r.path;
    else exportMsg.value = (r && r.error) || '导出失败';
  } catch (e) { exportMsg.value = String(e.message || e); }
}

const origEl = new Audio();
const instEl = new Audio();
const aiEl = new Audio();
for (const el of [origEl, instEl, aiEl]) { el.preload = 'auto'; el.preservesPitch = true; }
let tick = null;
let offs = [];

function fmtTime(s) {
  s = Math.max(0, Number(s) || 0);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}

const duration = computed(() => (song.value && song.value.duration) || origEl.duration || 0);
const lrc = computed(() => (song.value && Array.isArray(song.value.lrc) ? song.value.lrc : []));

// 最新生成的 AI 人声
const aiEntry = computed(() => {
  const list = (song.value && song.value.ai) || [];
  if (!list.length) return null;
  return list.slice().sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
});
const voiceName = computed(() => (aiEntry.value && (aiEntry.value.modelBase || '')) || '');

const songId = computed(() => (song.value && song.value.id) || '');
// 慢速版本（ffmpeg atempo 预渲染，保持音高）：slowFiles = { song, inst, 'ai:<文件名>': 'slow80_<文件名>' }
const slowFiles = ref(null);
const speedMsg = ref('');
function slowName(key, normal) {
  const sp = Number(speed.value) || 1;
  const sf = slowFiles.value;
  if (sp !== 1 && sf && sf[key]) return sf[key];
  return normal;
}
const origUrl = computed(() => (songId.value ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/' + encodeURIComponent(slowName('song', 'song.wav')) : ''));
const instUrl = computed(() => (songId.value && song.value.hasInst ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/' + encodeURIComponent(slowName('inst', 'inst.wav')) : ''));
const aiFile = computed(() => {
  const a = aiEntry.value;
  if (!a) return '';
  return a.file || String(a.path || '').split(/[\\/]/).pop() || '';
});
const aiUrl = computed(() => (songId.value && aiFile.value ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/' + encodeURIComponent(slowName('ai:' + aiFile.value, aiFile.value)) : ''));

const hasInst = computed(() => !!(song.value && song.value.hasInst));
const hasAi = computed(() => !!aiEntry.value);

const activeLine = computed(() => {
  const lines = lrc.value;
  if (!lines.length) return -1;
  const t = curTime.value - (lrcOffset.value || 0) / 1000;
  let idx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].t <= t + 0.03) idx = i; else break;
  }
  return idx;
});
const krcMode = computed(() => lrc.value.some((l) => l.words && l.words.length));

// KRC 逐字：当前唱到的字下标（-1 = 还没到第一个字）
function wordIdx(line) {
  if (!line || !line.words || !line.words.length) return -1;
  const t = curTime.value - (lrcOffset.value || 0) / 1000 + 0.02;
  let idx = -1;
  for (let i = 0; i < line.words.length; i += 1) {
    if (line.words[i].t <= t) idx = i; else break;
  }
  return idx;
}
// KRC 逐字评分：score.lines[i].words[wi] = { score, ok }
const scoreByLine = computed(() => {
  const map = {};
  const sc = score.value;
  if (sc && Array.isArray(sc.lines)) {
    sc.lines.forEach((ln, i) => { if (ln && Array.isArray(ln.words) && ln.words.length) map[i] = ln.words; });
  }
  return map;
});
function wordScoreCls(i, wi) {
  const arr = scoreByLine.value[i];
  const w = arr && arr[wi];
  if (!w || w.score == null) return {};
  return w.ok ? { good: true } : { bad: true };
}

const MODE_LIST = [
  { id: 'self', label: '自己唱', hint: '伴奏播放 + 麦克风开：实时音高对比，唱完自动评分' },
  { id: 'ai', label: 'AI 演唱', hint: 'AI 人声 + 伴奏，麦克风关闭；可以切回原唱，可导出 AI 演唱' },
  { id: 'duet', label: 'AI 跟唱', hint: '伴奏 + AI 导唱（默认 60%），跟着学唱并评分' }
];
const modeHint = computed(() => (MODE_LIST.find((m) => m.id === mode.value) || {}).hint || '');

watch(mode, async () => {
  beatTip.value = '';
  beatState.prevTv = false;
  beatState.prevUv = false;
  beatState.onset = null;
  if (playing.value) {
    origEl.pause(); instEl.pause(); aiEl.pause();
    playing.value = false;
    await finishRec();
  }
  if (!micMode.value) stopMic();
  else ensureTarget();
});

let pendingSeekSong = null;
watch([origUrl, instUrl, aiUrl], () => {
  const prevT = curTime.value;
  if (origEl.src && origUrl.value && origEl.src !== origUrl.value) pendingSeekSong = prevT;
  setElSrc(origEl, origUrl.value);
  setElSrc(instEl, instUrl.value);
  setElSrc(aiEl, aiUrl.value);
  applyMix();
  applyRate();
});

watch([mode, guideVol, aiAsOriginal, mixBus], () => { applyMix(); }, { deep: true });
watch(speed, async (sp) => {
  if (!song.value) return;
  if (Number(sp) === 1) { slowFiles.value = null; speedMsg.value = ''; return; }
  speedMsg.value = '正在准备 ' + sp + 'x 慢速音轨（保持音高）…';
  try {
    const r = await window.api.singRenderSlow({ id: songId.value, factor: Number(sp) });
    if (r && r.ok) { slowFiles.value = r.files || {}; speedMsg.value = ''; }
    else { slowFiles.value = null; speedMsg.value = (r && r.error) || '慢速渲染失败，已回到原速'; speed.value = 1; }
  } catch (e) { slowFiles.value = null; speedMsg.value = '慢速渲染失败：' + (e.message || e) + '，已回到原速'; speed.value = 1; }
});

watch(activeLine, async (idx) => {
  if (tab.value !== 'lyrics' || !playing.value || idx < 0) return;
  await nextTick();
  const box = document.querySelector('.stage-lyrics');
  const el = document.querySelector('.stage-lyrics .lyr.active');
  if (box && el) {
    const top = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }
});

function setElSrc(el, url) {
  if (!url) {
    if (el.src) { el.pause(); el.removeAttribute('src'); el.load(); }
    return;
  }
  if (el.src !== url) {
    el.src = url;
    try { el.load(); } catch (_) {}
  }
}

const mixRamps = new WeakMap();
function rampVolume(el, target, ms = 200) {
  if (!el) return;
  const t = Math.max(0, Math.min(1, Number(target) || 0));
  const cur = (typeof el.volume === 'number' && Number.isFinite(el.volume)) ? el.volume : 0;
  if (Math.abs(cur - t) < 0.002) { try { el.volume = t; } catch (_) {} return; }
  const prev = mixRamps.get(el);
  if (prev && prev.raf) cancelAnimationFrame(prev.raf);
  const t0 = performance.now();
  const from = cur;
  const st = { raf: 0 };
  const step = (now) => {
    const k = Math.min(1, (now - t0) / ms);
    try { el.volume = from + (t - from) * k; } catch (_) {}
    if (k < 1) st.raf = requestAnimationFrame(step);
    else { st.raf = 0; try { el.volume = t; } catch (_) {} }
  };
  st.raf = requestAnimationFrame(step);
  mixRamps.set(el, st);
}
function applyMix() {
  // 模式权重（规格）：自己唱 伴奏 1.0；AI演唱 伴奏 0.8 + AI人声 1.0；AI跟唱 伴奏 0.7 + 导唱(默认 60%) + 自己 1.0
  // 再乘以混音总线各分轨音量；切换用约 200ms 的 rAF 渐变防咔哒
  const m = mode.value;
  const inst = hasInst.value;
  const bus = mixBus.value;
  let wOrig = 0;
  let wInst = 0;
  let wAi = 0;
  if (m === 'self') {
    if (inst) wInst = 1.0; else wOrig = 1.0;
  } else if (m === 'ai') {
    if (aiAsOriginal.value || !hasAi.value) wOrig = 1.0;
    else { wInst = inst ? 0.8 : 0; wAi = 1.0; }
  } else {
    if (!hasAi.value) wOrig = 1.0;
    else { wInst = inst ? 0.7 : 0; wAi = (Number(guideVol.value) || 0) / 100; }
  }
  rampVolume(origEl, wOrig);
  rampVolume(instEl, wInst * (Number(bus.inst) || 0));
  rampVolume(aiEl, wAi * (Number(bus.ai) || 0));
  // 「自己」与「混响」总线：走输入监听（设置 → 音频 → 输入监听 打开时生效），带跟随门限
  updateMonitor();
}
// 跟随门限：未进拍/无声时压低监听人声，进拍后恢复
function computeFollowGate() {
  if (!playing.value) return 0.2;
  if (liveVoiced.value) return 1;
  if (targetHzNow.value > 0) return 0.35;
  return 0.25;
}
function updateMonitor() {
  if (!mic || typeof mic.setMonitorLevels !== 'function') return;
  const monitorOn = !!audioState.settings.monitor;
  const m = mode.value;
  const selfW = (m === 'self' || m === 'duet') ? 1.0 : 0;
  const bus = mixBus.value;
  const gate = computeFollowGate();
  followGate.value = gate;
  const selfVol = Math.max(0, Math.min(1, Number(bus.self) || 0));
  const rev = Math.max(0, Math.min(1, Number(bus.reverb) || 0));
  const base = monitorOn ? 0.6 * selfW * selfVol : 0;
  const dry = base * gate;
  const wet = monitorOn ? 0.7 * selfW * selfVol * rev * gate : 0;
  try { mic.setMonitorLevels(dry, wet); } catch (_) {}
}

function applyRate() {
  // 慢速用 ffmpeg atempo 预渲染的文件（音高不变），播放元素本身保持 1.0 倍速
  const r = 1;
  for (const el of [origEl, instEl, aiEl]) {
    try {
      el.preservesPitch = true;
      el.mozPreservesPitch = true;
      el.webkitPreservesPitch = true;
      el.playbackRate = r;
    } catch (_) {}
  }
}
// 慢速文件时长 = 原时长 / factor：media 时间 → 歌曲时间
function mediaToSong(m) { return (Number(m) || 0) * (Number(speed.value) || 1); }
function songToMedia(t) { return (Number(t) || 0) / (Math.max(0.1, Number(speed.value) || 1)); }

function syncFollowers() {
  const t = origEl.currentTime;
  for (const el of [instEl, aiEl]) {
    if (!el.src) continue;
    if (Math.abs(el.currentTime - t) > 0.07) { try { el.currentTime = t; } catch (_) {} }
  }
}

function tickFn() {
  if (floatOpen.value) pushFloat();
  if (!playing.value) return;
  curTime.value = mediaToSong(origEl.currentTime || 0);
  syncFollowers();
  if (instEl.src && instEl.paused) instEl.play().catch(() => {});
  if (aiEl.src && aiEl.paused) aiEl.play().catch(() => {});
  if (loopOn.value && loopA.value != null && loopB.value != null && loopB.value > loopA.value) {
    if (curTime.value >= loopB.value - 0.03) { recLoopUsed = recLoopUsed || !!recId; seekTo(loopA.value); }
  }
  pushFloat();
}
origEl.addEventListener('timeupdate', () => { curTime.value = mediaToSong(origEl.currentTime || 0); });
origEl.addEventListener('loadedmetadata', () => {
  if (pendingSeekSong != null) {
    const t = pendingSeekSong;
    pendingSeekSong = null;
    seekTo(t);
  }
});
origEl.addEventListener('ended', () => {
  playing.value = false;
  for (const el of [instEl, aiEl]) { try { el.pause(); } catch (_) {} }
  finishRec();
});

async function togglePlay() {
  if (!song.value) return;
  if (playing.value) {
    origEl.pause(); instEl.pause(); aiEl.pause();
    playing.value = false;
    if (mic && mic.suspendInput) mic.suspendInput(true);
    await finishRec();
    pushFloat();
    return;
  }
  if (micMode.value) {
    ensureTarget();
    const ok = await ensureMic();
    if (mic && mic.suspendInput) mic.suspendInput(false);
    if (ok) await startRec();
  }
  applyMix();
  applyRate();
  // 到结尾再按播放 → 从头
  if (origEl.duration && origEl.currentTime >= origEl.duration - 0.05) { origEl.currentTime = 0; try { instEl.currentTime = 0; aiEl.currentTime = 0; } catch (_) {} }
  try { await origEl.play(); } catch (_) {}
  for (const el of [instEl, aiEl]) {
    if (!el.src) continue;
    try { el.currentTime = origEl.currentTime; } catch (_) {}
    try { await el.play(); } catch (_) {}
  }
  playing.value = true;
  pushFloat();
}

function seekTo(t) {
  const dur = duration.value || 0;
  const target = Math.max(0, Math.min(dur || t, Number(t) || 0));
  if (recId && Math.abs(target - (curTime.value || 0)) > 0.4) recLoopUsed = true;
  // 跳转时短暂挂起麦克风输入，避免爆音
  if (mic && mic.suspendInput && playing.value) {
    mic.suspendInput(true);
    setTimeout(() => { try { if (mic) mic.suspendInput(false); } catch (_) {} }, 70);
  }
  const media = songToMedia(target);
  for (const el of [origEl, instEl, aiEl]) {
    if (!el.src) continue;
    try { el.currentTime = media; } catch (_) {}
  }
  curTime.value = target;
  pushFloat();
}

function onSeek(e) { seekTo(Number(e.target.value) || 0); }

function restart() {
  seekTo(0);
  if (!playing.value) togglePlay();
}

function jumpLine(l) {
  seekTo(Math.max(0, l.t + (lrcOffset.value || 0) / 1000));
}

// ---- AB 循环 ----
const aPct = computed(() => (loopA.value != null && duration.value ? (loopA.value / duration.value) * 100 : null));
const bPct = computed(() => (loopB.value != null && duration.value ? (loopB.value / duration.value) * 100 : null));
function setA() {
  loopA.value = curTime.value;
  if (loopB.value != null && loopB.value <= loopA.value + 0.5) loopB.value = null;
  if (loopA.value != null && loopB.value != null) loopOn.value = true;
}
function setB() {
  loopB.value = curTime.value;
  if (loopA.value != null && loopA.value < loopB.value - 0.5) loopOn.value = true;
}
function clearLoop() { loopA.value = null; loopB.value = null; loopOn.value = false; }

// ---- 歌词偏移 ----
function shiftOffset(ms) {
  lrcOffset.value = Math.max(-5000, Math.min(5000, (lrcOffset.value || 0) + ms));
}

// ---- 歌词弹层 ----
function openPaste() { pasteText.value = ''; pasteOpen.value = true; }
async function savePaste() {
  if (!song.value) return;
  const r = await window.api.singSetLrc({ id: song.value.id, text: pasteText.value });
  if (!r || !r.ok) { error.value = (r && r.error) || '保存失败'; return; }
  pasteOpen.value = false;
  await reloadSong();
  if (!r.lrc.length) error.value = '没有解析出带时间的歌词行（需要 [mm:ss.xx] 格式）';
}
async function pickLrc() {
  if (!song.value) return;
  const r = await window.api.singImportLrc({ id: song.value.id });
  if (r && r.canceled) return;
  if (!r || !r.ok) { error.value = (r && r.error) || '导入歌词失败'; return; }
  await reloadSong();
}
async function openSearch() {
  searchKeyword.value = (song.value && song.value.name) || '';
  searchItems.value = [];
  searchMsg.value = '';
  searchOpen.value = true;
}
async function doSearch() {
  if (!searchKeyword.value.trim() || searchBusy.value) return;
  searchBusy.value = true;
  searchMsg.value = '搜索中…';
  searchTried.value = [];
  try {
    const r = await window.api.singSearchLrc({ keyword: searchKeyword.value.trim(), provider: lrcProvider.value });
    if (r && Array.isArray(r.tried)) searchTried.value = r.tried;
    if (!r || !r.ok) { searchItems.value = []; searchMsg.value = (r && r.error) || '搜索失败，可手动粘贴 LRC'; }
    else { searchItems.value = r.items || []; searchProvider.value = r.provider || ''; searchMsg.value = r.items && r.items.length ? '' : '没搜到，换个关键词，或手动粘贴 LRC'; }
  } catch (e) { searchMsg.value = String(e.message || e); }
  finally { searchBusy.value = false; }
}
async function useSearchItem(item) {
  if (!song.value) return;
  searchMsg.value = '正在取歌词…';
  try {
    const r = await window.api.singFetchLrc({ provider: item.provider || searchProvider.value, id: item.id, keyword: item.keyword || searchKeyword.value.trim() });
    if (!r || !r.ok) { searchMsg.value = (r && r.error) || '取歌词失败，可手动粘贴 LRC'; return; }
    let w = null;
    if (r.krc && Array.isArray(r.lines) && r.lines.length) {
      w = await window.api.singSetLrcLines({ id: song.value.id, lines: r.lines });
    } else if (r.text) {
      w = await window.api.singSetLrc({ id: song.value.id, text: r.text });
    } else { searchMsg.value = '返回的歌词为空，可手动粘贴 LRC'; return; }
    if (!w || !w.ok) { searchMsg.value = (w && w.error) || '保存失败'; return; }
    searchOpen.value = false;
    await reloadSong();
    targetF0.value = null;
    score.value = null;
  } catch (e) { searchMsg.value = String(e.message || e); }
}

// ---- 歌词编辑器（改文本 / 逐行时间戳 ±ms 或拖动 / 整体偏移 / 保存 lyrics.lrc） ----
function openLyricEditor() {
  if (!song.value) return;
  lyricEditMsg.value = '';
  const lines = lrc.value || [];
  lyricDraft.value = lines.length
    ? lines.map((l) => ({ t: Number(l.t) || 0, text: String(l.text || '') }))
    : [{ t: 0, text: '' }];
  lyricEditOpen.value = true;
}
function addLyricDraft() {
  const d = lyricDraft.value;
  const lastT = d.length ? Number(d[d.length - 1].t) || 0 : 0;
  const dur = duration.value || 0;
  d.push({ t: Math.min(dur || (lastT + 3), lastT + 3), text: '' });
}
function removeLyricDraft(i) { lyricDraft.value.splice(i, 1); }
function setLyricDraftTime(i, v) {
  const sec = Math.max(0, Number(v) || 0);
  lyricDraft.value[i].t = Math.round(sec * 1000) / 1000;
}
function nudgeLyricDraftTime(i, ms) {
  const d = lyricDraft.value[i];
  if (!d) return;
  d.t = Math.max(0, Math.round((Number(d.t) + ms / 1000) * 1000) / 1000);
}
function shiftLyricDraft(ms) {
  const delta = ms / 1000;
  for (const l of lyricDraft.value) l.t = Math.max(0, Math.round((Number(l.t) + delta) * 1000) / 1000);
}
async function saveLyricDraft() {
  if (!song.value || lyricSaving.value) return;
  const lines = lyricDraft.value
    .map((l) => ({ t: Math.max(0, Number(l.t) || 0), text: String(l.text || '').trim() }))
    .filter((l) => l.text)
    .sort((a, b) => a.t - b.t);
  if (!lines.length) { lyricEditMsg.value = '至少保留一行非空歌词再保存'; return; }
  lyricSaving.value = true;
  lyricEditMsg.value = '';
  try {
    const r = await window.api.singSetLrcLines({ id: song.value.id, lines });
    if (!r || !r.ok) { lyricEditMsg.value = (r && r.error) || '保存失败'; return; }
    await reloadSong();
    targetF0.value = null;
    score.value = null;
    lyricEditOpen.value = false;
    exportMsg.value = '歌词已保存到 ' + (r.path || 'lyrics.lrc');
  } catch (e) { lyricEditMsg.value = String(e.message || e); }
  finally { lyricSaving.value = false; }
}

// ---- 环境检查（启动时） / 缓存时间戳 ----
async function checkEnv() {
  try {
    const r = await window.api.envCheck();
    if (r && r.ok) { envCheck.value = r; stampCache('envAt'); }
  } catch (_) {}
}
function openSettingsForEnv() {
  window.dispatchEvent(new CustomEvent('vs-open-settings', { detail: { section: 'env' } }));
}

// ---- 歌曲 ----
async function reloadSong() {
  if (!song.value) return;
  const st = await window.api.singLoad({ id: song.value.id });
  if (st && st.ok) song.value = st;
}

async function refreshSongs() {
  try {
    const r = await window.api.singCacheInfo();
    if (r && r.ok) {
      songs.value = (r.items || []).filter((s) => s.hasSong);
      stampCache('songs');
      songsSyncAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (currentId.value && !songs.value.some((s) => s.id === currentId.value)) currentId.value = '';
      return true;
    }
  } catch (_) {}
  return false;
}

async function loadSong(id) {
  if (!id) { song.value = null; return; }
  stopAudio();
  stopMic(); // 切歌：挂起/释放上一首的麦克风输入，避免爆音与设备占用
  if (recId) { try { await window.api.singRecCancel({ recId }); } catch (_) {} recId = ''; }
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  recState.value = 'idle';
  score.value = null;
  scoreErr.value = '';
  exportMsg.value = '';
  recPath.value = '';
  targetF0.value = null;
  targetMsg.value = '';
  beatTip.value = '';
  const st = await window.api.singLoad({ id });
  if (!st || !st.ok) { error.value = (st && st.error) || '载入失败'; return; }
  song.value = st;
  currentId.value = id;
  curTime.value = 0;
  clearLoop();
  error.value = '';
  if (micMode.value) ensureTarget();
  loadPitchAdvice();
}

function stopAudio() {
  playing.value = false;
  for (const el of [origEl, instEl, aiEl]) { try { el.pause(); } catch (_) {} }
}

const prepText = computed(() => {
  if (!preparing.value) return '';
  const m = { separating: '分离人声/伴奏…', converting: 'RVC 转换音色…', done: '完成' };
  return (m[prepStage.value] || '处理中…') + (prepMsg.value ? ' ' + prepMsg.value : '');
});

async function prepareSong() {
  if (!song.value || preparing.value) return;
  error.value = '';
  const info2 = await window.api.rvcInfo();
  if (info2 && info2.ok) info.value = info2;
  let model = '';
  const models = (info.value.models || []);
  if (models.length) {
    try {
      const h = await window.api.coverHistory();
      const last = h && h.last && h.last.model;
      if (last && models.some((m) => m.path === last)) model = last;
    } catch (_) {}
    if (!model) model = models[0].path;
  }
  if (!model) { error.value = '没有可用的音色模型，先去翻唱页导入模型'; return; }
  const base = String(model).replace(/^.*[\\/]/, '').replace(/\.pth$/i, '').toLowerCase();
  const idx = (info.value.indices || []).find((i) => String(i.name || '').toLowerCase().includes(base));
  preparing.value = true;
  prepStage.value = 'separating';
  prepMsg.value = '';
  try {
    const r = await window.api.singPrepare({ id: song.value.id, model, index: idx ? idx.path : '', indexRate: Number(idxRate.value), protect: Number(idxProtect.value), indexK: Number(idxK.value), pitch: Number(pitchShift.value) || 0 });
    if (!r || !r.ok) { error.value = (r && r.error) || '准备失败'; return; }
    targetF0.value = null;
    await reloadSong();
    await refreshSongs();
    if (micMode.value) ensureTarget();
    loadPitchAdvice();
  } catch (e) { error.value = String(e.message || e); }
  finally { preparing.value = false; prepStage.value = ''; prepMsg.value = ''; }
}

async function importSong() {
  if (importing.value) return;
  importing.value = true;
  error.value = '';
  try {
    const r = await window.api.singImport();
    if (r && r.canceled) return;
    if (!r || !r.ok) { error.value = (r && r.error) || '导入失败'; return; }
    await refreshSongs();
    await loadSong(r.id);
    if (!r.hasInst || !(r.ai || []).length) await prepareSong();
  } catch (e) { error.value = String(e.message || e); }
  finally { importing.value = false; }
}

// ---- 全屏 ----
function toggleFullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  } catch (_) {}
}
function onFsChange() { fullscreen.value = !!document.fullscreenElement; }

function openAudioSettings() {
  audioState.audioFocus = true;
  window.dispatchEvent(new CustomEvent('vs-open-settings', { detail: { section: 'audio' } }));
}

async function applyOutputSink() {
  const id = audioState.settings.outputId || '';
  let failed = '';
  for (const el of [origEl, instEl, aiEl]) {
    const r = await applySinkId(el, id);
    if (!r.ok) {
      failed = r.error || 'setSinkId 失败';
      if (id) { try { await el.setSinkId(''); } catch (_) {} }
    }
  }
  if (failed && id) {
    try { await saveAudioSettings({ outputId: '' }); } catch (_) {}
    audioNote.value = '所选输出设备不可用，已回退系统默认：' + failed;
  } else {
    audioNote.value = '';
  }
}

async function onDeviceChange() {
  await refreshAudioDevices();
  let changed = false;
  if (audioState.settings.outputId && !audioState.outputs.some((o) => o.deviceId === audioState.settings.outputId)) {
    await saveAudioSettings({ outputId: '' });
    changed = true;
  }
  if (audioState.settings.inputId && !audioState.inputs.some((o) => o.deviceId === audioState.settings.inputId)) {
    await saveAudioSettings({ inputId: '' });
    changed = true;
  }
  await applyOutputSink();
  audioNote.value = changed ? '设备已断开，自动回退到系统默认' : (audioNote.value || '');
}

onMounted(async () => {
  document.addEventListener('fullscreenchange', onFsChange);
  tick = setInterval(tickFn, 120);
  // 调试钩子（仅当 URL hash 带 debug 时）：给自动化测试读三轨音量/倍速
  if (String(location.hash || '').includes('debug')) {
    window.__stageDbg = { origEl, instEl, aiEl };
  }
  offs.push(window.api.on('sing:progress', (p) => {
    if (!preparing.value) return;
    prepStage.value = p.stage || prepStage.value;
    prepMsg.value = p.message || '';
  }));
  floatOffs.push(window.api.on('float:status', (st) => {
    if (!st) return;
    floatOpen.value = !!st.open;
    floatLocked.value = !!st.locked;
  }));
  await refreshFloatState();
  await loadAudioState();
  await applyOutputSink();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
  }
  await refreshSongs();
  let id = '';
  try {
    const cfg = await window.api.configGet();
    if (cfg && cfg.singLast) id = cfg.singLast;
    if (cfg && ['loose', 'standard', 'strict'].includes(cfg.singDifficulty)) difficulty.value = cfg.singDifficulty;
    if (cfg && ['off', 'clean', 'pop', 'studio'].includes(cfg.singPreset)) exportPreset.value = cfg.singPreset;
    if (cfg && ['auto', 'netease', 'kugou'].includes(cfg.singLrcProvider)) lrcProvider.value = cfg.singLrcProvider;
  } catch (_) {}
  await loadHistory();
  pitchLoop();
  checkEnv();
  if (id && songs.value.some((s) => s.id === id)) currentId.value = id;
  else {
    const ready = songs.value.find((s) => s.ai && s.ai.length) || songs.value.find((s) => s.hasInst) || songs.value[0];
    if (ready) currentId.value = ready.id;
  }
  if (currentId.value) await loadSong(currentId.value);
});

onUnmounted(() => {
  document.removeEventListener('fullscreenchange', onFsChange);
  if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
    navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
  }
  if (pitchRaf) { cancelAnimationFrame(pitchRaf); pitchRaf = 0; }
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (recId) { try { window.api.singRecCancel({ recId }); } catch (_) {} recId = ''; }
  if (beatState.tipTimer) { clearTimeout(beatState.tipTimer); beatState.tipTimer = 0; }
  stopMic();
  if (replayAudio) { try { replayAudio.pause(); } catch (_) {} replayAudio = null; }
  offs.forEach((f) => f && f());
  floatOffs.forEach((f) => f && f());
  floatOffs = [];
  if (tick) { clearInterval(tick); tick = null; }
  stopAudio();
  for (const el of [origEl, instEl, aiEl]) { try { el.removeAttribute('src'); el.load(); } catch (_) {} }
});
</script>

<template>
  <div v-if="stageLocked" class="stage-lock-page">
    <div class="stage-lock-card">
      <div class="stage-lock-icon">🔒</div>
      <div class="stage-lock-title">舞台已锁定</div>
      <div class="stage-lock-sub">输入密码后进入舞台 / 跟唱</div>
      <input ref="stagePwdInput" class="stage-lock-inp" type="password" v-model="stagePwd" @keyup.enter="unlockStage" placeholder="请输入密码" autocomplete="off" />
      <div class="stage-lock-err" v-if="stagePwdErr">{{ stagePwdErr }}</div>
      <button class="btn primary stage-lock-btn" @click="unlockStage">解锁</button>
    </div>
  </div>
  <div v-else class="stage-wrap">
    <header class="stage-top">
      <div class="stage-song">
        <div class="stage-title">{{ song ? song.name : '舞台' }}</div>
        <div class="stage-meta" v-if="song">
          <span>{{ fmtTime(duration) }}</span>
          <span class="sep-dot">·</span>
          <span>{{ voiceName ? ('音色 ' + voiceName) : '还没有 AI 人声' }}</span>
          <span class="sep-dot">·</span>
          <span>{{ song.hasInst ? '已分离' : '未分离' }}</span>
          <span class="sep-dot" v-if="songsSyncAt">·</span>
          <span class="muted" v-if="songsSyncAt">歌曲缓存 · 上次同步 {{ songsSyncAt }}</span>
        </div>
        <div class="stage-meta" v-else>选择一首歌开始</div>
      </div>
      <div class="stage-top-actions">
        <input class="inp song-search" v-model="songQuery" placeholder="搜歌…" title="在已准备的歌曲里按名字搜索（离线）" />
        <select class="sel" v-model="currentId" @change="loadSong(currentId)">
          <option value="">选择已准备的歌…</option>
          <option v-for="s in filteredSongs" :key="s.id" :value="s.id">{{ s.name }} · {{ fmtTime(s.duration) }}</option>
        </select>
        <button class="btn" :disabled="importing || preparing" @click="importSong">{{ importing ? '导入中…' : '导入歌曲…' }}</button>
        <button class="btn" :disabled="!song || preparing" @click="prepareSong">{{ preparing ? '准备中…' : '准备 AI 人声' }}</button>
        <button class="btn" @click="toggleFullscreen">{{ fullscreen ? '退出全屏' : '全屏' }}</button>
        <button class="btn" @click="lockStage" title="锁定舞台">锁定</button>
      </div>
    </header>

    <div class="stage-tabs">
      <button class="tab" :class="{ on: tab === 'lyrics' }" @click="tab = 'lyrics'">歌词</button>
      <button class="tab" :class="{ on: tab === 'disc' }" @click="tab = 'disc'">唱片</button>
      <span class="krc-tag" v-if="krcMode">逐字歌词</span>
      <div class="tabs-gap"></div>
      <button class="btn mini" :class="{ on: idxAdvOpen }" @click="idxAdvOpen = !idxAdvOpen">索引参数</button>
      <button class="btn mini" :class="{ on: histOpen }" @click="toggleHist">历史{{ history.length ? ' ' + history.length : '' }}</button>
      <button class="btn mini" :class="{ on: floatOpen }" @click="toggleFloat">{{ floatOpen ? '关闭悬浮歌词' : '悬浮歌词' }}</button>
      <button class="btn mini" v-if="floatOpen" @click="toggleFloatLock">{{ floatLocked ? '解锁悬浮' : '锁定悬浮' }}</button>
      <button class="btn mini" v-if="lrc.length" @click="pickLrc">换歌词</button>
      <button class="btn mini" v-if="lrc.length" :disabled="!song" @click="openLyricEditor">编辑歌词</button>
      <div class="offset-box" title="歌词整体提前/延后（毫秒）：负数 = 提前">
        <span class="muted small">偏移</span>
        <button class="btn mini" @click="shiftOffset(-100)">−100</button>
        <input class="num" type="number" step="50" min="-5000" max="5000" v-model.number="lrcOffset" />
        <button class="btn mini" @click="shiftOffset(100)">+100</button>
        <span class="muted small">ms</span>
      </div>
    </div>

    <div class="stage-prep" v-if="preparing">{{ prepText }}</div>
    <div class="stage-prep" v-if="speedMsg">{{ speedMsg }}</div>
    <div class="stage-err" v-if="error">{{ error }}</div>
    <div class="env-banner small" v-if="envProblems.length">
      <b>环境检查：</b>{{ envProblems.map((c) => c.title + '（' + c.detail + '）').join('；') }}
      <button class="btn mini" @click="openSettingsForEnv">去补齐 / 查看</button>
    </div>

    <section class="pitch-panel" v-if="micMode && song">
      <canvas class="pitch-cv" ref="pitchCv" v-show="micOn"></canvas>
      <div class="pitch-info">
        <template v-if="micOn">
          <span>目标 <b class="mono">{{ targetHzNow ? Math.round(targetHzNow) + ' Hz' : '—' }}</b></span>
          <span>你 <b class="mono" :class="'ps-' + pitchState">{{ liveHz ? Math.round(liveHz) + ' Hz' : '—' }}</b></span>
          <span class="pitch-tag" :class="'ps-' + pitchState" v-if="pitchText">{{ pitchText }}</span>
          <span class="beat-tag" v-if="beatTip">{{ beatTip }}</span>
          <span class="rec-tag" v-if="recState === 'rec'">REC {{ recSec.toFixed(1) }}s</span>
        </template>
        <span class="muted small" v-else-if="targetBusy">正在分析目标音高…</span>
        <span class="muted small" v-else>{{ targetMsg || '开唱后在这里显示实时音高（目标 vs 你）与进拍提示' }}</span>
        <span class="small" style="color: var(--err)" v-if="micErr">{{ micErr }}</span>
      </div>
    </section>

    <div class="pitch-advice" v-if="pitchAdvice && pitchAdvice.ok && (pitchAdvice.mode === 'voice' || pitchAdvice.shift !== 0 || pitchShift !== 0)">
      <span class="muted small">智能推荐</span>
      <b class="mono">{{ pitchAdvice.shift > 0 ? '+' : '' }}{{ pitchAdvice.shift }} 半音</b>
      <span class="muted small">歌曲中位 {{ pitchAdvice.median }} Hz<template v-if="pitchAdvice.ref_median"> · 音色中位 {{ pitchAdvice.ref_median }} Hz</template></span>
      <span class="muted small" v-if="pitchShift === pitchAdvice.shift">已应用（重新准备 AI 人声后生效）</span>
      <button class="btn mini" v-else :disabled="preparing" @click="applyPitchAdvice">一键应用</button>
    </div>

    <main class="stage-mid" v-if="tab === 'lyrics'">
      <div class="stage-lyrics" v-if="lrc.length">
        <button v-for="(l, i) in lrc" :key="i" class="lyr" :class="{ active: i === activeLine, passed: i < activeLine, weak: weakLines.has(i) }" @click="jumpLine(l)">
          <span class="lyr-t mono">{{ fmtTime(l.t) }}</span>
          <span class="lyr-text">
            <template v-if="i === activeLine && l.words && l.words.length">
              <span v-for="(w, wi) in l.words" :key="wi" class="krc-w" :class="[{ sung: wi < wordIdx(l), on: wi === wordIdx(l) }, wordScoreCls(i, wi)]">{{ w.w }}</span>
            </template>
            <template v-else>{{ l.text || '…' }}</template>
          </span>
        </button>
      </div>
      <EmptyState v-else title="这首还没有歌词" reason="可以导入 LRC / KRC 文件、粘贴 LRC、联网搜词，或者先不看词直接唱">
        <button class="btn primary" :disabled="!song" @click="pickLrc">选择歌词文件</button>
        <button class="btn" :disabled="!song" @click="openPaste">粘贴歌词</button>
        <button class="btn" :disabled="!song" @click="openSearch">联网搜词</button>
        <button class="btn" :disabled="!song" @click="openLyricEditor">手动写歌词</button>
      </EmptyState>
    </main>

    <main class="stage-mid" v-else>
      <div class="disc-wrap">
        <div class="disc" :class="{ spin: playing }">
          <div class="disc-groove"></div>
          <div class="disc-label">
            <div class="disc-name">{{ song ? song.name : '—' }}</div>
            <div class="disc-sub">{{ voiceName || '原曲' }}</div>
          </div>
        </div>
        <div class="disc-hint muted small">{{ playing ? '播放中…' : '按下方播放开始' }}</div>
      </div>
    </main>

    <section class="score-card" v-if="score || scoreBusy || scoreErr">
      <div class="sc-head" v-if="score">
        <span class="sc-total">{{ score.total }}</span>
        <span class="sc-grade" :class="'g-' + score.grade">{{ score.grade }}</span>
        <span class="sc-sub muted small">音准 {{ score.pitch }} · 节奏 {{ score.rhythm }} · 完整度 {{ score.completeness }} · 稳定度 {{ score.stability }}</span>
        <span class="tabs-gap"></span>
        <select class="sel mini-sel" v-model="exportPreset" title="人声预设（导出 / 试听时应用）">
          <option value="off">原声（关闭预设）</option>
          <option value="clean">清唱（压缩/限幅）</option>
          <option value="pop">流行（EQ/轻混响）</option>
          <option value="studio">录音棚（EQ/混响/压缩）</option>
        </select>
        <button class="btn mini" @click="exportRec('vocal', 'wav', true)">试听清唱</button>
        <button class="btn mini" @click="exportRec('mix', 'wav', true)">试听混音</button>
        <button class="btn mini" @click="exportRec('vocal', 'm4a', false)">清唱 m4a</button>
        <button class="btn mini" @click="exportRec('mix', 'm4a', false)">混音 m4a</button>
      </div>
      <div class="sc-busy muted small" v-if="scoreBusy">正在评分…（对齐音高曲线，约几秒）</div>
      <div class="sc-err small" style="color: var(--err)" v-if="scoreErr">{{ scoreErr }}</div>
      <div class="sc-lines" v-if="score && score.lines && score.lines.length">
        <button v-for="(ln, i) in score.lines" :key="i" class="sc-line" :class="{ weak: !ln.ok }" @click="seekTo(ln.t)">
          {{ i + 1 }}. {{ ln.score == null ? '—' : ln.score }}
        </button>
      </div>
    </section>
    <div class="export-line muted small" v-if="exportMsg">{{ exportMsg }}</div>

    <section class="hist-card" v-if="histOpen">
      <div class="hist-head">
        <span>最近跟唱 <em class="muted small" style="font-style:normal;font-weight:400">离线数据{{ historySyncAt ? ' · 上次同步 ' + historySyncAt : '' }}</em></span>
        <button class="btn mini" @click="loadHistory">刷新</button>
        <button class="btn mini" :disabled="!history.length" @click="clearHistory">清空</button>
        <button class="btn mini" @click="histOpen = false">收起</button>
      </div>
      <div class="hist-list" v-if="history.length">
        <button v-for="h in history.slice(0, 8)" :key="h.ts" class="hist-row" @click="replayHistory(h)">
          <span class="mono hist-ts">{{ fmtHist(h.ts) }}</span>
          <span class="ellipsis hist-name">{{ h.songName || '—' }}</span>
          <span class="mono hist-score">{{ h.total != null ? (h.total + ' 分 ' + (h.grade || '')) : '未评分' }}</span>
        </button>
      </div>
      <div class="muted small" v-else>还没有跟唱记录，唱完一首会自动出现在这里</div>
    </section>

    <footer class="stage-bottom">
      <div class="bar-row">
        <span class="mono time">{{ fmtTime(curTime) }}</span>
        <div class="bar-wrap">
          <div class="ab-region" v-if="aPct != null && bPct != null" :style="{ left: Math.min(aPct, bPct) + '%', width: Math.abs(bPct - aPct) + '%' }"></div>
          <div class="ab-mark a" v-if="aPct != null" :style="{ left: aPct + '%' }">A</div>
          <div class="ab-mark b" v-if="bPct != null" :style="{ left: bPct + '%' }">B</div>
          <input class="seek" type="range" min="0" :max="duration || 1" step="0.05" :value="curTime" :disabled="!song" @input="onSeek" />
        </div>
        <span class="mono time">{{ fmtTime(duration) }}</span>
      </div>

      <div class="mode-row">
        <div class="modes">
          <button v-for="m in MODE_LIST" :key="m.id" class="mode-btn" :class="{ on: mode === m.id }" :disabled="!song" @click="mode = m.id">{{ m.label }}</button>
        </div>
        <label class="chk" v-if="mode === 'ai' && hasAi">
          <input type="checkbox" v-model="aiAsOriginal" /> 切原唱
        </label>
        <div class="guide-box" v-if="mode === 'duet' && hasAi">
          <span class="muted small">AI 导唱音量 {{ guideVol }}%</span>
          <Slider v-model="guideVol" :min="0" :max="100" :step="5" />
        </div>
        <button class="btn mini" v-if="mode === 'ai' && hasAi" :disabled="!song" @click="exportAiSing">导出 AI 演唱</button>
        <button class="btn mini" :class="{ on: mixOpen }" @click="mixOpen = !mixOpen">混音</button>
        <label class="diff-box">
          <span class="muted small">评分</span>
          <select class="sel mini-sel" v-model="difficulty" @change="saveDifficulty">
            <option value="loose">宽松</option>
            <option value="standard">标准</option>
            <option value="strict">严格</option>
          </select>
        </label>
      </div>

      <div class="hint-row muted small">{{ modeHint }}</div>

      <div class="idx-panel mix-panel" v-if="idxAdvOpen">
          <div class="mix-item"><span>检索率 {{ Number(idxRate).toFixed(2) }}</span><Slider v-model="idxRate" :min="0" :max="1" :step="0.05" /></div>
          <div class="mix-item"><span>检索数量 k {{ idxK }}</span><Slider v-model="idxK" :min="1" :max="20" :step="1" /></div>
          <div class="mix-item"><span>辅音保护 {{ Number(idxProtect).toFixed(2) }}</span><Slider v-model="idxProtect" :min="0" :max="0.5" :step="0.05" /></div>
          <div class="muted small">索引检索参数：检索率为 0 时不生效；没有索引或维度不匹配时自动跳过。</div>
        </div>
        <div class="mix-panel" v-if="mixOpen">
        <label class="mix-item"><span>伴奏</span><Slider v-model="mixBus.inst" :min="0" :max="1" :step="0.05" /><b class="mono">{{ Math.round(mixBus.inst * 100) }}%</b></label>
        <label class="mix-item"><span>AI 人声</span><Slider v-model="mixBus.ai" :min="0" :max="1" :step="0.05" /><b class="mono">{{ Math.round(mixBus.ai * 100) }}%</b></label>
        <label class="mix-item"><span>自己</span><Slider v-model="mixBus.self" :min="0" :max="1" :step="0.05" /><b class="mono">{{ Math.round(mixBus.self * 100) }}%</b></label>
        <label class="mix-item"><span>混响</span><Slider v-model="mixBus.reverb" :min="0" :max="1" :step="0.05" /><b class="mono">{{ Math.round(mixBus.reverb * 100) }}%</b></label>
        <span class="muted small">模式切换自动配比（自己唱 伴奏 1.0；AI 演唱 伴奏 0.8 + AI 1.0；AI 跟唱 伴奏 0.7 + 导唱 + 自己 1.0），约 200ms 平滑过渡；「自己 / 混响」经输入监听总线（设置 → 音频 → 输入监听 开）</span>
      </div>

      <div class="audio-line">
        <span class="muted small">输出：{{ outLabel }} · {{ audioSummary }}</span>
        <span class="muted small">输入：{{ inLabel }}</span>
        <span class="muted small warn" v-if="btHint">{{ btHint }}</span>
        <span class="muted small warn" v-if="audioNote">{{ audioNote }}</span>
        <span class="tabs-gap"></span>
        <button class="btn mini" @click="openAudioSettings">音频设置</button>
      </div>

      <div class="ctrl-row">
        <button class="btn primary play-btn" :disabled="!song" @click="togglePlay">{{ playing ? '暂停' : '播放' }}</button>
        <button class="btn" :disabled="!song" @click="restart">重唱</button>
        <span class="ctrl-sep"></span>
        <div class="speed-group">
          <span class="muted small ctrl-label">速度</span>
          <button class="btn mini" v-for="sp in [1, 0.9, 0.8]" :key="sp" :class="{ on: speed === sp }" :disabled="!song || playing" :title="playing ? '暂停后可切换速度' : ''" @click="speed = sp">{{ sp === 1 ? '1.0x' : sp.toFixed(1) + 'x' }}</button>
        </div>
        <span class="ctrl-sep"></span>
        <div class="ab-group">
          <span class="muted small ctrl-label">AB</span>
          <button class="btn mini" :disabled="!song" @click="setA">设 A</button>
          <button class="btn mini" :disabled="!song" @click="setB">设 B</button>
          <button class="btn mini" :class="{ on: loopOn }" :disabled="loopA == null || loopB == null" @click="loopOn = !loopOn">循环</button>
          <button class="btn mini" :disabled="loopA == null && loopB == null" @click="clearLoop">清除</button>
        </div>
      </div>
    </footer>

    <!-- 歌词编辑器 -->
    <div class="mask" v-if="lyricEditOpen" @click.self="lyricEditOpen = false">
      <div class="dlg dlg-wide">
        <div class="dlg-title">编辑歌词（保存到 lyrics.lrc）</div>
        <div class="lyr-tools">
          <span class="muted small">整体偏移</span>
          <button class="btn mini" @click="shiftLyricDraft(-500)">−500ms</button>
          <button class="btn mini" @click="shiftLyricDraft(-100)">−100ms</button>
          <button class="btn mini" @click="shiftLyricDraft(100)">+100ms</button>
          <button class="btn mini" @click="shiftLyricDraft(500)">+500ms</button>
          <span class="muted small">共 {{ lyricDraft.length }} 行 · 时间戳单位秒，可拖动滑杆</span>
        </div>
        <div class="lyr-edit-list">
          <div v-for="(l, i) in lyricDraft" :key="i" class="lyr-edit-row">
            <span class="lyr-edit-idx mono">{{ i + 1 }}</span>
            <input class="num lyr-time" type="number" min="0" step="0.05" :value="l.t" @input="setLyricDraftTime(i, $event.target.value)" title="时间戳（秒）" />
            <input class="lyr-drag" type="range" min="0" :max="duration || 300" step="0.01" :value="l.t" @input="setLyricDraftTime(i, $event.target.value)" title="拖动调整时间" />
            <button class="btn mini" @click="nudgeLyricDraftTime(i, -100)" title="提前 100ms">−100</button>
            <button class="btn mini" @click="nudgeLyricDraftTime(i, 100)" title="延后 100ms">+100</button>
            <input class="inp lyr-text-in" v-model="lyricDraft[i].text" placeholder="这一行歌词" />
            <button class="btn mini" @click="removeLyricDraft(i)" title="删除这一行">删</button>
          </div>
        </div>
        <div class="muted small" v-if="lyricEditMsg" style="color:var(--err)">{{ lyricEditMsg }}</div>
        <div class="dlg-actions">
          <button class="btn" @click="addLyricDraft">+ 添加一行</button>
          <span style="flex:1"></span>
          <button class="btn" @click="lyricEditOpen = false">取消</button>
          <button class="btn primary" :disabled="lyricSaving" @click="saveLyricDraft">{{ lyricSaving ? '保存中…' : '保存歌词' }}</button>
        </div>
      </div>
    </div>

    <!-- 粘贴歌词 -->
    <div class="mask" v-if="pasteOpen" @click.self="pasteOpen = false">
      <div class="dlg">
        <div class="dlg-title">粘贴 LRC 歌词</div>
        <textarea class="paste-area" v-model="pasteText" placeholder="[00:12.00]第一句&#10;[00:15.50]第二句"></textarea>
        <div class="dlg-actions">
          <button class="btn" @click="pasteOpen = false">取消</button>
          <button class="btn primary" @click="savePaste">保存</button>
        </div>
      </div>
    </div>

    <!-- 联网搜词 -->
    <div class="mask" v-if="searchOpen" @click.self="searchOpen = false">
      <div class="dlg">
        <div class="dlg-title">联网搜词</div>
        <div class="search-row">
          <input class="inp" v-model="searchKeyword" placeholder="歌名 歌手" @keyup.enter="doSearch" />
          <select class="sel" v-model="lrcProvider" title="搜词源" style="width:auto">
            <option value="auto">自动（网易云→酷狗）</option>
            <option value="netease">网易云音乐</option>
            <option value="kugou">酷狗</option>
          </select>
          <button class="btn primary" :disabled="searchBusy" @click="doSearch">{{ searchBusy ? '搜索中…' : '搜索' }}</button>
        </div>
        <div class="muted small" v-if="searchProvider || searchTried.length">来源：{{ searchProvider || '—' }}<span v-if="searchTried.length"> · {{ searchTried.join(' / ') }}</span></div>
        <div class="muted small" v-if="searchMsg">{{ searchMsg }}</div>
        <div class="search-list" v-if="searchItems.length">
          <button v-for="it in searchItems" :key="it.id + (it.provider || '')" class="search-item" @click="useSearchItem(it)">
            <span class="ellipsis">{{ it.title }}</span>
            <span class="muted small">{{ it.artist }}</span>
            <span class="search-tag" v-if="it.krc" title="酷狗可提供逐字歌词">逐字KRC</span>
            <span class="search-tag muted" v-if="it.match" title="标题匹配度">匹配 {{ it.match }}</span>
          </button>
        </div>
        <div class="dlg-actions">
          <button class="btn" v-if="!searchItems.length && searchMsg && !searchBusy" @click="searchOpen = false; openPaste()">手动粘贴 LRC</button>
          <button class="btn" v-if="!searchItems.length && searchMsg && !searchBusy" @click="searchOpen = false; pickLrc()">选择本地文件</button>
          <button class="btn" @click="searchOpen = false">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.stage-wrap { display: flex; flex-direction: column; height: 100%; color: var(--text); }

/* 顶栏 */
.stage-top { display: flex; align-items: flex-start; gap: 12px; padding-bottom: 8px; }
.stage-song { flex: 1; min-width: 0; }
.stage-title { font-size: 21px; font-weight: 700; line-height: 1.25; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stage-meta { display: flex; align-items: center; gap: 6px; margin-top: 2px; font-size: 12px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sep-dot { color: var(--muted-2); }
.stage-top-actions { display: flex; align-items: center; gap: 6px; flex: 0 0 auto; }
.sel { font-size: 12.5px; padding: 4px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--text); max-width: 200px; height: 30px; }

/* 页签行 */
.stage-tabs { display: flex; align-items: center; gap: 4px; padding-bottom: 5px; margin-bottom: 8px; border-bottom: 1px solid var(--line-soft); }
.tab { background: transparent; border: 0; border-bottom: 2px solid transparent; color: var(--muted); padding: 2px 8px; margin-bottom: -1px; font-size: 13px; height: 28px; cursor: pointer; border-radius: 0; }
.tab:hover:not(.on) { color: var(--text-2); background: transparent; }
.tab.on { color: var(--accent); border-bottom-color: var(--accent); font-weight: 600; }
.krc-tag { padding: 1px 6px; border-radius: 999px; border: 1px solid var(--accent-line); color: var(--accent); font-size: 10.5px; }
.tabs-gap { flex: 1; }
.offset-box { display: flex; align-items: center; gap: 2px; margin-left: 4px; }
.num { width: 54px; height: 24px; text-align: right; font-family: var(--mono, monospace); font-size: 12px; padding: 0 4px; border-radius: 4px; border: 1px solid var(--line); background: var(--panel); color: var(--text); }

.stage-prep { padding: 0 0 4px; color: var(--accent); font-size: 12px; }
.stage-err { padding: 0 0 4px; color: var(--err); font-size: 12px; }

/* 实时音高 */
.pitch-panel { display: flex; align-items: center; gap: 12px; min-height: 40px; padding: 5px 10px; margin-bottom: 8px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel); }
.pitch-cv { width: 240px; height: 44px; border-radius: 4px; background: var(--panel-2); flex: 0 0 auto; }
.pitch-info { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); min-width: 0; }
.pitch-info b { font-weight: 600; color: var(--text); }
.pitch-tag, .beat-tag, .rec-tag { padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); font-size: 11.5px; line-height: 1.6; }
.pitch-tag.ps-ok, .pitch-info b.ps-ok { color: var(--ok); }
.pitch-tag.ps-high, .pitch-info b.ps-high { color: var(--accent); }
.pitch-tag.ps-low, .pitch-info b.ps-low { color: var(--warn); }
.pitch-tag.ps-ok { border-color: var(--ok); }
.pitch-tag.ps-high { border-color: var(--accent); }
.pitch-tag.ps-low { border-color: var(--warn); }
.beat-tag { color: var(--accent); border-color: var(--accent); }
.rec-tag { color: var(--err); border-color: var(--err); }
.pitch-advice { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 0 0 6px; }
.pitch-advice b { color: var(--accent); font-size: 12.5px; }
.pitch-advice b.applied { color: var(--ok); }

/* 歌词 / 唱片 */
.stage-mid { flex: 1 1 auto; min-height: 96px; display: flex; align-items: center; justify-content: center; padding: 2px 0 8px; overflow: hidden; }
.stage-lyrics { width: 100%; height: 100%; overflow-y: auto; display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 4px 0 10px; }
.lyr { display: flex; align-items: baseline; justify-content: center; gap: 10px; height: auto; min-height: 30px; background: transparent; border: 0; color: var(--muted); font-size: 15px; cursor: pointer; padding: 3px 12px; border-radius: 6px; max-width: 94%; text-align: center; transition: color .15s ease-out, background-color .15s ease-out; }
.lyr:hover { color: var(--text-2); background: var(--panel-2); }
.lyr .lyr-t { font-size: 10.5px; color: var(--muted-2); flex: 0 0 auto; }
.lyr-text { white-space: pre-wrap; }
.lyr.active { color: var(--accent); font-size: 21px; font-weight: 700; }
.lyr.passed { opacity: .5; }
.lyr.weak { color: var(--err); }
.lyr.weak.active { color: var(--accent); }
.krc-w { color: var(--muted); transition: color .08s; }
.krc-w.sung { color: var(--accent); opacity: .7; }
.krc-w.on { color: var(--accent); font-weight: 800; }
.krc-w.good { color: var(--ok); opacity: 1; }
.krc-w.bad { color: var(--err); opacity: 1; text-decoration: underline; text-decoration-style: wavy; text-underline-offset: 2px; }
.krc-w.good.on { color: var(--ok); font-weight: 800; }
.krc-w.bad.on { color: var(--err); font-weight: 800; }

.stage-empty { text-align: center; display: flex; flex-direction: column; gap: 8px; align-items: center; }
.empty-title { font-size: 18px; font-weight: 600; color: var(--text-2); }
.empty-actions { display: flex; gap: 8px; margin-top: 4px; }

.disc-wrap { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.disc { width: 190px; height: 190px; border-radius: 50%; background: conic-gradient(from 0deg, #1c1c1c, #2a2a2a, #1c1c1c, #303030, #1c1c1c); display: grid; place-items: center; box-shadow: 0 6px 20px rgba(0,0,0,.35); position: relative; }
.disc.spin { animation: spin 6s linear infinite; }
.disc-groove { position: absolute; inset: 12px; border-radius: 50%; border: 1px solid rgba(255,255,255,.06); box-shadow: inset 0 0 0 10px rgba(0,0,0,.15), inset 0 0 0 22px rgba(255,255,255,.02), inset 0 0 0 34px rgba(0,0,0,.15); }
.disc-label { width: 74px; height: 74px; border-radius: 50%; background: var(--accent); color: #fff; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 6px; text-align: center; z-index: 1; }
.disc-name { font-size: 10.5px; font-weight: 700; max-width: 64px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.disc-sub { font-size: 9.5px; opacity: .85; margin-top: 2px; }
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

/* 评分卡 / 历史 */
.score-card { margin: 0 0 6px; padding: 6px 10px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel); display: flex; flex-direction: column; gap: 4px; }
.sc-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sc-total { font-size: 20px; font-weight: 700; color: var(--accent); line-height: 1; }
.sc-grade { font-size: 12.5px; font-weight: 700; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--line); }
.sc-grade.g-S { color: var(--accent); border-color: var(--accent); }
.sc-grade.g-A { color: var(--ok); border-color: var(--ok); }
.sc-grade.g-B { color: var(--text-2); }
.sc-grade.g-C { color: var(--warn); border-color: var(--warn); }
.sc-grade.g-D { color: var(--err); border-color: var(--err); }
.sc-lines { display: flex; flex-wrap: wrap; gap: 4px; }
.sc-line { font-size: 11px; padding: 1px 6px; height: auto; border-radius: 5px; border: 1px solid var(--line-soft); background: transparent; color: var(--text-2); cursor: pointer; }
.sc-line:hover { background: var(--panel-2); }
.sc-line.weak { color: var(--err); border-color: var(--err); }
.export-line { padding: 0 0 4px; word-break: break-all; font-size: 11.5px; color: var(--muted); }
.hist-card { margin: 0 0 6px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--panel); padding: 4px 10px 6px; }
.hist-head { display: flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--muted); }
.hist-head span { margin-right: auto; }
.hist-list { max-height: 84px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; margin-top: 2px; }
.hist-row { display: flex; gap: 8px; align-items: center; background: transparent; border: 0; color: var(--text-2); font-size: 11.5px; cursor: pointer; text-align: left; padding: 2px 4px; height: auto; border-radius: 4px; }
.hist-row:hover { background: var(--panel-2); }
.hist-ts { flex: 0 0 auto; color: var(--muted-2); }
.hist-name { flex: 1; min-width: 0; }
.hist-score { flex: 0 0 auto; color: var(--accent); }

/* 底部控制区 */
.stage-bottom { padding-top: 6px; border-top: 1px solid var(--line-soft); display: flex; flex-direction: column; gap: 6px; }
.bar-row { display: flex; align-items: center; gap: 10px; }
.time { font-size: 12px; color: var(--text-2); min-width: 40px; }
.bar-wrap { position: relative; flex: 1; display: flex; align-items: center; }
.seek { width: 100%; }
.ab-region { position: absolute; top: 50%; transform: translateY(-50%); height: 4px; background: var(--accent-line); border-radius: 2px; pointer-events: none; }
.ab-mark { position: absolute; top: 50%; transform: translate(-50%, -50%); font-size: 9px; color: var(--accent); font-weight: 700; pointer-events: none; }

.mode-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.modes { display: flex; gap: 4px; }
.mode-btn { padding: 0 13px; height: 28px; border-radius: 14px; border: 1px solid var(--line); background: var(--panel); color: var(--text-2); cursor: pointer; font-size: 12.5px; }
.mode-btn:hover:not(:disabled):not(.on) { background: var(--panel-2); }
.mode-btn.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); font-weight: 600; }
.mode-btn:disabled { opacity: .5; }
.chk { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2); }
.guide-box { display: flex; align-items: center; gap: 8px; min-width: 190px; }
.diff-box { display: flex; align-items: center; gap: 4px; margin-left: auto; }
.mini-sel { width: auto; max-width: none; padding: 2px 20px 2px 6px; font-size: 12px; height: 26px; }
.hint-row { color: var(--muted); font-size: 11.5px; }
.audio-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 3px 8px; border: 1px solid var(--line-soft); border-radius: 6px; background: var(--panel-2); font-size: 11.5px; }
.audio-line .warn { color: var(--warn); }
.mix-panel { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 2px 12px; padding: 5px 8px; border: 1px solid var(--line-soft); border-radius: 6px; background: var(--panel-2); }
.mix-item { display: grid; grid-template-columns: 44px minmax(0, 1fr) 36px; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-2); }
.mix-item b { text-align: right; font-weight: 600; color: var(--text); }
.mix-panel > .muted { grid-column: 1 / -1; line-height: 1.5; }
.ctrl-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ctrl-sep { width: 1px; height: 18px; background: var(--line); }
.ctrl-label { margin-right: 2px; }
.speed-group, .ab-group { display: flex; align-items: center; gap: 2px; }
.play-btn { min-width: 82px; }

/* 按钮 */
.btn { border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 6px; padding: 0 11px; font-size: 12.5px; cursor: pointer; height: 30px; }
.btn:hover:not(:disabled) { border-color: var(--muted-2); background: var(--panel-2); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent, #fff); font-weight: 600; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.primary:disabled { opacity: .5; cursor: default; }
.btn.mini { padding: 0 8px; font-size: 11.5px; height: 26px; }
.btn.mini.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.btn:disabled { opacity: .45; cursor: default; }
.small { font-size: 11px; }
.muted { color: var(--muted); }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 歌词编辑器 / 环境检查 / 搜词标签 */
.env-banner { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 4px 8px; margin-bottom: 6px; border: 1px solid var(--warn); border-radius: 6px; background: var(--panel); color: var(--warn); }
.inp { flex: 1; min-width: 0; height: 26px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 12px; }
.song-search { width: 110px; flex: 0 0 auto; height: 28px; }
.search-tag { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--accent-line); color: var(--accent); white-space: nowrap; flex: 0 0 auto; }
.search-tag.muted { border-color: var(--line-soft); color: var(--muted); }
.dlg-wide { width: 660px; }
.lyr-tools { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.lyr-edit-list { max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; padding-right: 2px; }
.lyr-edit-row { display: flex; align-items: center; gap: 4px; }
.lyr-edit-idx { width: 20px; text-align: right; font-size: 11px; color: var(--muted); flex: 0 0 auto; }
.lyr-time { width: 56px; flex: 0 0 auto; height: 26px; }
.lyr-drag { width: 86px; flex: 0 0 auto; }
.lyr-text-in { flex: 1; min-width: 0; height: 26px; padding: 0 6px; font-size: 12px; }

.mask { position: fixed; inset: 0; background: rgba(0,0,0,.35); display: flex; align-items: center; justify-content: center; z-index: 60; }
.dlg { width: 420px; max-width: 92vw; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.dlg-title { font-size: 14px; font-weight: 600; }
.paste-area { width: 100%; height: 180px; resize: vertical; font-family: var(--mono, monospace); font-size: 12px; padding: 8px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); color: var(--text); }
.dlg-actions { display: flex; justify-content: flex-end; gap: 8px; }
.search-row { display: flex; gap: 8px; }
.inp { flex: 1; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 12px; }
.search-list { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
.search-item { display: flex; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: 6px; border: 0; background: transparent; color: var(--text-2); cursor: pointer; font-size: 12px; text-align: left; height: auto; }
.search-item:hover { background: var(--panel-2); }
.stage-lock-page { height: 100%; display: flex; align-items: center; justify-content: center; color: var(--text); }
.stage-lock-card { width: 320px; max-width: 90vw; background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 24px 22px; display: flex; flex-direction: column; align-items: center; gap: 10px; box-shadow: 0 12px 40px rgba(0,0,0,.35); }
.stage-lock-icon { font-size: 30px; line-height: 1; }
.stage-lock-title { font-size: 16px; font-weight: 600; }
.stage-lock-sub { font-size: 12px; color: var(--text-2, var(--muted)); }
.stage-lock-inp { width: 100%; box-sizing: border-box; padding: 9px 10px; border-radius: 8px; border: 1px solid var(--line); background: var(--panel, var(--bg)); color: var(--text); font-size: 14px; outline: none; text-align: center; letter-spacing: 2px; }
.stage-lock-inp:focus { border-color: var(--accent, #6c8cff); }
.stage-lock-err { font-size: 12px; color: var(--danger, #f06a6a); height: 16px; }
.stage-lock-btn { width: 100%; }
</style>
