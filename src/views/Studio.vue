<script setup>
import Slider from '../components/Slider.vue';
import { uiState } from '../store';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import Train from './Train.vue';
import Settings from './Settings.vue';
import GuideOverlay from '../components/GuideOverlay.vue';

import Cover from './Cover.vue';
import Sing from './Sing.vue';
import Stage from './Stage.vue';
import Projects from './Projects.vue';


const props = defineProps({ phase: { type: String, default: 'starting' } });

const ready = ref(props.phase === 'ready');
const voices = ref([]);
const currentVoice = ref(null);
const voiceApplied = ref(false);
const refs = ref([]);
const currentRef = ref(null);
const refText = ref('');
const text = ref('');
const running = ref(false);
const elapsed = ref(0);
const result = ref(null);
const history = ref([]);
const error = ref('');
const log = ref([]);
const showLog = ref(false);

// ---- 菜单栏 ----
const openMenu = ref('');
const MENUS = [
  { id: 'file', label: '文件', items: [
    { label: '打开翻唱日志', act: 'coverLog' },
    { label: '打开输出目录', act: 'output' },
    { sep: true },
    { label: '退出', act: 'quit' }
  ] },
  { id: 'view', label: '视图', items: [
    { label: '显示 / 隐藏日志', act: 'log' },
    { label: '切换浅色 / 深色', act: 'theme' }
  ] },
  { id: 'help', label: '帮助', items: [
    { label: '使用指南', act: 'guide' },
    { label: '检查更新（补丁/安装包）', act: 'update' },
    { sep: true },
    { label: '关于 织声', act: 'about' }
  ] }
];
const aboutOpen = ref(false);
const aboutInfo = ref({ models: '—', train: false });
async function loadAbout() {
  try {
    const info = await window.api.rvcInfo();
    aboutInfo.value.models = String(((info && info.models) || []).length) + ' 个';
  } catch (_) {}
  try {
    const sp = await window.api.rvcTrainSupport();
    aboutInfo.value.train = !!(sp && sp.hasTrain);
  } catch (_) {}
}
const appVersion = ref('1.0.0');
const patchReady = ref(null); // {version,build} 已下载待应用
const patchDialog = ref(false);
function closePatchDialog() { patchDialog.value = false; }
async function skipPatch() {
  try { await window.api.configSet({ skipPatch: String((patchReady.value && patchReady.value.version) || '') }); } catch (_) {}
  patchDialog.value = false;
  patchReady.value = null;
}
function toggleMenu(id) { openMenu.value = openMenu.value === id ? '' : id; }
function closeMenu() { openMenu.value = ''; }
function runMenu(it) {
  openMenu.value = '';
  switch (it.act) {
        case 'coverLog': window.api.openCoverLog(); break;
    case 'output': openOutput(); break;
    case 'log': showLog.value = !showLog.value; break;
    case 'theme': {
      const cur = document.documentElement.dataset.theme === 'graphite' ? 'light' : 'graphite';
      document.documentElement.dataset.theme = cur;
      window.dispatchEvent(new CustomEvent('vs-theme', { detail: cur }));
      try { localStorage.setItem('vs-theme-3', cur); } catch (_) {}
      break;
    }
    case 'guide': showGuide.value = true; break;
        case 'about': loadAbout(); aboutOpen.value = true; break;
    case 'update': checkUpdate(); break;
    case 'quit': window.close(); break;
  }
}

