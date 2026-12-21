<script setup>
import Slider from '../components/Slider.vue';
import { uiState } from '../store';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { stampCache, cacheLabel } from '../cacheInfo.js';

const props = defineProps({
  ready: { type: Boolean, default: false },
  pitchHint: { type: Number, default: null },
  // 调试/离线测试用：指定本地 rvc-lite.zip 路径，跳过下载
  localBundle: { type: String, default: '' }
});

const info = ref({ ok: false, models: [], indices: [], root: '' });
const installStage = ref('');
const installPercent = ref(0);
const installError = ref('');
const rvcMsg = ref('');
const installing = ref(false);

const installText = computed(() => {
  const m = { download: '下载中', extract: '解压中', deps: '安装依赖', done: '安装完成', failed: '安装失败' };
  return m[installStage.value] || (installing.value ? '准备中' : '');
});
const dragOver = ref(false);
const showHistory = ref(false);
const logOpen = ref(false);
const inputFile = ref('');
const fileName = ref('');
const model = ref('');
const index = ref('');
const indexRate = ref(0.75);
const protect = ref(0.4);
const indexK = ref(8);
const balance = ref(60);
const autoMix = ref(true);
const cleanTemp = ref(false);
async function saveCleanTemp() { try { await window.api.configSet({ cleanTemp: !!cleanTemp.value }); } catch (_) {} }
const pitch = ref(0);
const hintText = ref('');

watch(model, (v) => { syncIndex(v); if (inputFile.value) probePitch(inputFile.value); });

watch(() => props.pitchHint, (v) => {
  if (v === null || v === undefined) return;
  pitch.value = Number(v) || 0;
  const label = pitch.value > 0 ? '升 ' + pitch.value : (pitch.value < 0 ? '降 ' + (-pitch.value) : '原调');
  hintText.value = '已按测声结果设为 ' + label + '（' + pitch.value + ' 个半音）';
}, { immediate: true });
const isEpochFile = (name) => /_e\d+_s\d+\.pth$/i.test(name || '');
const baseName = (name) => String(name || '').replace(/_e\d+_s\d+\.pth$/i, '').replace(/\.pth$/i, '');
// 每个音色只把最新的一版算「最新模型」，其余都归到历史检查点
const modelSplit = computed(() => {
  const list = (info.value.models || []).slice().sort((a, b) => b.mtime - a.mtime);
  const seen = new Set();
  const latest = [];
  const history = [];
  for (const m of list) {
    const key = baseName(m.name);
    if (seen.has(key)) history.push(m);
    else { seen.add(key); latest.push(m); }
  }
  return { latest, history };
});
const finalModels = computed(() => modelSplit.value.latest);
const historyModels = computed(() => modelSplit.value.history);
const modelHint = computed(() => {
  const cur = (info.value.models || []).find((m) => m.path === model.value);
  if (!cur) return '';
  const m = /_e(\d+)_s(\d+)/i.exec(cur.name || '');
  return m ? '第 ' + m[1] + ' 轮的训练快照' : '训练完成导出的正式模型';
});

function syncIndex(modelPath) {
  const base = baseName(String(modelPath || '').split(/[\\/]/).pop());
  const hit = (info.value.indices || []).find((x) => x.name.toLowerCase().startsWith(base.toLowerCase()));
  if (hit) index.value = hit.path;
}

async function removeModel() {
  const cur = (info.value.models || []).find((m) => m.path === model.value);
  if (!cur) return;
  const idx = (info.value.indices || []).filter((x) => x.name.toLowerCase().startsWith(baseName(cur.name).toLowerCase()));
  const lines = [
    '模型：' + cur.name,
    '将删除：',
    '· 权重文件 1 个（' + cur.sizeMB + ' MB）',
    idx.length ? '· 检索索引 ' + idx.length + ' 个（共 ' + idx.reduce((n, x) => n + (x.sizeMB || 0), 0).toFixed(0) + ' MB）' : '· 没有关联索引',
    '',
    '删掉后这个唱歌音色就没了，需要重新训练。确定？'
  ];
  if (!window.confirm(lines.join('\n'))) return;
  const r = await window.api.rvcDelete({ path: cur.path });
  if (!r.ok) { error.value = r.error; return; }
  await refresh();
}

async function prune() {
  const n = historyModels.value.length;
  if (!n) return;
  if (!window.confirm('会删除 ' + (n - 1) + ' 个旧检查点，每个音色只留最新一个（正式模型不动）。继续？')) return;
  const r = await window.api.rvcPrune();
  if (!r.ok) { error.value = r.error; return; }
  await refresh();
}

const separate = ref(true);
const running = ref(false);
const elapsed = ref(0);
const logLines = ref([]);
const convertHistory = ref([]);
const queue = ref([]);
const queueAuto = ref(true);
function addToQueue() {
  if (!inputFile.value) { error.value = '先选一首歌'; return; }
  if (queue.value.some((q) => q.path === inputFile.value)) { error.value = '这首已经在队列里'; return; }
  queue.value.push({ path: inputFile.value, name: fileName.value || String(inputFile.value).split(/[\\\\/]/).pop() });
  error.value = '';
}
function removeFromQueue(i) { queue.value.splice(i, 1); }
const resultUrl = ref('');
function pushLog(msg) { const d = new Date(); const ts = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0'); logLines.value.push(ts + '  ' + msg); if (logLines.value.length > 60) logLines.value.shift(); }
let timerId = null;
function startTimer() { stopTimer(); elapsed.value = 0; timerId = setInterval(() => { elapsed.value += 1; }, 1000); }
function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }
const elapsedText = computed(() => { const m = Math.floor(elapsed.value / 60); const s = elapsed.value % 60; return m + '分' + String(s).padStart(2, '0') + '秒'; });
const STEP_LIST = [
  { key: 'separating', label: '分离' },
  { key: 'loading-model', label: '加载' },
  { key: 'converting', label: '转换' },
  { key: 'mixing', label: '混音' }
];
const stepsVisible = ref(false);
let stepsTimer = null;

