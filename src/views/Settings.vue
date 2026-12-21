<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import Slider from '../components/Slider.vue';
import {
  audioState, BUFFER_OPTIONS, bufferFrames, bufferLabel, estimateLatencyMs,
  loadAudioState, refreshAudioDevices, resetAudioSettings, probeAudioBackend,
  guessDeviceType, isBluetooth
} from '../audio';
import { audioStats } from '../audio/stats.js';
import { cacheStamp, stampCache, cacheLabel } from '../cacheInfo.js';

defineProps({ voicesCount: { type: Number, default: 0 } });

const rvc = ref({ ok: false, root: '', models: [], indices: [] });
const outputs = ref([]);
const outDir = ref('');
const onnxF0 = ref('harvest');
const customOutDir = ref('');
const outMsg = ref('');
const version = ref('');
const theme = ref('light');
const busy = ref('');
const error = ref('');
const patchUrl = ref('');
const patchSaved = ref(false);
const playing = ref('');
const audioEl = ref(null);
const singCache = ref({ ok: false, root: '', items: [], totalMB: 0 });

// ---------- 音频输入输出 ----------
const audio = audioState.settings;
const audioCard = ref(null);
const audioMsg = ref('');
const audioErr = ref('');
// 跟唱评分档位（配置 config.json 的 singDifficulty，与舞台页同一个字段）
const ratingLevel = ref('standard');
async function saveRatingLevel() {
  try { await window.api.configSet({ singDifficulty: ratingLevel.value }); } catch (_) {}
}
// 诊断包 / 环境检查 / 音频状态快照
const diagBusy = ref(false);
const diagMsg = ref('');
async function exportDiag() {
  if (diagBusy.value) return;
  diagBusy.value = true;
  diagMsg.value = '正在打包日志与设备信息…';
  try {
    const r = await window.api.diagExport();
    diagMsg.value = r && r.ok ? ('已导出：' + r.path) : ((r && r.error) || '导出失败');
  } catch (e) { diagMsg.value = String(e && e.message || e); }
  finally { diagBusy.value = false; }
}
const envInfo = ref(null);
const envBusy = ref(false);
const envMsg = ref('');
async function runEnvCheck() {
  if (envBusy.value) return;
  envBusy.value = true;
  try {
    const r = await window.api.envCheck();
    if (r && r.ok) envInfo.value = r;
  } catch (_) {}
  finally { envBusy.value = false; }
}
async function fixEnv(check) {
  if (!check) return;
  envMsg.value = '';
  if (check.key === 'models' && window.api.downloadModels) {
    envMsg.value = '开始下载缺失模型…';
    try { await window.api.downloadModels(); envMsg.value = '模型下载流程已启动'; } catch (e) { envMsg.value = String(e && e.message || e); }
  } else if (check.key === 'rvc' && window.api.rvcInstall) {
    envMsg.value = '开始安装带训练的 RVC…';
    try { const r = await window.api.rvcInstall({}); envMsg.value = r && r.ok ? '安装完成' : ((r && r.error) || '安装未完成，可在训练页重试'); } catch (e) { envMsg.value = String(e && e.message || e); }
    runEnvCheck();
  } else if (check.key === 'python') {
    envMsg.value = '运行环境缺少 Python 依赖包：请重新安装或修复运行环境（payload），再点「重新检查」';
  } else {
    envMsg.value = check.fix || '按提示处理后点「重新检查」';
  }
}
// ---------- 训练包（按需下载） ----------
const pack = ref({ status: 'checking', percent: 0, installed: false });
const packMsg = ref('');
const packSource = ref('');
let packOff = null;
function fmtBytes(n) { const v = Number(n) || 0; if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB'; if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'; if (v >= 1024) return (v / 1024).toFixed(0) + ' KB'; return v + ' B'; }
function packStatusText(p) {
  const map = { not_installed: '未安装', downloading: '下载中', installing: '安装中', installed: '已安装', failed: '安装失败', corrupt: '已损坏', update_available: '可更新', checking: '检查中' };
  return map[p && p.status] || (p && p.status) || '未知';
}
async function loadPack(refresh) {
  try {
    const r = await window.api.packStatus({ refresh: !!refresh });
    if (r) { pack.value = r; if (r.error && r.status === 'failed') packMsg.value = r.error; }
    if (r && r.manifestUrl && !packSource.value) packSource.value = r.manifestUrl;
  } catch (e) { packMsg.value = String(e && e.message || e); }
}
async function packDoInstall() {
  packMsg.value = '';
  try { const r = await window.api.packInstall({}); if (r && !r.ok && r.canceled !== true) packMsg.value = r.error || '安装失败'; } catch (e) { packMsg.value = String(e && e.message || e); }
  await loadPack();
}
async function packDoLocal() {
  packMsg.value = '';
  try { const r = await window.api.packInstallLocal({}); if (r && r.ok === false && !r.canceled) packMsg.value = r.error || '本地安装失败'; } catch (e) { packMsg.value = String(e && e.message || e); }
  await loadPack();
}
async function packDoCancel() { try { await window.api.packCancel(); } catch (_) {} await loadPack(); }
async function packDoUninstall() { try { const r = await window.api.packUninstall(); if (r && r.ok === false) packMsg.value = r.error || ''; } catch (_) {} await loadPack(); }
async function packDoCheck() { packMsg.value = ''; try { const r = await window.api.packCheck(); if (r && !r.ok) packMsg.value = r.error || '获取清单失败'; } catch (e) { packMsg.value = String(e && e.message || e); } await loadPack(); }
async function packDoSaveSource() {
  packMsg.value = '';
  try { const r = await window.api.packSetSource({ manifestUrl: packSource.value }); if (r && r.ok) { packMsg.value = '清单地址已保存'; await loadPack(); } else packMsg.value = (r && r.error) || '保存失败'; } catch (e) { packMsg.value = String(e && e.message || e); }
}
// ---------- 音色目录（模型 + 索引） ----------
const voices = ref([]);
const voiceMsg = ref('');
async function loadVoices() {
  try { const r = await window.api.voicesList(); if (r && r.ok) voices.value = r.voices || []; } catch (_) {}
}
async function voiceImport() {
  voiceMsg.value = '';
  try {
    const r = await window.api.voicesImport({});
    if (r && r.canceled) return;
    if (r && r.ok) { voiceMsg.value = '已导入：' + (r.voice && r.voice.name); await loadVoices(); refreshRvc(); } else voiceMsg.value = (r && r.error) || '导入失败';
  } catch (e) { voiceMsg.value = String(e && e.message || e); }
}
async function voiceDelete(v) {
  if (!window.confirm('删除音色「' + (v.name || v.id) + '」及其模型/索引？')) return;
  const r = await window.api.voicesDelete({ id: v.id });
  if (r && r.ok) { await loadVoices(); refreshRvc(); } else voiceMsg.value = (r && r.error) || '删除失败';
}
async function voiceExport(v) {
  voiceMsg.value = '';
  const r = await window.api.voicesExport({ id: v.id });
  voiceMsg.value = r && r.ok ? ('已导出音色包：' + r.path) : ((r && r.error) || '导出失败');
}
async function voiceExportOnnx(v) {
  voiceMsg.value = '正在导出 ONNX（需要训练包）…';
  try {
    const r = await window.api.voicesExportOnnx({ model: v.modelPth || v.model, id: v.id, name: v.name, out: v.modelOnnx || (v.modelPth || v.model).replace(/\.pth$/i, '') + '.onnx' });
    voiceMsg.value = r && r.ok ? ('ONNX 导出完成：' + (r.out || '')) : ((r && r.error) || '导出失败');
    await loadVoices();
  } catch (e) { voiceMsg.value = String(e && e.message || e); }
}
// ---------- 共用基础模型（ContentVec / MDX 分离，按需下载） ----------
const sharedModels = ref([]);
const sharedMsg = ref('');
const sharedManifest = ref('');
const sharedProgress = ref({});
const slimOnnx = ref(false);
async function saveSlimOnnx() {
  try { await window.api.configSet({ slimOnnx: !!slimOnnx.value }); } catch (_) {}
}
let sharedOff = null;
async function loadSharedModels() {
  try { const r = await window.api.modelsStatus(); if (r && r.ok) sharedModels.value = r.models || []; } catch (_) {}
}
async function installShared(m) {
  sharedMsg.value = '';
  sharedProgress.value = {};
  try {
    const r = await window.api.modelsInstall({ ids: [m.id] });
    const res = (r && r.results || [])[0];
    if (r && r.ok) sharedMsg.value = '已安装：' + m.name; else sharedMsg.value = (res && res.error) || (r && r.error) || '下载失败';
  } catch (e) { sharedMsg.value = String(e && e.message || e); }
  await loadSharedModels();
}
async function installSharedLocal(m) {
  sharedMsg.value = '';
  try {
    const r = await window.api.modelsInstallLocal({ id: m.id });
    sharedMsg.value = r && r.ok ? ('已从本地安装：' + m.name) : ((r && r.canceled) ? '' : ((r && r.error) || '安装失败'));
  } catch (e) { sharedMsg.value = String(e && e.message || e); }
  await loadSharedModels();
}
async function saveSharedManifest() {
  sharedMsg.value = '';
  try { const r = await window.api.modelsManifest({ url: sharedManifest.value }); sharedMsg.value = r && r.ok ? '共用模型清单已保存' : ((r && r.error) || '保存失败'); } catch (e) { sharedMsg.value = String(e && e.message || e); }
  await loadSharedModels();
}
const toneBusy = ref(false);
const meterOn = ref(false);
const meterLevel = ref(0);
const meterPeak = ref(0);
let meterCtx = null;
let meterStream = null;
let meterSrc = null;
let meterRaf = 0;
let audioSaveTimer = null;
let audioReady = false;