// ---- 批量 ----
const hashMode = (String(location.hash || '').match(/mode=(\w+)/) || [])[1];
const ICON = {
  single: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" stroke-linejoin="round"/></svg>',
  batch: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 4.5h10M3 8h10M3 11.5h6" stroke-linecap="round"/></svg>',
  book: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M3 3.2h4.2c.6 0 1 .4 1 1v8.6c0-.6-.5-1-1-1H3zM13 3.2H8.8c-.6 0-1 .4-1 1v8.6c0-.6.5-1 1-1H13z" stroke-linejoin="round"/></svg>',
  profile: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2 8h1.6l1.2-3.4L6.6 12l1.6-8 1.4 6.6L11 6.4l1 1.6H14" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cover: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><rect x="6" y="2.4" width="4" height="7" rx="2"/><path d="M3.6 7.6a4.4 4.4 0 0 0 8.8 0M8 12v2" stroke-linecap="round"/></svg>',
  sing: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M6.2 12.2V4.4l6-1.2v7.6" stroke-linejoin="round"/><circle cx="4.6" cy="12.4" r="1.6"/><circle cx="10.6" cy="10.8" r="1.6"/></svg>',
  stage: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.2l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 12l-3.8 2 .7-4.3-3.1-3 4.3-.6z" stroke-linejoin="round"/></svg>',
  train: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.4l1.6 3.4 3.6.5-2.6 2.6.6 3.7L8 10.9l-3.2 1.7.6-3.7L2.8 6.3l3.6-.5z" stroke-linejoin="round"/></svg>',
  projects: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M2.2 4.2h4l1.3 1.6h6.3v6.8H2.2z" stroke-linejoin="round"/><path d="M2.2 4.2v-1h3.4l1 1.4" stroke-linejoin="round"/></svg>',
  settings: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9L11 5M5 11l-1.1 1.1" stroke-linecap="round"/></svg>'
};

function fmtSec(s) { const m = Math.floor((s || 0) / 60); const x = (s || 0) % 60; return m + ':' + String(x).padStart(2, '0'); }

const MODES = [
  { id: 'cover', label: '翻唱', icon: ICON.cover, needsRvc: true },
  { id: 'sing', label: 'K歌', icon: ICON.sing, needsRvc: true },
  { id: 'stage', label: '舞台', icon: ICON.stage, needsRvc: true },
  { id: 'projects', label: '作品库', icon: ICON.projects },
  { id: 'train', label: '训练', icon: ICON.train },
  { id: 'settings', label: '设置', icon: ICON.settings }
];

// 「翻唱」始终显示：没装 RVC 时页内会给出安装入口（避免用户找不到功能）
const rvcReady = ref(true);
const visibleModes = computed(() => MODES);

const PAGE = {
  single: ['单句合成', '输入一段话，用当前音色读出来'],
  batch: ['批量合成', '一次排好几十句，逐句合成后打包'],
  book: ['音频书', '长文分章，逐句合成并导出带字幕的音轨'],
  profile: ['测声', '测出你的音域，看哪些歌适合你'],
  cover: ['翻唱', '把人声换成你的音色，再和伴奏合起来'],
  sing: ['K歌', '选一首歌，看歌词跟着听，切换原唱 / 伴奏 / AI 人声，导出混音'],
  stage: ['舞台', '自己唱 / AI 演唱 / AI 跟唱，歌词高亮、循环与慢速'],
  projects: ['作品库', '项目资产、版本回退与任务队列（失败原因可重试）'],
  train: ['训练', '用你的录音训练一个新音色'],
  settings: ['设置', '音色、权重、主题与使用指南']
};

const sideInfo = computed(() => ['single', 'batch', 'book'].includes(mode.value));
const refInfo = computed(() => mode.value === 'single' || mode.value === 'batch');
const bodyEl = ref(null);

const pageTitle = computed(() => (PAGE[mode.value] || ['织声', ''])[0]);
const pageSubtitle = computed(() => (PAGE[mode.value] || ['', ''])[1]);
const showGuide = ref(false);
const coverPitch = ref(null);

async function openOutput() {
  const r = await window.api.openOutput();
  if (r && r.ok === false) error.value = '打开输出目录失败：' + (r.error || '未知错误');
}

const mode = ref(['cover', 'sing', 'stage', 'projects', 'train', 'settings'].includes(hashMode) ? hashMode : 'cover');
const queue = ref([]);
const batchRunning = ref(false);
const batchDir = ref('');
const batchDoneCount = ref(0);
const batchTotal = ref(0);
const batchCanceling = ref(false);

// ---- 自动更新 ----
const updateState = ref({ status: 'idle', percent: 0, version: '' });
const updateLabel = computed(() => {
  const s = updateState.value || {};
  if (s.status === 'checking') return '检查中…';
  if (s.status === 'available') return '发现新版本';
  if (s.status === 'downloading') return `下载 ${s.percent}%`;
  if (s.status === 'downloaded') return '重启更新';
  if (s.status === 'latest') return '已是最新';
  if (s.status === 'error') return '检查更新';
  return '检查更新';
});

async function patchRestartNow() {
  try { await window.api.patchRestart(); } catch (e) { error.value = String(e.message || e); }
}