const currentStep = computed(() => {
  const st = String(stage.value || '');
  if (st === 'scoring' || st === 'done') return STEP_LIST.length;
  const i = STEP_LIST.findIndex((s) => s.key === st);
  return i < 0 ? 0 : i;
});

const stage = ref('');
const error = ref('');
const result = ref(null);
const audioEl = ref(null);
const logs = ref([]);
let offs = [];

const score = computed(() => {
  const s = result.value && result.value.score;
  if (!s || !s.ok) return null;
  const corr = Number(s.corr) || 0;
  const octave = Number(s.octave) || 0;
  const voiced = Number(s.voiced) || 0;
  let grade = 'good';
  let label = '很搭';
  if (corr < 0.7) { grade = 'bad'; label = '不搭'; }
  else if (corr < 0.85) { grade = 'mid'; label = '一般'; }
  const tips = [];
  if (voiced && voiced < 65) tips.push('原唱偏轻声/气声，模型跟不稳，换一首更明亮、发声更实的歌会好很多');
  if (octave >= 4) tips.push('音高跳变较多，把「变调」调 ±2 再试一次');
  if (corr >= 0.85 && !tips.length) tips.push('这首很适合这个音色，可以直接用');
  if (corr < 0.7 && voiced >= 65) tips.push('音色差异偏大，建议换歌，或先用 ±2 变调试 30 秒');
  return {
    corr, cents: s.cents, octave, voiced,
    grade, label,
    tip: tips.join('；')
  };
});

const stageLabel = {
  scoring: '对比音高…',
  separating: '分离人声…',
  'loading-model': '加载模型…',
  converting: '转换音色…',
  mixing: '混音…',
  done: '完成'
};

function onKeyDown(e) {
  const tag = (e.target && e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'o') { e.preventDefault(); pickAudio(); return; }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); if (!running.value) convert(); return; }
  if (typing) return;
  if (e.key === ' ') { e.preventDefault(); const a = audioEl.value; if (a) { a.paused ? a.play().catch(() => {}) : a.pause(); } return; }
  if (e.key === 'Escape' && running.value) { stop(); }
}

watch([running, stage, elapsed], () => {
  uiState.running = running.value;
  if (running.value) { stepsVisible.value = true; if (stepsTimer) { clearTimeout(stepsTimer); stepsTimer = null; } }
  else if (stepsVisible.value && !stepsTimer) { stepsTimer = setTimeout(() => { stepsVisible.value = false; stepsTimer = null; }, 1500); }
  uiState.stage = stage.value;
  uiState.label = (stageLabel[stage.value] || '').replace('…', '');
  uiState.elapsed = elapsed.value;
}, { immediate: true });

onMounted(async () => {
  window.addEventListener('keydown', onKeyDown);
  // 自动化测试用的入口：预先指定歌曲路径
  const hashParams = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
  const preset = hashParams.get('clip') || '';
  if (preset) {
    inputFile.value = preset;
    fileName.value = preset.split(/[\\\\/]/).pop();
  }
  try { const cfg0 = await window.api.configGet(); if (cfg0 && typeof cfg0.cleanTemp !== 'undefined') cleanTemp.value = !!cfg0.cleanTemp; } catch (_) {}
  info.value = await window.api.rvcInfo();
  stampCache('models');
  if (info.value.models && info.value.models.length) model.value = info.value.models[0].path;
  if (info.value.indices && info.value.indices.length) index.value = info.value.indices[0].path;
  // 恢复上次的转换记录与参数（软件重启后不丢）
  try {
    const h = await window.api.coverHistory();
    if (h && h.ok) {
      convertHistory.value = (h.history || []).map((x) => ({
        time: String(x.time || '').slice(11, 16),
        name: x.name || String(x.path || '').split(/[\\/]/).pop(),
        path: x.path,
        voice: '完成'
      }));
      const last = h.last;
      if (last) {
        if (last.input) { inputFile.value = last.input; fileName.value = String(last.input).split(/[\\/]/).pop(); }
        if (last.model && info.value.models.some((m) => m.path === last.model)) model.value = last.model;
        if (last.index && (info.value.indices || []).some((i) => i.path === last.index)) index.value = last.index;
        if (typeof last.indexRate === 'number') indexRate.value = last.indexRate;
        if (typeof last.protect === 'number') protect.value = last.protect;
  if (typeof last.indexK === 'number') indexK.value = Math.max(1, Math.min(20, last.indexK));
        if (typeof last.balance === 'number') balance.value = last.balance;
        if (typeof last.autoMix === 'boolean') autoMix.value = last.autoMix;
        if (typeof last.separate === 'boolean') separate.value = last.separate;
        if (typeof last.pitch === 'number') pitch.value = last.pitch;
        if (fileName.value) pushLog('已恢复上次参数与歌曲：' + fileName.value);
      }
    }
  } catch (_) {}
  offs.push(window.api.on('rvc:progress', (p) => { stage.value = p.stage; }));
  offs.push(window.api.on('rvc:install', (p) => {
    installStage.value = p.stage;
    if (typeof p.percent === 'number') installPercent.value = p.percent;
    if (p.stage === 'failed') installError.value = p.error || '安装失败';
  }));
  offs.push(window.api.on('log', (l) => {
    logs.value.push(l);
    if (logs.value.length > 100) logs.value.splice(0, 40);
  }));
});