const asioAvailable = computed(() => !!(audioState.probe && audioState.probe.sounddevice && (audioState.probe.asio || []).length));
const asioReason = computed(() => {
  const p = audioState.probe;
  if (!p) return '正在检测音频后端…';
  if (!p.sounddevice) return 'ASIO 不可用：' + (p.reason || 'payload 的 Python 未安装 sounddevice（可选）');
  if (!(p.asio || []).length) return 'ASIO 不可用：系统没有 ASIO 驱动（或未安装 ASIO 声卡驱动）';
  return '';
});
const btHint = computed(() => {
  const outs = audioState.outputs.find((d) => d.deviceId === audio.outputId);
  const ins = audioState.inputs.find((d) => d.deviceId === audio.inputId);
  const names = [outs && outs.label, ins && ins.label].filter(Boolean);
  if (names.some((n) => isBluetooth(n))) return '当前选了蓝牙设备：蓝牙会有 100~300ms 额外延迟，跟唱/评分建议用有线耳机。';
  return '';
});

watch(audioState.settings, () => {
  if (!audioReady) return;
  if (audioSaveTimer) clearTimeout(audioSaveTimer);
  audioSaveTimer = setTimeout(() => { saveAudioPatch(JSON.parse(JSON.stringify(audioState.settings))); }, 350);
}, { deep: true });

async function saveAudioPatch(patch) {
  try {
    const r = await window.api.audioSet(patch);
    if (r && r.ok === false) audioErr.value = r.error || '保存失败';
  } catch (e) { audioErr.value = String(e.message || e); }
}

async function refreshAudioList() {
  await refreshAudioDevices();
  if (audioState.devicesError) audioErr.value = audioState.devicesError;
  else audioMsg.value = '设备列表已刷新（输入 ' + audioState.inputs.length + ' 个 · 输出 ' + audioState.outputs.length + ' 个）';
}

async function checkAsio() {
  audioMsg.value = '正在检测音频后端…';
  await probeAudioBackend();
  audioMsg.value = asioAvailable.value ? '检测到可用 ASIO 后端' : asioReason.value;
}

async function resetAudio() {
  stopMeter();
  await resetAudioSettings();
  audioState.audioFocus = false;
  audioMsg.value = '已恢复默认音频设置';
}