async function checkUpdate() {
  // 先看自建服务器的补丁更新，没有配置或没新版再走原来的更新器
  try {
    const p = await window.api.patchCheck();
    if (p && p.ok && p.newer) {
      const v = p.remote.version + (p.remote.build ? ' (build ' + p.remote.build + ')' : '');
      const notes = p.remote.notes ? '\n\n' + p.remote.notes : '';
      const yes = window.confirm('发现新版本 ' + v + '，补丁约 ' + Math.round((p.remote.size || 0) / 1048576) + ' MB，现在更新？' + notes + '\n\n更新后会自动重启。');
      if (yes) {
        const r = await window.api.patchApply(p.remote);
        if (!r.ok) error.value = r.error || '更新失败';
      }
      return;
    }
    if (p && p.ok && !p.newer) {
      log.value.push('补丁已是最新（' + p.current + '）');
      return;
    }
  } catch (_) {}
  const s = updateState.value || {};
  if (s.status === 'downloaded') {
    await window.api.updaterInstall();
    return;
  }
  const res = await window.api.updaterCheck();
  if (!res.ok) {
    updateState.value = { status: 'error', percent: 0, error: res.error };
    error.value = res.error;
  }
}

// ---- 参考音频裁剪 ----
const cvEl = ref(null);
const peaks = ref([]);
const waveDur = ref(0);
const selStart = ref(0);
const selEnd = ref(0);
const trimming = ref(false);
const previewUrl = ref('');
let dragAnchor = null;
let dragging = false;

const params = ref({
  speed: 0.9,
  steps: 16,
  topK: 15,
  topP: 1.0,
  temperature: 1.0,
  split: 'cut0'
});

const splitOptions = [
  { value: 'cut0', label: '不切（推荐：一句一句合）' },
  { value: 'cut5', label: '按标点切' },
  { value: 'cut2', label: '凑 50 字一切' },
  { value: 'cut1', label: '凑四句一切' }
];

let timer = null;

watch(mode, () => {
  error.value = '';
  const readMode = mode.value === 'single' || mode.value === 'batch' || mode.value === 'book';
  if (!readMode) return;
  if (!currentVoice.value || currentVoice.value.role !== 'sing') return;
  const read = voices.value.find((v) => v.role === 'read');
  if (read) pickVoice(read);
});

const charCount = computed(() => text.value.replace(/\s/g, '').length);
const canRun = computed(() => ready.value && !running.value && text.value.trim() && currentRef.value && currentVoice.value);
const selDur = computed(() => Math.max(0, selEnd.value - selStart.value));
const selValid = computed(() => selDur.value >= 3 && selDur.value <= 10);

async function loadWave() {
  peaks.value = [];
  waveDur.value = 0;
  previewUrl.value = '';
  if (!currentRef.value) return;
  const res = await window.api.readAudio({ path: currentRef.value.path });
  if (!res.ok) return;
  const bin = atob(res.base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const buf = await ctx.decodeAudioData(bytes.buffer.slice(0));
    const ch = buf.getChannelData(0);
    const buckets = 700;
    const step = Math.max(1, Math.floor(ch.length / buckets));
    const out = [];
    for (let i = 0; i < buckets; i += 1) {
      let peak = 0;
      const start = i * step;
      for (let j = start; j < Math.min(ch.length, start + step); j += 4) {
        const v = Math.abs(ch[j]);
        if (v > peak) peak = v;
      }
      out.push(peak);
    }
    peaks.value = out;
    waveDur.value = buf.duration;
    selStart.value = 0;
    selEnd.value = Math.min(buf.duration, 10);
    ctx.close();
    draw();
  } catch (err) {
    error.value = '读取波形失败：' + (err.message || err);
  }
}