onUnmounted(() => offs.forEach((f) => f && f()));

async function refresh() {
  try {
    const r = await window.api.rvcInfo();
    info.value = r;
    if (r.ok) {
      stampCache('models');
      if (!model.value && (r.models || []).length) model.value = r.models[0].path;
      if (!index.value && (r.indices || []).length) index.value = r.indices[0].path;
      rvcMsg.value = '已刷新：' + (r.models || []).length + ' 个模型' + (r.baseOnly ? '（基础包只显示 ONNX）' : '');
    } else {
      rvcMsg.value = r.error || '未找到 RVC 环境';
    }
  } catch (e) {
    rvcMsg.value = String(e && e.message || e);
  }
}

async function installRvc(pickLocal) {
  if (installing.value) return;
  installing.value = true;
  installError.value = '';
  installStage.value = 'download';
  installPercent.value = 0;
  try {
    const opts = {};
    if (pickLocal) opts.pickFile = true;
    if (props.localBundle) opts.localPath = props.localBundle;
    const r = await window.api.rvcInstall(opts);
    if (r.canceled) { installStage.value = ''; return; }
    if (!r.ok) throw new Error(r.error || '安装失败');
    installStage.value = 'done';
    await refresh();
  } catch (e) {
    installError.value = String(e.message || e);
    installStage.value = 'failed';
  } finally {
    installing.value = false;
  }
}

async function importModel() {
  rvcMsg.value = '';
  try {
    const r = await window.api.voicesImport({});
    if (!r || r.canceled) return;
    if (!r.ok) throw new Error(r.error || '导入失败');
    await refresh();
    const v = r.voice || {};
    if (v.model) model.value = v.model;
    if (v.index) index.value = v.index;
    rvcMsg.value = '已导入音色：' + (v.name || v.id || '');
  } catch (e) {
    rvcMsg.value = String(e && e.message || e);
  }
}

// 选模型时自动带出同名索引
watch(model, (m) => {
  if (!m) return;
  const base = String(m).replace(/^.*[\\/]/, '').replace(/\.pth$/i, '');
  const hit = (info.value.indices || []).find((i) => {
    const n = String(i.name || i.path).toLowerCase();
    return n.includes(base.toLowerCase());
  });
  if (hit) index.value = hit.path;
});

function openOutputDir() { window.api.openCoverOutput(); }
function openCoverLog() { window.api.openCoverLog(); }

function copyPath() { if (result.value) navigator.clipboard.writeText(result.value.path); }

const boostRunning = ref('');
async function boost(mode) {
  if (!result.value || boostRunning.value) return;
  boostRunning.value = mode;
  pushLog(mode === 'fast' ? '开始：去噪 + 提人声（约 10 秒）' : '开始：分离重混，把人声顶到前面（约 3~5 分钟）');
  try {
    const r = await window.api.coverBoost({ path: result.value.path, mode });
    if (!r || !r.ok) { error.value = friendlyError((r && r.error) || '处理失败'); pushLog('失败：' + error.value); return; }
    const a = await window.api.readAudio({ path: r.path });
    result.value = { path: r.path };
    if (a && a.ok) { resultUrl.value = 'data:audio/wav;base64,' + a.base64; wavePeaks = null; wavePercent.value = 0; if (audioEl.value) { audioEl.value.src = resultUrl.value; audioEl.value.play().catch(() => {}); } setTimeout(() => { drawWave(); }, 120); }
    convertHistory.value.unshift({ time: new Date().toTimeString().slice(0, 5), name: String(r.path).split(/[\\/]/).pop(), path: r.path, voice: mode === 'fast' ? '去噪' : '加强' });
    pushLog('完成：' + String(r.path).split(/[\\/]/).pop());
  } catch (e) { error.value = friendlyError(e.message || e); }
  finally { boostRunning.value = ''; }
}

async function replay(h) {
  result.value = { path: h.path };
  const r = await window.api.readAudio({ path: h.path });
  if (r.ok) { resultUrl.value = 'data:audio/wav;base64,' + r.base64; wavePeaks = null; wavePercent.value = 0; if (audioEl.value) { audioEl.value.src = resultUrl.value; audioEl.value.play().catch(() => {}); } setTimeout(() => { drawWave(); }, 120); }
}

async function pickAudio() {
  try {
    const r = await window.api.pickAudio();
    if (r && r.ok) {
      inputFile.value = r.path;
    probeDuration(r.path);
    probePitch(r.path);
      fileName.value = r.path.split(/[\\/]/).pop();
      error.value = '';
    } else if (r && r.error) {
      error.value = r.error;
    }
  } catch (e) {
    error.value = '打开文件选择失败：' + String(e.message || e);
  }
}

const PRESETS = [
  { key: 'like', label: '更像本人', indexRate: 0.85, protect: 0.45, indexK: 12, balance: 65 },
  { key: 'clean', label: '更干净', indexRate: 0.3, protect: 0.5, indexK: 4, balance: 55 },
  { key: 'mid', label: '均衡', indexRate: 0.75, protect: 0.4, indexK: 8, balance: 60 }
];
function applyPreset(p) {
  indexRate.value = p.indexRate;
  protect.value = p.protect;
  if (typeof p.indexK === 'number') indexK.value = p.indexK;
  balance.value = p.balance;
}