async function onDeviceChange() {
  await refreshAudioDevices();
  let changed = false;
  if (audio.outputId && !audioState.outputs.some((d) => d.deviceId === audio.outputId)) {
    audio.outputId = '';
    changed = true;
    audioMsg.value = '输出设备已断开，自动回退到系统默认输出';
  }
  if (audio.inputId && !audioState.inputs.some((d) => d.deviceId === audio.inputId)) {
    audio.inputId = '';
    changed = true;
    audioMsg.value = (audioMsg.value ? audioMsg.value + '；' : '') + '输入设备已断开，自动回退到系统默认输入';
  }
  if (!changed) audioMsg.value = '设备有变化，列表已刷新';
}

let toneCtx = null;
async function testTone() {
  if (toneBusy.value) return;
  toneBusy.value = true;
  audioErr.value = '';
  audioMsg.value = '';
  try {
    if (toneCtx) { try { await toneCtx.close(); } catch (_) {} toneCtx = null; }
    const sr = Number(audio.sampleRate) || 48000;
    const hint = audio.bufferSize === 'low' ? 'interactive' : (audio.bufferSize === 'stable' ? 'playback' : 'balanced');
    const Ctx = window.AudioContext || window.webkitAudioContext;
    toneCtx = new Ctx({ sampleRate: sr, latencyHint: hint });
    if (typeof toneCtx.setSinkId === 'function') {
      try { await toneCtx.setSinkId(audio.outputId || ''); }
      catch (e) {
        audioMsg.value = '所选输出设备打不开，已回退系统默认：' + String(e.message || e);
        try { await toneCtx.setSinkId(''); } catch (_) {}
      }
    }
    await toneCtx.resume();
    const osc = toneCtx.createOscillator();
    const gain = toneCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 440;
    gain.gain.value = 0.1;
    osc.connect(gain);
    gain.connect(toneCtx.destination);
    osc.start();
    setTimeout(() => { try { osc.stop(); toneCtx.close(); } catch (_) {} toneCtx = null; toneBusy.value = false; }, 1200);
    audioMsg.value = '已向所选输出发送测试音（440Hz，1.2 秒）';
  } catch (e) {
    toneBusy.value = false;
    audioErr.value = '测试音失败：' + String(e.message || e);
  }
}