function cssVar(name, fallback) {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch (_) { return fallback; }
}
function draw() {
  const cv = cvEl.value;
  if (!cv || !peaks.value.length) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  cv.width = w * dpr;
  cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);

  const toX = (t) => (t / (waveDur.value || 1)) * w;
  const x0 = toX(selStart.value);
  const x1 = toX(selEnd.value);

  // 选区背景
  g.fillStyle = cssVar('--accent-soft', 'rgba(255,138,61,0.10)');
  g.fillRect(x0, 0, Math.max(1, x1 - x0), h);

  // 波形
  const n = peaks.value.length;
  const barW = w / n;
  for (let i = 0; i < n; i += 1) {
    const x = i * barW;
    const inSel = x >= x0 && x <= x1;
    const amp = Math.max(0.02, peaks.value[i]);
    const bh = amp * (h - 6);
    g.fillStyle = inSel ? cssVar('--accent', '#ff8a3d') : cssVar('--muted-2', 'rgba(180,190,205,0.42)');
    g.fillRect(x, (h - bh) / 2, Math.max(0.6, barW - 0.6), bh);
  }

  // 边界线
  g.fillStyle = cssVar('--accent', '#ff8a3d');
  g.fillRect(x0 - 1, 0, 2, h);
  g.fillRect(x1 - 1, 0, 2, h);
}

function pointerTime(ev) {
  const cv = cvEl.value;
  const rect = cv.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
  return ratio * waveDur.value;
}

function onWaveDown(ev) {
  if (!waveDur.value) return;
  dragging = true;
  dragAnchor = pointerTime(ev);
  selStart.value = dragAnchor;
  selEnd.value = dragAnchor;
  window.addEventListener('mousemove', onWaveMove);
  window.addEventListener('mouseup', onWaveUp);
}

function onWaveMove(ev) {
  if (!dragging) return;
  const t = pointerTime(ev);
  selStart.value = Math.min(dragAnchor, t);
  selEnd.value = Math.max(dragAnchor, t);
  draw();
}

function onWaveUp() {
  dragging = false;
  window.removeEventListener('mousemove', onWaveMove);
  window.removeEventListener('mouseup', onWaveUp);
  if (selDur.value < 0.2) {
    selStart.value = 0;
    selEnd.value = Math.min(waveDur.value, 10);
  }
  draw();
}

function resetSel() {
  selStart.value = 0;
  selEnd.value = Math.min(waveDur.value, 10);
  draw();
}

async function previewSel() {
  if (!currentRef.value || !waveDur.value) return;
  trimming.value = true;
  const res = await window.api.trimRef({
    src: currentRef.value.path, start: selStart.value, end: selEnd.value, save: false
  });
  trimming.value = false;
  if (!res.ok) { error.value = res.error; return; }
  previewUrl.value = 'data:audio/wav;base64,' + res.base64;
}

async function saveSelAsRef() {
  if (!currentRef.value || !waveDur.value) return;
  trimming.value = true;
  const res = await window.api.trimRef({
    src: currentRef.value.path,
    start: selStart.value,
    end: selEnd.value,
    save: true,
    name: currentRef.value.name + '_clip'
  });
  trimming.value = false;
  if (!res.ok) { error.value = res.error; return; }
  refs.value = await window.api.refs();
  const item = refs.value.find((r) => r.path === res.item.path);
  if (item) selectRef(item);
}

onMounted(async () => {
  document.addEventListener('click', closeMenu);
  window.addEventListener('vs-theme', () => { try { draw(); } catch (_) {} });
  window.addEventListener('vs-open-cover', (e) => {
    const d = e && e.detail ? e.detail : {};
    coverPitch.value = typeof d.pitch === 'number' ? d.pitch : null;
    mode.value = 'cover';
  });
  window.addEventListener('vs-open-settings', () => { mode.value = 'settings'; });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F1') { e.preventDefault(); showGuide.value = !showGuide.value; }
  });
  window.api.state().then((s) => { if (s && s.version) appVersion.value = s.version; }).catch(() => {});
  window.api.on('patch:pending', (p) => { patchReady.value = p || {}; patchDialog.value = true; });
  window.api.rvcInfo().then((r) => { rvcReady.value = !!(r && r.ok); }).catch(() => { rvcReady.value = false; });
  window.api.on('phase', (p) => {
    if (p.phase === 'ready') {      const first = !ready.value;
      ready.value = true;
      error.value = '';
      // 服务刚就绪：把选中/首个音色应用到后端
      if (first && voices.value.length && !voiceApplied) {
        const target = currentVoice.value || voices.value.find((x) => x.role === 'read') || voices.value[0];
        pickVoice(target);
      }
    }
  });
  window.api.on('log', (l) => {
    log.value.push(l);
    if (log.value.length > 300) log.value.splice(0, 60);
  });
  window.api.on('batch:item', (p) => {
    const item = queue.value[p.index];
    if (!item) return;
    item.status = p.status;
    if (p.status === 'done') {
      item.dur = p.dur;
      item.path = p.path;
      item.elapsed = p.elapsed;
      batchDoneCount.value += 1;
    }
    if (p.status === 'failed') item.error = p.error;
  });
  window.api.on('batch:done', (p) => {
    batchRunning.value = false;
    batchCanceling.value = false;
    batchDir.value = p.dir;
    batchDoneCount.value = p.ok;
    batchTotal.value = p.total;
  });
  window.api.on('updater', (s) => { updateState.value = s || {}; });
  window.api.updaterState().then((s) => { if (s) updateState.value = s; }).catch(() => {});

  const v = await window.api.voices();
  voices.value = v.pairs || [];
  // 服务没就绪时不要调 /set_*_weights，否则会报 ECONNREFUSED；
  // 等 phase=ready 事件到来再应用。
  const initial = voices.value.find((x) => x.role === 'read') || voices.value[0];
  if (ready.value && initial) await pickVoice(initial);
  else if (initial) currentVoice.value = initial;

  const r = await window.api.refs();
  refs.value = r || [];
  if (refs.value.length) selectRef(refs.value[0]);

  if (props.phase === 'ready') ready.value = true;
});