// 预估耗时（按时长估：分离 ≈0.9×、转换 ≈0.07×、混音 ≈0.02×）
const mediaDur = ref(0);
const mediaInfo = ref('');
const estimateText = computed(() => {
  const d = mediaDur.value;
  if (!d) return '';
  const sec = Math.round(d * 0.99 + 6);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return '预计 ' + (m ? m + ' 分 ' : '') + s + ' 秒';
});
const pitchAdvice = ref(null);
async function probePitch(path) {
  pitchAdvice.value = null;
  if (!path) return;
  try {
    const mb = baseName(String(model.value || '').split(/[\\/]/).pop() || '');
    const r = await window.api.pitchHint({ path, model: mb });
    if (r && r.ok) pitchAdvice.value = r;
  } catch (_) {}
}
function applyPitchAdvice() {
  if (!pitchAdvice.value) return;
  pitch.value = pitchAdvice.value.shift || 0;
}

function probeDuration(path) {
  mediaDur.value = 0;
  if (!path) return;
  try {
    const a = new Audio();
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      if (isFinite(a.duration)) {
        mediaDur.value = a.duration;
        const m = Math.floor(a.duration / 60);
        const s = Math.round(a.duration % 60);
        const ext = String(path || '').split('.').pop().toUpperCase();
        mediaInfo.value = (m ? m + ' 分 ' : '') + s + ' 秒 · ' + ext;
      }
    };
    a.src = 'file:///' + String(path).replace(/\\/g, '/');
  } catch (_) {}
}

function resetParams() {
  indexRate.value = 0.75;
  protect.value = 0.4;
  indexK.value = 8;
  balance.value = 60;
  pitch.value = 0;
  autoMix.value = true;
  separate.value = true;
}

// 拖拽选歌
function onDragOver(e) { e.preventDefault(); dragOver.value = true; }
function onDragLeave() { dragOver.value = false; }
function onDrop(e) {
  e.preventDefault();
  dragOver.value = false;
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) return;
  const p = f.path || '';
  if (!/\.(mp3|wav|m4a|flac|ogg|aac)$/i.test(p || f.name)) { error.value = '只支持音频文件（mp3/wav/m4a/flac）'; return; }
  inputFile.value = p;
  fileName.value = f.name;
  probeDuration(p);
  probePitch(p);
  error.value = '';
}

async function runQueueNext() {
  if (!queueAuto.value || !queue.value.length || running.value) return;
  const next = queue.value.shift();
  if (!next) return;
  inputFile.value = next.path;
  fileName.value = next.name;
  probeDuration(next.path);
  await new Promise((r) => setTimeout(r, 300));
  convert();
}

function friendlyError(msg) {
  const m = String(msg || '');
  if (/out of memory|CUDA error/i.test(m)) return '显存不够：先关掉其他占显存的程序（浏览器/游戏），或把 batch 调小、换个短一点的歌';
  if (/Could not import module|ModuleNotFound/i.test(m)) return 'RVC 环境不完整：请到设置里重新安装带训练的 RVC 包';
  if (/No such file.*index|index/i.test(m) && /fail/i.test(m)) return '索引文件有问题：重新导入模型（.pth 与 .index 一起）';
  if (/ffmpeg|ffprobe/i.test(m)) return '音频解码失败：源文件可能损坏，换一个 mp3/wav 试试';
  if (/输入文件不存在/.test(m)) return '找不到这首歌了：文件可能被移动或删除，重新选一次';
  return m;
}

async function convert() {
  if (!inputFile.value) { error.value = '先选一首歌'; return; }
  if (mediaDur.value && mediaDur.value < 3) { error.value = '这首歌太短了（不足 3 秒），换一首完整的'; return; }
  if (separate.value === false && !/vocal|干声/i.test(fileName.value || '')) { pushLog('提示：未勾选自动分离，将直接把整首歌当人声处理'); }
  if (!model.value) { error.value = '没有可用模型'; return; }
  error.value = '';
  result.value = null;
  running.value = true;
  elapsed.value = 0;
  logLines.value = [];
  resultUrl.value = '';
  pushLog('开始：' + String(inputFile.value).replace(/^.*[\\\/]/, ''));
  startTimer();
  stage.value = 'separating';
  try {
    const res = await window.api.rvcConvert({
      input: inputFile.value,
      model: model.value,
      index: index.value,
      indexRate: Number(indexRate.value),
    indexK: Number(indexK.value),
  protect: Number(protect.value),
  balance: Number(balance.value),
  autoMix: !!autoMix.value,
      pitch: Number(pitch.value) || 0,
      separate: separate.value
    });
    if (!res.ok) { error.value = friendlyError(res.error); return; }
    result.value = res;
    convertHistory.value.unshift({ time: new Date().toTimeString().slice(0,5), name: String(res.path || '').replace(/^.*[\\\/]/, ''), path: res.path, voice: '完成' });
    if (convertHistory.value.length > 20) convertHistory.value.pop();
    pushLog('完成：' + String(res.path || '').replace(/^.*[\\\/]/, ''));
    if (queue.value.length) setTimeout(() => { runQueueNext(); }, 800);
    await play();
  } catch (e) {
    pushLog('失败：' + String(e.message || e));
    error.value = friendlyError(e.message || e);
  } finally {
    running.value = false;
    stopTimer();
  }
}

// ---------- 波形图 ----------
const waveCanvas = ref(null);
const wavePercent = ref(0);
let wavePeaks = null;