async function startMeter() {
  stopMeter();
  audioErr.value = '';
  audioMsg.value = '';
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { audioErr.value = '当前环境不支持麦克风采集'; return; }
  try {
    const constraints = {
      audio: {
        deviceId: audio.inputId ? { exact: audio.inputId } : undefined,
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        channelCount: Number(audio.inputChannels) || 1,
        sampleRate: Number(audio.sampleRate) || 48000
      }, video: false
    };
    meterStream = await navigator.mediaDevices.getUserMedia(constraints);
    await refreshAudioDevices();
    const sr = Number(audio.sampleRate) || 48000;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    meterCtx = new Ctx({ sampleRate: sr, latencyHint: 'interactive' });
    meterSrc = meterCtx.createMediaStreamSource(meterStream);
    const an = meterCtx.createAnalyser();
    an.fftSize = 1024;
    meterSrc.connect(an);
    const buf = new Uint8Array(an.fftSize);
    const loop = () => {
      an.getByteTimeDomainData(buf);
      let sum = 0; let peak = 0;
      for (let i = 0; i < buf.length; i += 1) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      meterLevel.value = Math.min(1, Math.sqrt(sum / buf.length) * 3);
      meterPeak.value = peak;
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
    meterOn.value = true;
    audioMsg.value = '输入电平表已开启：对着麦克风说话，看电平条';
  } catch (e) {
    stopMeter();
    const name = e && e.name;
    audioErr.value = '打开输入设备失败：' + (name === 'NotFoundError' ? '找不到麦克风/输入设备' : (name === 'NotAllowedError' ? '麦克风权限被拒绝' : String(e.message || e)));
  }
}

function stopMeter() {
  if (meterRaf) { cancelAnimationFrame(meterRaf); meterRaf = 0; }
  try { if (meterSrc) meterSrc.disconnect(); } catch (_) {}
  meterSrc = null;
  try { if (meterStream) meterStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  meterStream = null;
  try { if (meterCtx) meterCtx.close(); } catch (_) {}
  meterCtx = null;
  meterOn.value = false;
  meterLevel.value = 0;
  meterPeak.value = 0;
}

const totalModelMB = computed(() => (rvc.value.models || []).reduce((s, m) => s + (m.sizeMB || 0), 0));
const totalOutMB = computed(() => outputs.value.reduce((s, f) => s + (f.sizeMB || 0), 0));

function voiceOf(name) {
  // 翻唱_歌名_音色_时间戳.wav → 取第三段作为音色
  const m = String(name || '').replace(/\.(wav|mp3)$/i, '').split('_');
  if (m.length >= 3 && m[0] === '翻唱') return m[m.length - 2];
  return '翻唱';
}

function fmtDate(ms) {
  try { return new Date(ms).toISOString().slice(5, 16).replace('T', ' '); } catch (_) { return ''; }
}

async function refreshRvc() {
  busy.value = 'rvc';
  try {
    rvc.value = await window.api.rvcInfo();
    stampCache('models');
  } catch (e) { error.value = String(e.message || e); }
  busy.value = '';
}

async function refreshOutputs() {
  busy.value = 'out';
  try {
    const r = await window.api.coverOutputs();
    if (r && r.ok) { outputs.value = r.files; outDir.value = r.dir; }
    else if (r) error.value = r.error || '';
  } catch (e) { error.value = String(e.message || e); }
  busy.value = '';
}

async function refresh() {
  await Promise.all([refreshRvc(), refreshOutputs(), refreshSing()]);
}

async function refreshSing() {
  try {
    const r = await window.api.singCacheInfo();
    if (r && r.ok) singCache.value = r;
  } catch (e) { error.value = String(e.message || e); }
}

async function clearSingCache() {
  if (!confirm('清理 K歌 缓存（分离后的伴奏 / AI 人声 / 解码的歌曲副本）？不影响原歌曲和已导出的成品。')) return;
  const r = await window.api.singClearCache();
  if (r && r.ok) { await refreshSing(); error.value = 'K歌 缓存已清空'; setTimeout(() => { error.value = ''; }, 3000); }
  else error.value = (r && r.error) || '清理失败';
}

function openSingDir() { window.api.singOpenDir({}); }

async function pruneAll() {
  if (!confirm('删除所有历史检查点（_eNN_sMM 结尾的 .pth）？只保留最终模型。')) return;
  const r = await window.api.rvcPrune();
  if (r && r.ok) { await refreshRvc(); error.value = (r.removed ? ('已删除 ' + r.removed + ' 个检查点') : '没有需要清理的检查点'); setTimeout(() => { error.value = ''; }, 3000); }
  else error.value = (r && r.error) || '清理失败';
}

async function importModel() {
  const r = await window.api.voicesImport({});
  if (r && r.ok) { await loadVoices(); await refreshRvc(); }
  else if (r && !r.canceled) error.value = r.error || '导入失败';
}

async function deleteModel(m) {
  if (!confirm('删除模型 ' + m.name + ' ？')) return;
  const r = await window.api.rvcDelete({ path: m.path });
  if (r && r.ok) await refreshRvc();
  else error.value = (r && r.error) || '删除失败';
}

async function deleteOutput(f) {
  if (!confirm('删除成品 ' + f.name + ' ？')) return;
  const r = await window.api.coverDelete({ path: f.path });
  if (r && r.ok) await refreshOutputs();
  else error.value = (r && r.error) || '删除失败';
}

function play(f) {
  playing.value = f.path;
  if (audioEl.value) { audioEl.value.src = 'file:///' + f.path.replace(/\\/g, '/'); audioEl.value.play().catch(() => {}); }
}

async function saveOnnxF0() {
  try {
    const r = await window.api.configSet({ onnxF0: onnxF0.value === 'dio' ? 'dio' : 'harvest' });
    outMsg.value = (r && r.ok !== false) ? 'F0 设置已保存（已有 AI 人声缓存会重新转换）' : '保存失败';
  } catch (e) { error.value = String(e && e.message || e); }
}
async function saveOutputDir() {
  try {
    const dir = String(customOutDir.value || '').trim();
    const r = await window.api.configSet({ outputDir: dir });
    if (r && r.ok !== false) {
      outMsg.value = dir ? ('输出目录已保存：' + dir) : '输出目录已恢复默认（D:\\织声成品）';
      await refreshOutputs();
      setTimeout(() => { outMsg.value = ''; }, 4000);
    }
  } catch (e) { error.value = String(e && e.message || e); }
}
function openOutputDir() { window.api.openCoverOutput(); }
function openRvcDir() {
  if (rvc.value.root) window.api.openDir({ path: rvc.value.root });
  else window.api.voicesOpenDir();
}
function openLogs() { window.api.openLogs(); }
function openFolder() { window.api.openFolder(); }
function checkUpdate() { window.api.patchCheck(); }
function setTheme(next) {
  theme.value = next;
  document.documentElement.setAttribute('data-theme', next === 'graphite' ? 'graphite' : 'light');
  window.dispatchEvent(new CustomEvent('vs-theme', { detail: next }));
  try { localStorage.setItem('vs-theme-3', next); } catch (_) {}
}
async function savePatchUrl() {
  const r = await window.api.configSet({ patchUrl: String(patchUrl.value || '').trim().replace(/\/+$/, '') });
  if (r.ok) { patchSaved.value = true; setTimeout(() => { patchSaved.value = false; }, 1500); }
  else error.value = r.error || '保存失败';
}

onMounted(async () => {
  theme.value = document.documentElement.dataset.theme === 'graphite' ? 'graphite' : 'light';
  try {
    const st = await window.api.state();
    version.value = (st && st.version) || '';
  } catch (_) {}
  try {
    const cfg = await window.api.configGet();
    if (cfg && cfg.patchUrl) patchUrl.value = cfg.patchUrl;
    if (cfg && ['loose', 'standard', 'strict'].includes(cfg.singDifficulty)) ratingLevel.value = cfg.singDifficulty;
    if (cfg && cfg.onnxF0 === 'dio') onnxF0.value = 'dio';
    if (cfg && cfg.outputDir) customOutDir.value = cfg.outputDir;
  } catch (_) {}
  await refresh();
  await loadPack();
  await loadVoices();
  await loadSharedModels();
  try { const cfg = await window.api.configGet(); if (cfg && cfg.slimOnnx) slimOnnx.value = true; } catch (_) {}
  try { sharedOff = window.api.on('models:progress', (p) => { if (p && p.id) sharedProgress.value = Object.assign({}, sharedProgress.value, { [p.id]: p }); }); } catch (_) {}
  try { packOff = window.api.on('pack:status', (p) => { if (p) pack.value = p; }); } catch (_) {}
  // 音频设置
  await loadAudioState();
  audioReady = true;
  if (!audioState.probe) probeAudioBackend();
  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', onDeviceChange);
  }
  if (audioState.audioFocus) {
    audioState.audioFocus = false;
    await nextTick();
    try { audioCard.value && audioCard.value.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (_) {}
  }
});

onUnmounted(() => {
  try { if (packOff) packOff(); } catch (_) {}
  try { if (sharedOff) sharedOff(); } catch (_) {}
  stopMeter();
  if (audioSaveTimer) { clearTimeout(audioSaveTimer); audioSaveTimer = null; }
  try { toneCtx && toneCtx.close(); } catch (_) {}
  if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
    navigator.mediaDevices.removeEventListener('devicechange', onDeviceChange);
  }
});
</script>

<template>
  <div class="settings-daw">
    <main class="settings-main">
      <section class="card" id="audio-card" ref="audioCard">
        <div class="head">
          <span>音频</span>
          <div class="head-actions">
            <span class="muted">{{ audio.sampleRate }} Hz · {{ bufferLabel(audio.bufferSize) }} · ~{{ estimateLatencyMs(audio) }} ms</span>
            <button class="btn mini" @click="refreshAudioList">刷新设备</button>
            <button class="btn mini" @click="resetAudio">恢复默认</button>
          </div>
        </div>
        <div class="audio-grid">
          <label class="al">后端</label>
          <div class="av">
            <select v-model="audio.backend" class="sel">
              <option value="system">系统默认（WASAPI 共享）</option>
              <option value="asio" :disabled="!asioAvailable">ASIO{{ asioAvailable ? '（低延迟 / 独占）' : '（当前环境不可用）' }}</option>
            </select>
            <div class="muted small" v-if="!asioAvailable">{{ asioReason }}</div>
          </div>

          <label class="al">输出设备</label>
          <select v-model="audio.outputId" class="sel">
            <option value="">系统默认输出</option>
            <option v-for="d in audioState.outputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}{{ guessDeviceType(d.label) ? ' · ' + guessDeviceType(d.label) : '' }}</option>
          </select>

          <label class="al">输入设备</label>
          <select v-model="audio.inputId" class="sel">
            <option value="">系统默认输入</option>
            <option v-for="d in audioState.inputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}{{ guessDeviceType(d.label) ? ' · ' + guessDeviceType(d.label) : '' }}</option>
          </select>

          <label class="al">采样率</label>
          <select v-model.number="audio.sampleRate" class="sel">
            <option :value="44100">44.1 kHz</option>
            <option :value="48000">48 kHz</option>
          </select>

          <label class="al">缓冲档位</label>
          <select v-model="audio.bufferSize" class="sel">
            <option v-for="b in BUFFER_OPTIONS" :key="b.id" :value="b.id">{{ b.label }}（{{ b.frames }} 帧）</option>
          </select>

          <label class="al">输出声道</label>
          <select v-model.number="audio.outputChannels" class="sel">
            <option :value="2">立体声（2）</option>
            <option :value="1">单声道（1）</option>
          </select>

          <label class="al">输入声道</label>
          <select v-model.number="audio.inputChannels" class="sel">
            <option :value="1">单声道（1）</option>
            <option :value="2">立体声（2）</option>
          </select>

          <label class="al">延迟校准</label>
          <div class="av">
            <div class="offset-row">
              <Slider v-model="audio.latencyOffsetMs" :min="-200" :max="200" :step="5" />
              <input class="num" type="number" min="-200" max="200" step="5" v-model.number="audio.latencyOffsetMs" />
              <span class="muted small">ms</span>
            </div>
            <div class="muted small">麦克风延迟补偿：-200 ~ +200 ms</div>
          </div>

          <label class="al">噪声阈值</label>
          <div class="av">
            <div class="offset-row">
              <Slider v-model="audio.noiseGateDb" :min="-70" :max="-20" :step="1" />
              <input class="num" type="number" min="-70" max="-20" step="1" v-model.number="audio.noiseGateDb" />
              <span class="muted small">dBFS</span>
            </div>
            <div class="muted small">输入电平低于这个值的帧当作静音（实时音高条显示“没唱”），默认 -45 dBFS</div>
          </div>

          <label class="al">跟唱评分</label>
          <select class="sel" v-model="ratingLevel" @change="saveRatingLevel">
            <option value="loose">宽松</option>
            <option value="standard">标准</option>
            <option value="strict">严格</option>
          </select>
        </div>

        <div class="audio-actions">
          <button class="btn mini" :disabled="toneBusy" @click="testTone">{{ toneBusy ? '播放中…' : '测试输出' }}</button>
          <button class="btn mini" @click="meterOn ? stopMeter() : startMeter()">{{ meterOn ? '停止电平' : '测输入电平' }}</button>
          <div class="meter"><div class="meter-fill" :style="{ width: Math.round(meterLevel * 100) + '%' }"></div></div>
          <label class="chk"><input type="checkbox" v-model="audio.monitor" /> 输入监听</label>
          <button class="btn mini" @click="checkAsio">检测 ASIO</button>
        </div>
        <div class="muted small" v-if="audioMsg">{{ audioMsg }}</div>
        <div class="alert" v-if="audioErr">{{ audioErr }}</div>

        <div class="route-note">
          <div><b>机架接法</b>：输出选虚拟声卡播放设备（CABLE Input / VoiceMeeter Input）→ 机架 / OBS 的输入选它，就能收到伴奏、AI 人声和跟唱；机架输出选虚拟设备（CABLE Output / VoiceMeeter Output）→ 织声的输入选它，机架处理过的声音进来做音高和评分。</div>
          <div><b>ASIO 提示</b>：ASIO 通常独占。机架占着 ASIO 驱动时织声不能再开同一个 ASIO 设备，请改用「系统默认（WASAPI 共享）」或虚拟声卡回路。</div>
          <div class="bt" v-if="btHint">{{ btHint }}</div>
        </div>
      </section>

      <section class="card">
        <div class="head">
          <span>音频引擎状态快照</span>
          <div class="head-actions">
            <span class="muted">{{ audioStats.updatedAt ? ('更新于 ' + audioStats.updatedAt) : '跟唱时自动更新' }}</span>
          </div>
        </div>
        <div class="stat-grid">
          <div class="stat-cell"><span class="muted small">采样率</span><b>{{ audioStats.sampleRate ? audioStats.sampleRate + ' Hz' : '—' }}</b></div>
          <div class="stat-cell"><span class="muted small">估算延迟</span><b>{{ audioStats.latencyMs ? audioStats.latencyMs + ' ms' : '—' }}</b></div>
          <div class="stat-cell"><span class="muted small">丢帧（块）</span><b>{{ audioStats.dropped }}</b></div>
          <div class="stat-cell"><span class="muted small">收到帧数</span><b>{{ audioStats.frames }}</b></div>
          <div class="stat-cell"><span class="muted small">输入电平</span><b>{{ audioStats.level ? (Math.round(20 * Math.log10(Math.max(1e-6, audioStats.level))) + ' dBFS') : '—' }}</b></div>
          <div class="stat-cell"><span class="muted small">看门狗恢复</span><b>{{ audioStats.watchdog }} 次</b></div>
        </div>
        <div class="muted small" style="margin-top:6px">在舞台页唱一次后刷新；音频线程无响应时看门狗会自动重建。</div>
      </section>

      <section class="card">
        <div class="head">
          <span>环境检查（舞台 / 依赖）</span>
          <div class="head-actions">
            <button class="btn mini" :disabled="envBusy" @click="runEnvCheck">{{ envBusy ? '检查中…' : '重新检查' }}</button>
          </div>
        </div>
        <div v-if="!envInfo" class="muted small">尚未检查：点「重新检查」查看 Python 包、模型文件、RVC 环境与音源插件状态</div>
        <div v-else class="env-list">
          <div v-for="c in envInfo.checks" :key="c.key" class="env-row">
            <span class="env-dot" :class="{ ok: c.ok }">{{ c.ok ? '✓' : '!' }}</span>
            <span class="env-title">{{ c.title }}</span>
            <span class="muted small env-detail">{{ c.detail }}</span>
            <button class="btn mini" v-if="!c.ok && c.key !== 'plugins'" @click="fixEnv(c)">补齐</button>
          </div>
        </div>
        <div class="muted small" v-if="envMsg" style="margin-top:4px">{{ envMsg }}</div>
      </section>

      <section class="card">
        <div class="head">
          <span>诊断日志</span>
          <div class="head-actions">
            <button class="btn mini primary" :disabled="diagBusy" @click="exportDiag">{{ diagBusy ? '打包中…' : '导出诊断包' }}</button>
          </div>
        </div>
        <div class="muted small">按子系统分文件记录 audio / sing / cover / models / devices，并打包日志与设备信息（不含参考文本、歌词等隐私内容）。</div>
        <div class="muted small" v-if="diagMsg" style="margin-top:4px;word-break:break-all">{{ diagMsg }}</div>
      </section>

<section class="card">
        <div class="head">
          <span>训练包（按需下载）</span>
          <div class="head-actions">
            <span class="muted">{{ packStatusText(pack) }}<template v-if="pack.version"> · v{{ pack.version }}</template><template v-if="pack.diskBytes"> · 占用 {{ fmtBytes(pack.diskBytes) }}</template></span>
          </div>
        </div>
        <div v-if="pack.status === 'downloading'" class="muted small">
          下载中 {{ Math.round(pack.percent || 0) }}% · {{ fmtBytes(pack.received) }} / {{ fmtBytes(pack.total) }}<template v-if="pack.speedBps"> · {{ fmtBytes(pack.speedBps) }}/s</template><template v-if="pack.etaSec"> · 剩余约 {{ pack.etaSec }} 秒</template>
        </div>
        <div v-else-if="pack.status === 'installing'" class="muted small">安装中（解压 + 校验）…</div>
        <div v-else-if="pack.error" class="muted small" style="color:var(--err)">{{ pack.error }}</div>
        <div class="muted small">训练包包含 PyTorch/CUDA、RVC 训练流水线、索引构建与 ONNX 导出脚本；不安装也能正常唱歌/翻唱/跟唱（导入已有模型即可）。</div>
        <div class="row" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
          <button class="btn mini primary" v-if="pack.status === 'not_installed' || pack.status === 'failed' || pack.status === 'corrupt' || pack.status === 'update_available'" @click="packDoInstall">{{ pack.status === 'update_available' ? '下载更新' : '下载安装' }}</button>
          <button class="btn mini" v-if="pack.status === 'downloading' || pack.status === 'installing'" @click="packDoCancel">取消</button>
          <button class="btn mini" v-if="pack.status === 'installed' || pack.status === 'update_available' || pack.status === 'corrupt'" @click="packDoUninstall">卸载</button>
          <button class="btn mini" @click="packDoLocal">从本地压缩包安装…</button>
          <button class="btn mini" @click="packDoCheck">检查更新</button>
        </div>
        <div class="row" style="display:flex;gap:6px;align-items:center;margin-top:6px">
          <span class="muted small">清单地址</span>
          <input class="inp" style="flex:1;min-width:120px;height:26px;border:1px solid var(--line);border-radius:5px;background:var(--panel);color:var(--text);padding:0 6px" v-model="packSource" placeholder="https://…/training-manifest.json 或本地路径" />
          <button class="btn mini" @click="packDoSaveSource">保存</button>
        </div>
        <div class="muted small" v-if="packMsg" style="margin-top:4px;word-break:break-all">{{ packMsg }}</div>
      </section>

      <section class="card">
        <div class="head">
          <span>音色目录（模型 + 检索索引）</span>
          <div class="head-actions">
            <button class="btn mini" @click="voiceImport">导入已有模型…</button>
            <button class="btn mini" @click="loadVoices">刷新</button>
          </div>
        </div>
        <div class="list" v-if="voices.length">
          <div v-for="v in voices" :key="v.id" class="row">
            <span class="badge" :class="v.engine === 'onnx' ? 'model' : ''">{{ v.engine === 'onnx' ? 'ONNX' : 'PTH' }}</span>
            <span class="name mono" :title="v.dir">{{ v.name }}</span>
            <span class="badge" v-if="v.hasIndex">含检索索引{{ v.indexVectors ? (' ' + v.indexVectors) : '' }}</span>
            <span class="badge" v-if="slimOnnx && v.modelPth && !v.hasInt8" style="color:var(--warn);border-color:var(--warn)">缺 int8 · 回退 fp32</span>
            <span class="badge" v-else>无索引</span>
            <span class="meta">{{ v.sampleRate ? (v.sampleRate + ' Hz') : '' }} {{ v.sr || '' }} · {{ v.modelSizeMB || '?' }} MB</span>
            <button class="btn mini" @click="voiceExport(v)">导出包</button>
            <button class="btn mini" v-if="v.modelPth" @click="voiceExportOnnx(v)">导出 ONNX</button>
            <button class="btn mini danger" @click="voiceDelete(v)">删除</button>
          </div>
        </div>
        <div class="empty" v-else>
          <b>音色目录还是空的</b>
          点「导入已有模型…」可选 .pth / .onnx 和同名 .index；训练完成后会自动登记到这里（含检索索引）。
        </div>
        <div class="muted small" v-if="voiceMsg" style="margin-top:4px;word-break:break-all">{{ voiceMsg }}</div>
      </section>

<section class="card">
        <div class="head">
          <span>共用基础模型（按需下载）</span>
          <div class="head-actions">
            <button class="btn mini" @click="loadSharedModels">刷新</button>
          </div>
        </div>
        <div class="list" v-if="sharedModels.length">
          <div v-for="m in sharedModels" :key="m.id" class="row">
            <span class="badge" :class="m.installed ? '' : 'model'">{{ m.installed ? '已就绪' : '未下载' }}</span>
            <span class="name mono" :title="m.path" :style="(m.id && m.id.indexOf('-int8') >= 0 && !m.installed) ? 'opacity:.55' : ''">{{ m.name }}</span>
            <span class="meta" v-if="m.id && m.id.indexOf('-int8') >= 0 && !m.installed" title="可选量化模型；未安装时省空间模式自动回退 fp32">可选 · 缺文件时回退 fp32</span>
            <span class="meta">{{ m.installed ? fmtBytes(m.size) : (m.expectedSize ? fmtBytes(m.expectedSize) : '待下载') }}</span>
            <span class="meta" v-if="sharedProgress[m.id] && sharedProgress[m.id].stage === 'downloading'">{{ sharedProgress[m.id].percent || 0 }}% · {{ fmtBytes(sharedProgress[m.id].received) }}/{{ fmtBytes(sharedProgress[m.id].total) }}</span>
            <button class="btn mini primary" v-if="!m.installed" @click="installShared(m)">下载</button>
            <button class="btn mini" v-if="!m.installed" @click="installSharedLocal(m)">从本地选择…</button>
          </div>
        </div>
        <label class="muted small" style="display:flex;align-items:center;gap:6px;margin:6px 0"><input type="checkbox" v-model="slimOnnx" @change="saveSlimOnnx" /> 省空间模式（实验性 int8：ContentVec + 音色 model.int8.onnx，默认关闭）</label>
        <div class="muted small">下载带 SHA-256 校验、断点续传与磁盘空间预检；默认保存到 payload/onnx。{{ sharedModels.some(m => !m.installed) ? '未下载时 ONNX 分离 / 翻唱跟唱会提示缺少模型。' : '' }}</div>
        <div class="row" style="display:flex;gap:6px;align-items:center;margin-top:6px">
          <span class="muted small">清单地址</span>
          <input class="inp" style="flex:1;min-width:120px;height:26px;border:1px solid var(--line);border-radius:5px;background:var(--panel);color:var(--text);padding:0 6px" v-model="sharedManifest" placeholder="https://…/models-manifest.json" />
          <button class="btn mini" @click="saveSharedManifest">保存</button>
        </div>
        <div class="muted small" v-if="sharedMsg" style="margin-top:4px;word-break:break-all">{{ sharedMsg }}</div>
      </section>

            <section class="card" v-if="!rvc.baseOnly">
        <div class="head">
          <span>RVC 模型</span>
          <div class="head-actions">
            <span class="muted" title="">{{ (rvc.models || []).length }} 个模型 · {{ totalModelMB.toFixed(1) }} MB · {{ cacheLabel('models', '本地模型') }}</span>
            <button class="btn mini" @click="importModel">导入模型…</button>
            <button class="btn mini" @click="openRvcDir">打开目录</button>
            <button class="btn mini" :disabled="busy === 'rvc'" @click="refreshRvc">刷新</button>
            <button class="btn mini danger" @click="pruneAll">清理检查点</button>
          </div>
        </div>

        <div class="list" v-if="(rvc.models || []).length">
          <div v-for="m in rvc.models" :key="m.path" class="row">
            <span class="badge model">RVC</span>
            <span class="name mono" :title="m.path">{{ m.name }}</span>
            <span class="badge" v-if="m.engine === 'onnx'">ONNX</span>
            <span class="badge" v-if="m.hasIndex">含索引</span>
            <span class="meta">{{ m.sizeMB }} MB</span>
            <span class="meta">{{ fmtDate(m.mtime) }}</span>
            <button class="btn mini danger" @click="deleteModel(m)">删除</button>
          </div>
        </div>
        <div class="empty" v-else>
          <b>还没有 RVC 模型</b>
          把 .pth 和配套 .index 放进来，或点「导入模型…」选择文件（同目录的 .index 会自动一起导入）。
        </div>

        <div class="foot muted" v-if="(rvc.indices || []).length">
          索引 {{ rvc.indices.length }} 个 · 模型目录：<span class="mono">{{ rvc.root }}</span>
        </div>
      </section>

      <section class="card">
        <div class="head">
          <span>成品记录</span>
          <div class="head-actions">
            <span class="muted">{{ outputs.length }} 个 · {{ totalOutMB.toFixed(1) }} MB</span>
            <button class="btn mini" @click="openOutputDir">打开成品目录</button>
            <button class="btn mini" :disabled="busy === 'out'" @click="refreshOutputs">刷新</button>
          </div>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;border-bottom:1px solid var(--line-soft);padding-bottom:6px">
          <span class="muted small">成品输出目录</span>
          <input class="inp" style="flex:1;min-width:200px" v-model="customOutDir" placeholder="默认 D:\织声成品（留空恢复默认）" />
          <button class="btn mini" @click="saveOutputDir">保存目录</button>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center;border-bottom:1px solid var(--line-soft);padding-bottom:6px">
          <span class="muted small">ONNX 翻唱 F0</span>
          <select class="sel" v-model="onnxF0" @change="saveOnnxF0">
            <option value="harvest">质量优先（harvest，较慢）</option>
            <option value="dio">速度优先（dio，较快）</option>
          </select>
        </div>
        <div class="foot muted" v-if="outDir">当前成品目录：<span class="mono">{{ outDir }}</span></div>
        <div class="muted small" v-if="outMsg">{{ outMsg }}</div>
        <div class="list" v-if="outputs.length">
          <div v-for="f in outputs" :key="f.path" class="row" :class="{ playing: playing === f.path }">
            <span class="badge">{{ voiceOf(f.name) }}</span>
            <span class="name mono" :title="f.path">{{ f.name }}</span>
            <span class="meta">{{ f.sizeMB }} MB</span>
            <span class="meta">{{ fmtDate(f.mtime) }}</span>
            <button class="btn mini" @click="play(f)">播放</button>
            <button class="btn mini danger" @click="deleteOutput(f)">删除</button>
          </div>
        </div>
        <div class="empty" v-else><b>还没有成品</b>翻唱完成后会自动出现在这里。</div>
        <audio ref="audioEl" style="display: none"></audio>
      </section>

      <section class="card">
        <div class="head">
          <span>K歌 缓存</span>
          <div class="head-actions">
            <span class="muted">{{ (singCache.items || []).length }} 首 · {{ singCache.totalMB || 0 }} MB</span>
            <button class="btn mini" @click="openSingDir">打开目录</button>
            <button class="btn mini" :disabled="busy === 'sing'" @click="refreshSing">刷新</button>
            <button class="btn mini danger" @click="clearSingCache">清理缓存</button>
          </div>
        </div>
        <div class="list" v-if="(singCache.items || []).length">
          <div v-for="s in singCache.items" :key="s.id" class="row">
            <span class="badge">K歌</span>
            <span class="name mono" :title="s.id">{{ s.id }}</span>
            <span class="meta">{{ s.sizeMB }} MB</span>
          </div>
        </div>
        <div class="empty" v-else><b>还没有 K歌 缓存</b>在 K歌 页选一首歌、点「准备音轨」后，这里会多一首（含分离的伴奏与 AI 人声）。</div>
        <div class="foot muted" v-if="singCache.root">缓存目录：<span class="mono">{{ singCache.root }}</span></div>
      </section>

      <div class="alert" v-if="error">{{ error }}</div>
    </main>

    
  </div>
</template>

<style scoped>
.settings-daw { display: grid; grid-template-columns: minmax(0, 1fr); height: 100%; background: var(--bg); }
.settings-daw > * { min-height: 0; }
.settings-main { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; overflow-y: auto; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 9px; }
.head { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-bottom: 1px solid var(--line-soft, var(--line)); font-size: 13px; font-weight: 600; }
.head-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; font-weight: 400; }
.list { display: flex; flex-direction: column; gap: 2px; padding: 6px; max-height: 320px; overflow-y: auto; }
.row { display: flex; align-items: center; gap: 10px; padding: 7px 9px; border-radius: 8px; border: 1px solid transparent; }
.row:hover { background: var(--panel-2); }
.row.playing { background: var(--accent-soft); border-color: var(--accent-line); }
.badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); flex: 0 0 auto; }
.badge.model { color: var(--accent); border-color: var(--accent-line); }
.name { flex: 1; min-width: 0; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-soft); }
.meta { font-size: 11.5px; color: var(--muted); flex: 0 0 auto; }
.empty { padding: 16px 12px; font-size: 12px; color: var(--muted); display: flex; flex-direction: column; gap: 4px; }
.empty b { color: var(--text-soft); font-size: 13px; }
.foot { padding: 8px 12px; font-size: 11px; border-top: 1px solid var(--line-soft, var(--line)); word-break: break-all; }