onUnmounted(() => { clearInterval(timer); document.removeEventListener('click', closeMenu); });

async function pickVoice(pair) {
  currentVoice.value = pair;
  if (!ready.value) return; // 服务未就绪，等 ready 事件再应用
  const res = await window.api.selectVoice({ sovits: pair.sovits, gpt: pair.gpt });
  if (res.ok) {
    voiceApplied.value = true;
    return;
  }
  // 服务刚重启时的连接拒绝不弹窗，等 ready 后会自动重试
  if (!/ECONNREFUSED|ECONNRESET/.test(res.error || '')) {
    error.value = '切换音色失败：' + res.error;
  }
}

async function reloadVoices() {
  const v = await window.api.voices();
  voices.value = v.pairs || [];
  const cur = currentVoice.value;
  const still = cur && voices.value.find((p) => p.sovits === cur.sovits);
  if (still) return;
  if (voices.value.length) await pickVoice(voices.value[0]);
}

async function deleteRef(r) {
  const res = await window.api.deleteRef({ path: r.path });
  if (!res.ok) { error.value = res.error; return; }
  refs.value = await window.api.refs();
  if (currentRef.value && currentRef.value.path === r.path) {
    selectRef(refs.value[0] || null);
  }
}

async function tidyRefs() {
  const res = await window.api.tidyRefs();
  if (!res.ok) { error.value = res.error; return; }
  refs.value = await window.api.refs();
  if (!refs.value.find((x) => currentRef.value && x.path === currentRef.value.path)) {
    selectRef(refs.value[0] || null);
  }
  error.value = '';
}

async function importRef() {
  const res = await window.api.importRef();
  if (res.ok) {
    refs.value = await window.api.refs();
    const idx = refs.value.findIndex((r) => r.path === res.item.path);
    if (idx >= 0) selectRef(refs.value[idx]);
  }
}

function selectRef(r) {
  currentRef.value = r;
  refText.value = (r && r.text) || '';
  loadWave();
}

async function saveRefText() {
  if (!currentRef.value) return;
  currentRef.value.text = refText.value;
  await window.api.updateRefText({ path: currentRef.value.path, text: refText.value });
}

async function synthesize() {
  if (!canRun.value) return;
  error.value = '';
  result.value = null;
  running.value = true;
  elapsed.value = 0;
  const t0 = Date.now();
  timer = setInterval(() => { elapsed.value = ((Date.now() - t0) / 1000).toFixed(1); }, 100);

  const res = await window.api.tts({
    text: text.value.trim(),
    refPath: currentRef.value.path,
    refText: refText.value,
    speed: Number(params.value.speed),
    sampleSteps: Number(params.value.steps),
    topK: Number(params.value.topK),
    topP: Number(params.value.topP),
    temperature: Number(params.value.temperature),
    splitMethod: params.value.split
  });

  clearInterval(timer);
  running.value = false;

  if (!res.ok) {
    error.value = res.error;
    return;
  }
  result.value = {
    url: 'data:audio/wav;base64,' + res.base64,
    path: res.path,
    bytes: res.bytes,
    elapsed: res.elapsed
  };
  history.value.unshift({
    url: result.value.url,
    path: res.path,
    text: text.value.trim().slice(0, 40),
    voice: currentVoice.value ? currentVoice.value.name : '',
    time: new Date().toLocaleTimeString().slice(0, 5)
  });
  if (history.value.length > 12) history.value.pop();
}