async function drawWave() {
  const cv = waveCanvas.value;
  if (!cv || !resultUrl.value) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth || 480;
  const h = cv.clientHeight || 64;
  cv.width = Math.floor(w * dpr);
  cv.height = Math.floor(h * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  if (!wavePeaks) {
    try {
      const bin = atob(resultUrl.value.split(',')[1] || '');
      const buf = new ArrayBuffer(bin.length);
      const view = new Uint8Array(buf);
      for (let i = 0; i < bin.length; i += 1) view[i] = bin.charCodeAt(i);
      const ac = new (window.AudioContext || window.webkitAudioContext)();
      const audioBuf = await ac.decodeAudioData(buf);
      const data = audioBuf.getChannelData(0);
      const buckets = 320;
      const step = Math.floor(data.length / buckets) || 1;
      const peaks = new Array(buckets).fill(0);
      for (let i = 0; i < buckets; i += 1) {
        let max = 0;
        const start = i * step;
        for (let j = 0; j < step; j += 1) {
          const v = Math.abs(data[start + j] || 0);
          if (v > max) max = v;
        }
        peaks[i] = max;
      }
      const top = Math.max(...peaks) || 1;
      wavePeaks = peaks.map((p) => p / top);
      ac.close && ac.close();
    } catch (_) { wavePeaks = null; }
  }

  const css = getComputedStyle(document.documentElement);
  const accent = (css.getPropertyValue('--accent') || '#ee7a33').trim();
  const line = (css.getPropertyValue('--line') || '#d6d6d6').trim();
  const peaks = wavePeaks || new Array(320).fill(0.35);
  const n = peaks.length;
  const barW = Math.max(1, Math.floor(w / n) - 1);
  const mid = h / 2;
  // 中线
  ctx.strokeStyle = line;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.moveTo(0, mid + 0.5);
  ctx.lineTo(w, mid + 0.5);
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = line;
  for (let i = 0; i < n; i += 1) {
    const ph = Math.max(2, peaks[i] * (h - 6));
    ctx.fillRect(i * (w / n), mid - ph / 2, barW, ph);
  }
  const played = Math.floor(n * (wavePercent.value / 100));
  ctx.fillStyle = accent;
  for (let i = 0; i < played; i += 1) {
    const ph = Math.max(2, peaks[i] * (h - 6));
    ctx.fillRect(i * (w / n), mid - ph / 2, barW, ph);
  }
}

function onTimeUpdate() {
  const a = audioEl.value;
  if (!a || !a.duration) return;
  wavePercent.value = Math.min(100, (a.currentTime / a.duration) * 100);
  requestAnimationFrame(drawWave);
}

function seekWave(e) {
  const a = audioEl.value;
  const cv = waveCanvas.value;
  if (!a || !cv || !a.duration) return;
  const rect = cv.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  a.currentTime = a.duration * ratio;
  wavePercent.value = ratio * 100;
  drawWave();
}

async function play() {
  if (!result.value) return;
  const r = await window.api.readAudio({ path: result.value.path });
  if (!r.ok) { error.value = r.error; return; }
  await new Promise((res) => setTimeout(res, 30));
  if (audioEl.value) {
    resultUrl.value = 'data:audio/wav;base64,' + r.base64;
    wavePeaks = null;
    wavePercent.value = 0;
    setTimeout(() => { drawWave(); }, 120);
    if (audioEl.value) audioEl.value.src = resultUrl.value;
    audioEl.value.play().catch(() => {});
  }
}

async function stop() { await window.api.rvcCancel(); }
function openOutput() { window.api.openOutput(); }
async function openRvc() {
  try {
    if (info.value.root && !info.value.baseOnly) { await window.api.openDir({ path: info.value.root }); return; }
    const r = await window.api.voicesOpenDir();
    if (r && r.ok === false) rvcMsg.value = '打开目录失败：' + (r.error || '');
  } catch (e) {
    rvcMsg.value = String(e && e.message || e);
  }
}
</script>


<template>
  <div class="daw" :class="{ 'drag-over': dragOver }" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
    <!-- 左：素材库 -->
    <aside class="lib">
      <div class="lib-title">素材</div>

      <div class="lib-sec">
        <div class="lib-label">歌曲</div>
        <button class="btn primary wide" @click="pickAudio">选择歌曲</button>
        <div class="lib-file mono" :title="inputFile">{{ fileName || '未选择' }}</div>
        <div class="muted small" v-if="mediaInfo">{{ mediaInfo }}</div>
        <button class="btn mini wide" @click="addToQueue">加入队列</button>
      </div>

      <div class="lib-sec" v-if="queue.length">
        <div class="lib-label">队列 <span class="muted">{{ queue.length }}</span></div>
        <div class="lib-list" style="max-height: 120px">
          <div v-for="(q, i) in queue" :key="q.path" class="lib-item queue-item">
            <span class="ellipsis" :title="q.path">{{ q.name }}</span>
            <button class="q-del" title="移除" @click.stop="removeFromQueue(i)">×</button>
          </div>
        </div>
        <label class="chk" style="font-size: 11px"><input type="checkbox" v-model="queueAuto" /> 完成后自动跑下一首</label>
      </div>

      <div class="lib-sec grow">
        <div class="lib-label">最近转换 <span class="muted">{{ convertHistory.length }}</span></div>
        <div class="lib-list">
          <button v-for="h in convertHistory" :key="h.path" class="lib-item" @click="replay(h)">
            <span class="mono t">{{ h.time }}</span>
            <span class="ellipsis">{{ h.name }}</span>
          </button>
          <div v-if="!convertHistory.length" class="muted small">还没有成品</div>
        </div>
      </div>

      <div class="lib-sec">
        <div class="lib-label">RVC 环境</div>
        <div class="muted small">{{ info.ok ? ('已就绪 · ' + (info.models || []).length + ' 个模型') : '未安装' }}</div>
        <div class="lib-btns">
          <button class="btn mini" @click="openRvc">目录</button>
          <button class="btn mini" @click="importModel">导入</button>
          <button class="btn mini" @click="refresh">刷新</button>
        </div>
        <div class="muted small" v-if="rvcMsg" style="margin-top:4px;word-break:break-all">{{ rvcMsg }}</div>
        <div class="muted small" v-if="info.hint" style="margin-top:4px;word-break:break-all">{{ info.hint }}</div>
      </div>
    </aside>

    <!-- 中：工作区 -->
    <main class="stage">
      <div class="stage-head">
        <div class="stage-title">翻唱</div>
        <div class="stage-sub mono ellipsis" :title="inputFile">{{ fileName || '选择一首歌开始' }}</div>
        <div class="stage-actions">
          <button class="btn primary" :disabled="running || !inputFile" @click="convert">
            {{ running ? (stageLabel[stage] || '处理中…') : '开始转换' }}
          </button>
          <button class="btn mini" :disabled="!running" @click="stop">停止</button>
        </div>
      </div>

      <div class="steps" v-if="stepsVisible">
        <div class="step" v-for="(s, i) in STEP_LIST" :key="s.key" :class="{ done: i < currentStep, active: i === currentStep }">
          <span class="dot">{{ i < currentStep ? '✓' : (i + 1) }}</span>
          <span class="txt">{{ s.label }}</span>
        </div>
        <div class="steps-meta mono">已用 {{ elapsedText }}</div>
      </div>

      <section class="card player-card" v-if="info.ok">
        <template v-if="result">
          <div class="player-head">
            <span class="mono ellipsis">{{ result.path }}</span>
            <button class="btn mini" @click="copyPath">复制路径</button>
          </div>
          <div class="wave-wrap">
            <canvas ref="waveCanvas" class="wave" @click="seekWave"></canvas>
            <div class="wave-cursor" :style="{ left: wavePercent + '%' }"></div>
          </div>
          <audio ref="audioEl" :src="resultUrl" controls class="player" @timeupdate="onTimeUpdate" @loadedmetadata="onTimeUpdate"></audio>
          <div class="player-btns">
            <button class="btn mini" @click="play">再播一次</button>
            <button class="btn mini" :disabled="!!boostRunning" @click="boost('fast')">
              {{ boostRunning === 'fast' ? '处理中…' : '去噪 + 提人声' }}
            </button>
            <button class="btn mini" :disabled="!!boostRunning" @click="boost('strong')">
              {{ boostRunning === 'strong' ? '分离重混中…' : '强力提人声' }}
            </button>
            <button class="btn mini" @click="openCoverLog">翻唱日志</button>
          </div>
        </template>
        <div v-else class="empty-player">
          <svg class="empty-icon" viewBox="0 0 48 48" width="42" height="42" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">
            <path d="M6 24h3l3-8 4 16 4-22 4 26 4-18 3 10 3-6h8" />
          </svg>
          <div class="big">还没有成品</div>
          <div class="muted">左边选歌（或把歌拖进窗口）· 右边调参数 · 点「开始转换」</div>
          <div class="muted small">带伴奏的歌勾上「自动分离」，成品存到 Switch Output</div>
        </div>
      </section>

      <section class="card score-card" v-if="score" :class="score.grade">
        <div class="score-head">
          <b>匹配度：{{ score.label }}</b>
          <span class="mono">{{ (score.corr * 100).toFixed(0) }}%</span>
        </div>
        <div class="score-grid">
          <span>音高跟随 <b class="mono">{{ (score.corr * 100).toFixed(0) }}%</b></span>
          <span>音准偏差 <b class="mono">{{ score.cents }} 音分</b></span>
          <span>八度跳变 <b class="mono">{{ score.octave }}%</b></span>
          <span>原唱发声 <b class="mono">{{ score.voiced }}%</b></span>
        </div>
        <p class="muted small" style="margin: 6px 0 0">{{ score.tip }}</p>
      </section>

      <section class="card log-card">
        <div class="log-head">
          <span>转换日志</span>
          <button class="btn mini" @click="openCoverLog">打开文件</button>
        </div>
        <div class="log-body" :class="{ compact: !logOpen }">
          <div v-for="(l, i) in (logOpen ? logLines : logLines.slice(-3))" :key="i">{{ l }}</div>
          <div v-if="!logLines.length" class="muted small">暂无日志</div>
        </div>
        <button class="log-toggle" v-if="logLines.length > 3" @click="logOpen = !logOpen">
          {{ logOpen ? '收起' : '展开全部（' + logLines.length + ' 行）' }}
        </button>
      </section>

      <section class="card install-card" v-if="!info.ok">
        <div class="big">还没有安装 RVC 运行环境</div>
        <div class="muted">翻唱需要 RVC（约 464 MB），装一次就行。</div>
        <div class="player-btns" style="margin-top: 10px">
          <button class="btn primary" :disabled="installing" @click="installRvc()">
            {{ installing ? (installText || '安装中…') : '下载并安装 RVC' }}
          </button>
          <button class="btn mini" :disabled="installing" @click="installRvc(true)">从本地离线包安装…</button>
        </div>
        <div class="bar" v-if="installing || installPercent"><i :style="{ width: installPercent + '%' }"></i></div>
        <div class="alert" v-if="installError">{{ installError }}</div>
      </section>

      <div class="muted small" v-if="estimateText && !running">{{ estimateText }}</div>
      <div class="alert" v-if="error">{{ error }}</div>
      <div class="retry-row" v-if="error && inputFile"><button class="btn mini" @click="convert">重试</button></div>
    </main>

    <!-- 右：参数 -->
    <aside class="insp">
      <div class="insp-title">参数</div>

      <div class="insp-sec">
        <label class="insp-label">音色模型</label>
        <select v-model="model" class="sel">
          <optgroup label="最新模型">
            <option v-for="m in finalModels" :key="m.path" :value="m.path">{{ m.name }} · {{ m.sizeMB }}MB</option>
          </optgroup>
          <optgroup label="历史检查点" v-if="showHistory && historyModels && historyModels.length">
            <option v-for="m in historyModels" :key="m.path" :value="m.path">{{ m.name }} · {{ m.sizeMB }}MB</option>
          </optgroup>
        </select>
        <div class="muted small" style="margin-top:2px">{{ cacheLabel('models', '本地模型列表') }}</div>
        <div class="muted small" v-if="info.hint" style="color:var(--warn)">{{ info.hint }}</div>
        <label class="insp-label" style="margin-top: 8px">检索索引</label>
        <select v-model="index" class="sel">
          <option value="">不使用索引（更快，但没那么像）</option>
          <option v-for="i in info.indices" :key="i.path" :value="i.path">{{ i.name }}</option>
        </select>
      </div>

      <div class="insp-sec">
        <div class="presets">
          <button v-for="p in PRESETS" :key="p.key" class="preset" @click="applyPreset(p)">{{ p.label }}</button>
        </div>
        <div class="row"><span>检索率</span><input class="num" type="number" step="0.05" min="0" max="1" v-model.number="indexRate" /></div>
        <Slider v-model="indexRate" :min="0" :max="1" :step="0.05" />

        <div class="row"><span>保护（气声/齿音）</span><input class="num" type="number" step="0.05" min="0" max="0.7" v-model.number="protect" /></div>
        <Slider v-model="protect" :min="0" :max="0.7" :step="0.05" />
        <div class="row"><span>检索数量 k</span><input class="num" type="number" step="1" min="1" max="20" v-model.number="indexK" /></div>
        <Slider v-model="indexK" :min="1" :max="20" :step="1" />

        <div class="row"><span>人声 / 伴奏</span><input class="num" type="number" step="5" min="0" max="100" v-model.number="balance" /></div>
        <Slider v-model="balance" :min="0" :max="100" :step="5" />

        <div class="row"><span>变调（半音）</span><input class="num" type="number" step="1" min="-12" max="12" v-model.number="pitch" /></div>
        <Slider v-model="pitch" :min="-12" :max="12" :step="1" />
        <div class="advice" v-if="pitchAdvice && pitchAdvice.ok && pitchAdvice.shift !== pitch">
          <span>智能推荐 {{ pitchAdvice.shift > 0 ? '+' + pitchAdvice.shift : pitchAdvice.shift }} 半音（歌曲中位 {{ pitchAdvice.median }} Hz<span v-if="pitchAdvice.ref_median"> · 音色中位 {{ pitchAdvice.ref_median }} Hz</span>）</span>
          <button class="preset" style="flex:0 0 auto" @click="applyPitchAdvice">一键应用</button>
        </div>
        <div class="muted small" v-else-if="pitchAdvice && pitchAdvice.ok && pitchAdvice.ref_median">智能推荐 {{ pitchAdvice.shift > 0 ? '+' + pitchAdvice.shift : (pitchAdvice.shift === 0 ? '0' : pitchAdvice.shift) }} 半音（已应用）</div>
      </div>

      <div class="insp-sec">
        <label class="chk"><input type="checkbox" v-model="separate" /> 自动分离人声 / 伴奏</label>
        <label class="chk"><input type="checkbox" v-model="autoMix" /> 自动融合（测响度配平）</label>
        <label class="chk"><input type="checkbox" v-model="cleanTemp" @change="saveCleanTemp" /> 只保留成品</label>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.daw { display: grid; grid-template-columns: 188px minmax(0, 1fr) 236px; gap: 0; height: 100%; background: var(--bg); }
.daw > * { min-height: 0; }

/* 左：素材库 */
.lib { display: flex; flex-direction: column; gap: 10px; padding: 10px; border-right: 1px solid var(--line); overflow-y: auto; }
.lib-title, .insp-title { font-size: 12px; letter-spacing: 2px; color: var(--muted); padding: 2px 2px 6px; }
.lib-sec { display: flex; flex-direction: column; gap: 6px; }
.lib-sec.grow { flex: 1; min-height: 90px; }
.lib-label { font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; }
.lib-file { font-size: 11.5px; color: var(--text-soft); word-break: break-all; line-height: 1.5; }
.lib-list { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; }
.lib-item { display: flex; gap: 6px; align-items: center; text-align: left; padding: 5px 6px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text-soft); font-size: 12px; cursor: pointer; }
.lib-item:hover { background: rgba(0,0,0,.045); border-color: var(--line); }
.lib-item .t { color: var(--muted); font-size: 11px; flex: 0 0 auto; }
.lib-btns { display: flex; gap: 4px; }