.settings-side { display: flex; flex-direction: column; border-left: 1px solid var(--line); overflow-y: auto; }
.side-title { padding: 12px 12px 8px; font-size: 12px; letter-spacing: 2px; color: var(--muted); }
.side-sec { display: flex; flex-direction: column; gap: 6px; padding: 9px 12px; border-top: 1px solid var(--line-soft, var(--line)); }
.side-label { font-size: 11.5px; color: var(--muted); }
.kv { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-soft); }
.kv b { font-weight: 500; color: var(--text); }
.seg { display: flex; gap: 4px; }
.seg button { flex: 1; padding: 5px 8px; font-size: 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text-soft); cursor: pointer; }
.seg button.on { border-color: var(--accent); color: var(--accent); font-weight: 600; }
.sel { width: 100%; font-size: 12px; padding: 5px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text); }
.btns { display: flex; align-items: center; gap: 6px; }
.btn { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 7px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.btn:hover { border-color: var(--muted-2, var(--line)); }
.btn.mini { padding: 4px 9px; font-size: 11.5px; }
.btn.wide { width: 100%; }
.btn.danger { color: var(--err); }
.small { font-size: 11px; }

/* 音频设置 */
.audio-grid { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 8px 12px; align-items: center; padding: 10px 12px 4px; }
.audio-grid .al { font-size: 12px; color: var(--muted); }
.audio-grid .av { display: flex; flex-direction: column; gap: 4px; }
.offset-row { display: flex; align-items: center; gap: 8px; }
.offset-row .num { width: 66px; text-align: right; font-family: var(--mono, monospace); font-size: 12px; padding: 2px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text); }
.audio-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 12px 4px; }
.meter { width: 160px; height: 10px; border-radius: 5px; background: var(--panel-2); border: 1px solid var(--line); overflow: hidden; }
.meter-fill { height: 100%; background: var(--accent); transition: width 60ms linear; }
.chk { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-soft); }
.route-note { padding: 8px 12px 12px; font-size: 11.5px; line-height: 1.7; color: var(--muted); border-top: 1px solid var(--line-soft, var(--line)); display: flex; flex-direction: column; gap: 4px; }
.route-note b { color: var(--text-soft); }
.route-note .bt { color: #d8a13a; }
.stat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.stat-cell { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border: 1px solid var(--line-soft); border-radius: 6px; background: var(--panel-2); }
.stat-cell b { font-size: 13px; color: var(--text); font-weight: 600; }
.env-list { display: flex; flex-direction: column; gap: 4px; }
.env-row { display: flex; align-items: center; gap: 8px; padding: 4px 6px; border: 1px solid var(--line-soft); border-radius: 6px; }
.env-dot { width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; border: 1px solid var(--err); color: var(--err); flex: 0 0 auto; }
.env-dot.ok { border-color: var(--ok); color: var(--ok); }
.env-title { font-size: 12.5px; flex: 0 0 auto; width: 120px; }
.env-detail { flex: 1; min-width: 0; }
#audio-card { scroll-margin-top: 8px; }
</style>