// ---------- 批量队列 ----------

function splitText(t) {
  const lines = String(t).split(/\r?\n+/);
  const sentences = [];
  for (const line of lines) {
    for (const seg of line.split(/(?<=[。！？；!?;])/)) {
      const s = seg.trim();
      if (s) sentences.push(s);
    }
  }
  const out = [];
  for (const s of sentences) {
    if (s.length <= 40) { out.push(s); continue; }
    let buf = '';
    for (const c of s.split(/(?<=[，、,])/)) {
      if ((buf + c).length <= 40) buf += c;
      else { if (buf) out.push(buf); buf = c; }
    }
    if (buf) out.push(buf);
  }
  return out;
}

function buildQueue() {
  const parts = splitText(text.value);
  if (!parts.length) { error.value = '先在文本框里写点东西'; return; }
  queue.value = parts.map((s) => ({ text: s, status: 'idle', dur: 0, path: '', error: '' }));
  batchDoneCount.value = 0;
  batchTotal.value = parts.length;
  batchDir.value = '';
  mode.value = 'batch';
}

async function runBatch(onlyFailed = false) {
  if (!currentRef.value || !queue.value.length || batchRunning.value) return;
  error.value = '';
  const items = [];
  queue.value.forEach((q, i) => {
    if (onlyFailed && q.status === 'done') return;
    q.status = 'idle';
    q.error = '';
    q.dur = 0;
    items.push({ index: i, text: q.text });
  });
  if (!items.length) return;
  batchRunning.value = true;
  batchCanceling.value = false;
  batchDoneCount.value = 0;
  batchTotal.value = items.length;
  await window.api.batchRun({
    items,
    refPath: currentRef.value.path,
    refText: refText.value,
    speed: Number(params.value.speed),
    sampleSteps: Number(params.value.steps),
    topK: Number(params.value.topK),
    topP: Number(params.value.topP),
    temperature: Number(params.value.temperature)
  });
  batchRunning.value = false;
}

async function cancelBatch() {
  batchCanceling.value = true;
  await window.api.batchCancel();
}

async function exportBatch() {
  if (!batchDir.value) return;
  const res = await window.api.batchExport({ dir: batchDir.value });
  if (!res.ok) error.value = res.error;
}

async function playItem(item) {
  if (!item.path) return;
  const res = await window.api.readAudio({ path: item.path });
  if (res.ok) result.value = { url: 'data:audio/wav;base64,' + res.base64, path: item.path, bytes: 0, elapsed: item.elapsed };
}

function statusLabel(s) {
  return ({ idle: '待合成', running: '合成中', done: '完成', failed: '失败', canceled: '已取消' })[s] || s;
}

function useSample() {
  text.value = '古之学者必有师。师者，所以传道受业解惑也。人非生而知之者，孰能无惑？';
}

function copyPath() {
  if (result.value) navigator.clipboard.writeText(result.value.path);
}

function replay(item) {
  result.value = { url: item.url, path: item.path, bytes: 0, elapsed: '-' };
}
</script>