/* 中：工作区 */
.stage { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; overflow-y: auto; }
.stage-head { display: flex; align-items: center; gap: 10px; }
.stage-title { font-size: 15px; font-weight: 600; }
.stage-sub { flex: 1; min-width: 0; font-size: 12px; color: var(--muted); }
.stage-actions { display: flex; gap: 6px; }
.progress { display: flex; flex-direction: column; gap: 4px; }
.progress-meta { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-soft); }

.card { background: var(--card); border: 1px solid var(--line); border-radius: 9px; padding: 10px 12px; }
.player-head { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--muted); margin-bottom: 8px; }
.player-head span { flex: 1; min-width: 0; }
.player { width: 100%; height: 34px; }
.player-btns { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.empty-player { text-align: center; padding: 18px 8px; display: flex; flex-direction: column; gap: 6px; }
.empty-player .big { font-size: 13.5px; color: var(--text-soft); }

.score-card { border-left: 3px solid var(--accent); }
.score-head { display: flex; justify-content: space-between; font-size: 12.5px; margin-bottom: 6px; }
.score-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 4px 12px; font-size: 11.5px; color: var(--text-soft); }
.score-card.good { border-left-color: var(--ok); }
.score-card.mid { border-left-color: #d8a13a; }
.score-card.bad { border-left-color: #d9534f; }

.log-card { flex: 1; display: flex; flex-direction: column; min-height: 110px; }
.log-head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.log-body { flex: 1; overflow-y: auto; font-family: var(--mono, monospace); font-size: 11.5px; line-height: 1.7; color: var(--text-soft); }
.log-body > div { white-space: pre-wrap; }

.install-card { text-align: center; display: flex; flex-direction: column; gap: 8px; align-items: center; padding: 22px 12px; }
.install-card .big { font-size: 14px; }

/* 右：参数 */
.insp { display: flex; flex-direction: column; border-left: 1px solid var(--line); overflow-y: auto; }
.insp-title { padding: 12px 12px 8px; }
.insp-sec { display: flex; flex-direction: column; gap: 5px; padding: 8px 12px; border-top: 1px solid var(--line-soft, var(--line)); }
.insp-label { font-size: 11.5px; color: var(--muted); }
.sel { width: 100%; font-size: 12px; padding: 5px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text); }
.row { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--text-soft); margin-top: 4px; }
.chk { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-soft); padding: 3px 0; }
.insp-foot { margin-top: auto; padding: 10px 12px 12px; }