<template>
  <div class="studio">
    <div class="menubar">
      <div class="menu-root" v-for="m in MENUS" :key="m.id">
        <button class="menu-title" :class="{ open: openMenu === m.id }" @click.stop="toggleMenu(m.id)">{{ m.label }}</button>
        <div class="menu-pop" v-if="openMenu === m.id">
          <template v-for="(it, i) in m.items" :key="i">
            <div v-if="it.sep" class="sep"></div>
            <button v-else @click.stop="runMenu(it)">{{ it.label }}</button>
          </template>
        </div>
      </div>
    </div>



    <nav class="navrail">

      <button
        v-for="m in visibleModes" :key="m.id"
        class="nav-item" :class="{ on: mode === m.id }"
        @click="mode = m.id"
      >
        <svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <template v-if="m.id === 'cover'"><path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3z" /><path d="M5 11a7 7 0 0 0 14 0" /><path d="M12 18v3" /></template>
          <template v-else-if="m.id === 'sing'"><path d="M9.5 18V7.5l9-1.8V15.5" stroke-linejoin="round" /><circle cx="7.6" cy="18.2" r="2.2" /><circle cx="16.6" cy="16.2" r="2.2" /></template>
          <template v-else-if="m.id === 'stage'"><path d="M12 3.5l2.6 5.3 5.9.9-4.2 4.1 1 5.8L12 17l-5.3 2.6 1-5.8-4.2-4.1 5.9-.9z" stroke-linejoin="round" /></template>
          <template v-else-if="m.id === 'train'"><path d="M4 19V9" /><path d="M9 19V5" /><path d="M14 19v-7" /><path d="M19 19v-4" /></template>
          <template v-else><circle cx="12" cy="12" r="3" /><path d="M20 12a8 8 0 1 1-2.3-5.6" /></template>
        </svg>
        <span>{{ m.label }}</span>
      </button>
      <div class="nav-gap"></div>
      <div class="nav-bottom">
        <button class="icon-btn" title="打开输出目录" @click="openOutput">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H9l1.6 2H19.5A1.5 1.5 0 0 1 21 9.5V17a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17z" />
          </svg>
        </button>
        <button class="icon-btn" :title="updateLabel" @click="checkUpdate">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
            <path d="M20 12a8 8 0 1 1-2.6-5.9" />
            <path d="M20 4.5V9h-4.5" />
          </svg>
        </button>
        <button class="icon-btn accent" v-if="patchReady" :title="'新版本 ' + patchReady.version + '，点此重启生效'" @click="patchRestartNow">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 4v10" /><path d="M7.5 9.5 12 14l4.5-4.5" /><path d="M5 19h14" />
          </svg>
        </button>
      </div>
    </nav>
<div class="workspace">
      


    <main class="main">
      <div class="page-body" ref="bodyEl">
        <Train v-if="mode === 'train'" @refresh="reloadVoices" />
        <Cover v-else-if="mode === 'cover'" :ready="ready" :pitch-hint="coverPitch" />
        <Sing v-else-if="mode === 'sing'" :ready="ready" />
        <Stage v-else-if="mode === 'stage'" :ready="ready" />
        <Projects v-else-if="mode === 'projects'" />
        <Settings v-else-if="mode === 'settings'" :voices-count="voices.length" @guide="showGuide = true" />

      </div>
    </main>
    </div>

    <div class="statusbar">
      <span class="cell"><span class="dot" :class="{ on: ready }"></span>{{ ready ? '就绪' : '启动中…' }}</span>
      <span class="cell" v-if="uiState.running">{{ uiState.label }} · 已用 {{ fmtSec(uiState.elapsed) }}</span>
      <span class="cell mono">v{{ appVersion }}</span>
      <span class="cell grow"></span>
      <span class="cell muted">{{ (PAGE[mode] || ['翻唱', ''])[0] }} · 本地</span>
    </div>

    <GuideOverlay :open="showGuide" @close="showGuide = false" />

    <div v-if="patchDialog && patchReady" class="about-mask" @click.self="closePatchDialog">
      <div class="about update-dialog">
        <div class="update-icon">
          <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 4v10" /><path d="M7.5 9.5 12 14l4.5-4.5" /><path d="M5 19h14" />
          </svg>
        </div>
        <div class="about-title">发现新版本 {{ patchReady.version }}</div>
        <div class="about-sub">已经下载好了，重启即可生效（不用重新下载任何东西）</div>
        <div class="update-note" v-if="patchReady.notes">{{ patchReady.notes }}</div>
        <div class="about-actions update-actions">
          <button class="primary" @click="patchRestartNow">立即重启更新</button>
          <button class="mini" @click="closePatchDialog">稍后</button>
          <button class="mini ghost" @click="skipPatch">跳过此版本</button>
        </div>
      </div>
    </div>

    <div v-if="aboutOpen" class="about-mask" @click.self="aboutOpen = false">
      <div class="about">
        <div class="about-title">织声 WeaveVoice</div>
        <div class="about-sub">本地 AI 翻唱 · 纯唱歌版</div>
        <div class="about-row"><span>版本</span><b class="mono">{{ appVersion }}</b></div>
        <div class="about-row"><span>作者</span><b>Koason</b></div>
        <div class="about-row"><span>联系</span><b class="mono">QQ 983064062</b></div>
        <div class="about-row"><span>RVC 模型</span><b class="mono">{{ aboutInfo.models }}</b></div>
        <div class="about-row"><span>训练组件</span><b>{{ aboutInfo.train ? '已安装' : '未安装' }}</b></div>
        <div class="about-copy">Copyright © 2026 Koason · 保留所有权利</div>
        <div class="about-actions">
          <button class="primary" @click="aboutOpen = false">确定</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 视图内专属样式；外壳、面板、控件走全局 styles.css */