.btn { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 7px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
.btn:hover { border-color: var(--muted-2, var(--line)); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:disabled { opacity: .5; cursor: default; }
.btn.mini { padding: 4px 9px; font-size: 11.5px; }
.btn.wide { width: 100%; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.small { font-size: 11px; }

/* 波形图 */
.wave-wrap { position: relative; width: 100%; margin-bottom: 6px; }
.wave { width: 100%; height: 56px; display: block; cursor: pointer; border-radius: 6px; background: var(--panel-2, rgba(0,0,0,.03)); }
.wave-cursor { position: absolute; top: 2px; bottom: 2px; width: 2px; background: var(--accent); opacity: .85; pointer-events: none; border-radius: 1px; }

/* 数值输入框 */
.num {
  width: 62px; text-align: right; font-family: var(--mono, monospace); font-size: 12px;
  padding: 2px 6px; border-radius: 6px; border: 1px solid var(--line);
  background: var(--card); color: var(--text);
}
.num:focus { border-color: var(--accent); outline: 1px solid var(--accent-line); outline-offset: -1px; }

/* 日志折叠 */
.log-body.compact { mask-image: none; }
.log-toggle {
  align-self: flex-start; margin-top: 6px; background: transparent; border: 0;
  color: var(--accent); font-size: 11.5px; cursor: pointer; padding: 2px 0;
}
.log-toggle:hover { text-decoration: underline; }

/* 拖拽高亮 */
.daw.drag-over { outline: 2px dashed var(--accent); outline-offset: -4px; border-radius: 10px; }

/* 四段步骤条 */
.steps { display: flex; align-items: center; gap: 6px; padding: 2px 2px 0; }
.step { display: flex; align-items: center; gap: 5px; padding: 3px 9px 3px 4px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); font-size: 11.5px; }
.step .dot { width: 16px; height: 16px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; background: var(--panel-2); color: var(--muted); }
.step.active { border-color: var(--accent); color: var(--accent); }
.step.active .dot { background: var(--accent); color: #fff; }
.step.done { border-color: var(--accent-line); color: var(--text-soft); }
.step.done .dot { background: var(--accent-soft); color: var(--accent); }
.steps-meta { margin-left: auto; font-size: 11.5px; color: var(--muted); }

/* 参数预设 */
.presets { display: flex; gap: 4px; margin-bottom: 2px; }
.preset {
  flex: 1; padding: 4px 6px; font-size: 11.5px; border-radius: 6px;
  border: 1px solid var(--line); background: var(--card); color: var(--text-soft); cursor: pointer;
}
.preset:hover { border-color: var(--accent-line); color: var(--accent); }

/* 变调建议 */
.advice { display: flex; align-items: center; gap: 6px; margin-top: 2px; font-size: 11.5px; color: var(--text-soft); }
.advice span { flex: 1; min-width: 0; line-height: 1.5; }

/* 队列 */
.queue-item { display: flex; align-items: center; gap: 6px; }
.queue-item .ellipsis { flex: 1; min-width: 0; }
.q-del { border: 0; background: transparent; color: var(--muted); cursor: pointer; font-size: 13px; padding: 0 4px; }
.q-del:hover { color: var(--err); }

.empty-icon { color: var(--accent-line); opacity: .8; margin-bottom: 2px; }
</style>