.synth { display: flex; gap: 12px; align-items: flex-start; }
.synth-main { flex: 1; min-width: 0; }
.synth-side { width: 330px; flex: 0 0 330px; position: sticky; top: 0; }

.editor textarea {
  margin: 10px 12px !important;
  width: calc(100% - 24px);
  min-height: 230px;
}
.editor .count { color: var(--muted-2); font-size: 12px; }
.editor-actions { display: flex; align-items: center; gap: 4px; }

.wave-cv {
  width: 100%;
  height: 150px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--line);
  background: var(--inset);
  cursor: crosshair;
  display: block;
  margin-top: 10px;
}
.wave-actions { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
.preview-audio { width: 100%; height: 36px; margin-top: 10px; }
audio { width: 100%; height: 36px; }

.run-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--line-soft);
}
.run-box button.wide { width: 100%; height: 38px; }
.kbd-hint { text-align: center; font-size: 12px; color: var(--muted-2); }
.wide { width: 100%; }

.path-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--muted-2);
}

.q-list { display: flex; flex-direction: column; max-height: 44vh; overflow: auto; }
.q-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  font-size: 13px;
  border-bottom: 1px solid var(--line-soft);
}
.q-row:nth-child(even) { background: var(--panel-2); }
.q-index { color: var(--muted-2); font-size: 12px; width: 26px; }
.q-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.q-dur { color: var(--muted-2); font-size: 12px; }
.q-state { font-size: 12px; color: var(--muted-2); }
.q-state.done { color: var(--ok); }
.q-state.failed { color: var(--err); }
.q-state.running { color: var(--accent); }

.hist-list { display: flex; flex-direction: column; }
.hist {
  justify-content: flex-start;
  gap: 12px;
  height: 34px;
  padding: 0 12px;
  background: transparent;
  border: 0;
  border-bottom: 1px solid var(--line-soft);
  border-radius: 0;
  font-weight: 400;
  font-size: 13px;
}
.hist:hover { background: var(--panel-2); }
.hist-time { color: var(--muted-2); font-size: 12px; }
.hist-text { flex: 1; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hist-voice { color: var(--muted-2); font-size: 12px; }

.ok { color: var(--ok); }
.warn { color: var(--warn); }

.about-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.28);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 90;
}
.about {
  width: 360px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 18px 20px 14px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);
}
.about-title { font-size: 16px; font-weight: 600; }
.about-sub { font-size: 12.5px; color: var(--muted); margin-top: 2px; margin-bottom: 14px; }
.about-row {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 0;
  border-bottom: 1px solid var(--line-soft);
  font-size: 13px;
  color: var(--muted);
}
.about-row b { color: var(--text); font-weight: 600; }
.about-copy { margin-top: 12px; font-size: 12px; color: var(--muted-2); }
.about-actions { display: flex; justify-content: flex-end; margin-top: 14px; }
.about-actions button { min-width: 88px; }

/* 更新弹窗 */
.update-dialog { text-align: center; max-width: 380px; }
.update-icon { color: var(--accent); display: flex; justify-content: center; margin-bottom: 6px; }
.update-note {
  margin: 8px 0 4px; padding: 8px 10px; border-radius: 7px;
  background: var(--accent-soft); color: var(--text-soft);
  font-size: 12px; line-height: 1.6; text-align: left; max-height: 130px; overflow-y: auto;
}
.update-actions { display: flex; flex-direction: column; gap: 6px; }
.update-actions .primary { width: 100%; }
.update-actions .mini { width: 100%; }
.update-actions .ghost { color: var(--muted); }
</style>
