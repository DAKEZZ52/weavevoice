<script setup>
import Slider from '../components/Slider.vue';
import { uiState } from '../store';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { stampCache, cacheLabel } from '../cacheInfo.js';

const props = defineProps({ ready: { type: Boolean, default: false } });

const info = ref({ ok: false, root: '', models: [], indices: [] });
const model = ref('');
const index = ref('');
const indexRate = ref(0.75);
const protect = ref(0.4);
const pitch = ref(0);

const song = ref(null);
const preparing = ref(false);
const stage = ref('');
const stageMsg = ref('');
const elapsed = ref(0);
const error = ref('');
const logLines = ref([]);
const exportMsg = ref('');
const exporting = ref(false);
const dragOver = ref(false);

// 三轨
const tracks = ref({
  orig: { on: true, vol: 0.8 },
  inst: { on: false, vol: 0.9 },
  ai: { on: true, vol: 0.9 }
});

// 播放
const playing = ref(false);
const curTime = ref(0);

const origEl = new Audio();
const instEl = new Audio();
const aiEl = new Audio();
let tick = null;
let offs = [];
let elapsedTimer = null;

origEl.preload = 'auto';
instEl.preload = 'auto';
aiEl.preload = 'auto';

function fmtTime(s) {
  s = Math.max(0, Number(s) || 0);
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}
function fmtSecText(s) {
  s = Math.max(0, Math.round(Number(s) || 0));
  const m = Math.floor(s / 60);
  return (m ? m + ' 分 ' : '') + (s % 60) + ' 秒';
}
function pushLog(msg) {
  const d = new Date();
  const ts = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  logLines.value.push(ts + '  ' + msg);
  if (logLines.value.length > 80) logLines.value.shift();
}

const modelBase = computed(() => String(model.value || '').replace(/^.*[\\/]/, '').replace(/\.pth$/i, ''));

// 当前模型 + 变调 对应的 AI 人声
const aiForCurrent = computed(() => {
  const s = song.value;
  if (!s || !Array.isArray(s.ai)) return null;
  const hit = s.ai.find((a) => a.model === model.value && Number(a.pitch) === Number(pitch.value));
  return hit || null;
});
const aiFile = computed(() => {
  const a = aiForCurrent.value;
  if (!a) return '';
  return a.file || String(a.path || '').split(/[\\/]/).pop() || '';
});
const songId = computed(() => (song.value && song.value.id) || '');
const origUrl = computed(() => (songId.value ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/song.wav' : ''));
const instUrl = computed(() => (songId.value && song.value.hasInst ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/inst.wav' : ''));
const aiUrl = computed(() => (songId.value && aiFile.value ? 'wvmedia://sing/' + encodeURIComponent(songId.value) + '/' + encodeURIComponent(aiFile.value) : ''));

const lrc = computed(() => (song.value && Array.isArray(song.value.lrc) ? song.value.lrc : []));
const activeLine = computed(() => {
  const lines = lrc.value;
  if (!lines.length) return -1;
  const t = curTime.value + 0.05;
  let idx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].t <= t) idx = i; else break;
  }
  return idx;
});

const STEP_LIST = [
  { key: 'decode', label: '解码' },
  { key: 'separating', label: '分离' },
  { key: 'converting', label: '转换' },
  { key: 'done', label: '就绪' }
];
const currentStep = computed(() => {
  if (preparing.value) {
    const i = STEP_LIST.findIndex((s) => s.key === stage.value);
    return i < 0 ? 1 : i;
  }
  if (prepared.value) return STEP_LIST.length;
  const i = STEP_LIST.findIndex((s) => s.key === stage.value);
  return i < 0 ? 0 : i;
});
const canPrepare = computed(() => !!song.value && !!model.value && !preparing.value);
const prepared = computed(() => !!aiForCurrent.value);

const activeTrackCount = computed(() => {
  if (!song.value) return 0;
  let n = 0;
  if (tracks.value.orig.on) n += 1;
  if (tracks.value.inst.on && song.value.hasInst) n += 1;
  if (tracks.value.ai.on && aiForCurrent.value) n += 1;
  return n;
});

watch([preparing, stage, elapsed], () => {
  uiState.running = preparing.value;
  uiState.stage = stage.value;
  uiState.label = preparing.value ? (stage.value === 'separating' ? 'K歌 · 分离' : stage.value === 'converting' ? 'K歌 · 转换' : 'K歌 · 处理') : '';
  uiState.elapsed = elapsed.value;
}, { immediate: true });

// ---- 音频同步 ----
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

function applyVolumes() {
  origEl.volume = tracks.value.orig.on ? tracks.value.orig.vol : 0;
  instEl.volume = tracks.value.inst.on ? tracks.value.inst.vol : 0;
  aiEl.volume = tracks.value.ai.on ? tracks.value.ai.vol : 0;
}

watch([origUrl, instUrl, aiUrl], () => {
  setElSrc(origEl, origUrl.value);
  setElSrc(instEl, instUrl.value);
  setElSrc(aiEl, aiUrl.value);
  applyVolumes();
});

watch(tracks, () => {
  applyVolumes();
  if (!playing.value) return;
  if (instEl.src && instEl.paused) instEl.play().catch(() => {});
  if (aiEl.src && aiEl.paused) aiEl.play().catch(() => {});
}, { deep: true });

function syncFollowers() {
  const t = origEl.currentTime;
  for (const el of [instEl, aiEl]) {
    if (!el.src) continue;
    if (Math.abs(el.currentTime - t) > 0.07) { try { el.currentTime = t; } catch (_) {} }
  }
}

function onTick() {
  curTime.value = origEl.currentTime || 0;
  if (!playing.value) return;
  syncFollowers();
  if (instEl.src && instEl.paused) instEl.play().catch(() => {});
  if (aiEl.src && aiEl.paused) aiEl.play().catch(() => {});
}

origEl.addEventListener('timeupdate', () => { curTime.value = origEl.currentTime || 0; });
origEl.addEventListener('ended', () => {
  playing.value = false;
  for (const el of [instEl, aiEl]) { try { el.pause(); } catch (_) {} }
});

async function togglePlay() {
  if (!song.value) return;
  if (playing.value) {
    origEl.pause(); instEl.pause(); aiEl.pause();
    playing.value = false;
    return;
  }
  if (!origEl.src) return;
  applyVolumes();
  try { await origEl.play(); } catch (_) {}
  for (const el of [instEl, aiEl]) {
    if (!el.src) continue;
    try { el.currentTime = origEl.currentTime; } catch (_) {}
    try { await el.play(); } catch (_) {}
  }
  playing.value = true;
}

function seekTo(t) {
  const dur = (song.value && song.value.duration) || origEl.duration || 0;
  const target = Math.max(0, Math.min(dur || t, Number(t) || 0));
  for (const el of [origEl, instEl, aiEl]) {
    if (!el.src) continue;
    try { el.currentTime = target; } catch (_) {}
  }
  curTime.value = target;
}

function onSeek(e) {
  seekTo(Number(e.target.value) || 0);
}

// ---- 选歌 / 歌词 ----
async function applySongState(st) {
  if (!st || st.ok === false) return;
  song.value = st;
  if (!st.ai || !st.ai.length) stage.value = st.hasInst ? 'done' : (st.hasSong ? 'decode' : '');
  pushLog('已载入：' + st.name + '（' + fmtTime(st.duration) + '）');
}

async function pickSong() {
  error.value = '';
  try {
    const r = await window.api.singImport();
    if (r && r.canceled) return;
    if (!r || !r.ok) { error.value = (r && r.error) || '导入失败'; return; }
    await applySongState(r);
  } catch (e) { error.value = String(e.message || e); }
}

async function pickLrc() {
  if (!song.value) { error.value = '先选一首歌'; return; }
  error.value = '';
  try {
    const r = await window.api.singImportLrc({ id: song.value.id });
    if (r && r.canceled) return;
    if (!r || !r.ok) { error.value = (r && r.error) || '导入歌词失败'; return; }
    await reloadSong();
    pushLog('已导入歌词：' + r.lrc.length + ' 行');
  } catch (e) { error.value = String(e.message || e); }
}

async function reloadSong() {
  if (!song.value) return;
  const id = song.value.id;
  const st = await window.api.singLoad({ id });
  if (st && st.ok) song.value = st;
}

function openCacheDir() {
  if (song.value) window.api.singOpenDir({ id: song.value.id });
}

// ---- 预处理 ----
async function prepare() {
  if (!song.value) { error.value = '先选一首歌'; return; }
  if (!model.value) { error.value = '没有可用的音色模型'; return; }
  if (preparing.value) return;
  error.value = '';
  exportMsg.value = '';
  preparing.value = true;
  elapsed.value = 0;
  stage.value = 'separating';
  stageMsg.value = '';
  const t0 = Date.now();
  elapsedTimer = setInterval(() => { elapsed.value = Math.round((Date.now() - t0) / 1000); }, 1000);
  pushLog('开始准备：' + song.value.name + ' · ' + modelBase.value);
  try {
    const r = await window.api.singPrepare({
      id: song.value.id,
      model: model.value,
      index: index.value,
      indexRate: Number(indexRate.value),
      protect: Number(protect.value),
      pitch: Number(pitch.value) || 0
    });
    if (!r || !r.ok) {
      error.value = (r && r.error) || '准备失败';
      pushLog('失败：' + error.value);
      return;
    }
    stage.value = 'done';
    await reloadSong();
    pushLog(r.reused ? '已复用缓存的 AI 人声' : 'AI 人声已生成：' + String(r.aiVocal || '').split(/[\\/]/).pop());
  } catch (e) {
    error.value = String(e.message || e);
    pushLog('失败：' + error.value);
  } finally {
    preparing.value = false;
    if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
  }
}

async function cancelPrepare() {
  try { await window.api.singCancel(); } catch (_) {}
}

// ---- 导出混音 ----
async function exportMix() {
  if (!song.value || exporting.value) return;
  if (!activeTrackCount.value) { error.value = '至少打开一条轨'; return; }
  error.value = '';
  exportMsg.value = '';
  exporting.value = true;
  try {
    const r = await window.api.singSaveMix({
      id: song.value.id,
      orig: tracks.value.orig.on ? tracks.value.orig.vol : 0,
      inst: tracks.value.inst.on && song.value.hasInst ? tracks.value.inst.vol : 0,
      ai: tracks.value.ai.on && aiForCurrent.value ? tracks.value.ai.vol : 0,
      aiVocal: aiForCurrent.value ? aiForCurrent.value.path : ''
    });
    if (!r || !r.ok) { error.value = (r && r.error) || '导出失败'; return; }
    exportMsg.value = r.path;
    pushLog('已导出：' + String(r.path).split(/[\\/]/).pop());
  } catch (e) { error.value = String(e.message || e); }
  finally { exporting.value = false; }
}

function openOutputDir() { window.api.openCoverOutput(); }

async function loadRvc() {
  try {
    const r = await window.api.rvcInfo();
    if (r) info.value = r;
    stampCache('models');
    if (!model.value && r && r.models && r.models.length) model.value = r.models[0].path;
    if (!index.value && r && r.indices && r.indices.length) index.value = r.indices[0].path;
  } catch (_) {}
}

watch(model, (m) => {
  if (!m) return;
  const base = String(m).replace(/^.*[\\/]/, '').replace(/\.pth$/i, '').toLowerCase();
  const hit = (info.value.indices || []).find((i) => String(i.name || i.path).toLowerCase().includes(base));
  if (hit) index.value = hit.path;
});

onMounted(async () => {
  offs.push(window.api.on('sing:progress', (p) => {
    if (!preparing.value) return;
    stage.value = p.stage || stage.value;
    stageMsg.value = p.message || '';
  }));
  await loadRvc();
  // 默认用翻唱页上次的音色（若有）
  try {
    const h = await window.api.coverHistory();
    const lastModel = h && h.last && h.last.model;
    if (lastModel && (info.value.models || []).some((m) => m.path === lastModel)) model.value = lastModel;
  } catch (_) {}
  // 恢复上次导入的歌曲
  try {
    const cfg = await window.api.configGet();
    if (cfg && cfg.singLast) {
      const st = await window.api.singLoad({ id: cfg.singLast });
      if (st && st.ok) await applySongState(st);
    }
  } catch (_) {}
});

onUnmounted(() => {
  offs.forEach((f) => f && f());
  offs = [];
  if (tick) { clearInterval(tick); tick = null; }
  if (elapsedTimer) { clearInterval(elapsedTimer); elapsedTimer = null; }
  for (const el of [origEl, instEl, aiEl]) { try { el.pause(); el.removeAttribute('src'); el.load(); } catch (_) {} }
  uiState.running = false;
});
</script>

<template>
  <div class="daw" :class="{ 'drag-over': dragOver }">
    <!-- 左：歌曲 -->
    <aside class="lib">
      <div class="lib-title">K 歌</div>

      <div class="lib-sec">
        <div class="lib-label">歌曲</div>
        <button class="btn primary wide" @click="pickSong">选择歌曲</button>
        <div class="lib-file mono" :title="song && song.srcPath">{{ song ? song.name : '未选择' }}</div>
        <div class="meta-chips" v-if="song">
          <span class="chip">{{ fmtSecText(song.duration) }}</span>
          <span class="chip" :class="{ ok: song.hasInst }">{{ song.hasInst ? '已分离' : '未分离' }}</span>
          <span class="chip">AI {{ (song.ai || []).length }}</span>
        </div>
        <div class="lib-btns" v-if="song">
          <button class="btn mini" @click="pickLrc">导入 .lrc</button>
          <button class="btn mini" @click="openCacheDir">目录</button>
        </div>
      </div>

      <div class="lib-sec">
        <div class="lib-label">歌词 <span class="muted">{{ lrc.length }} 行</span></div>
        <div class="muted small" v-if="!lrc.length">没有歌词也可以放；导入 .lrc 后会逐行高亮</div>
      </div>

      <div class="lib-sec">
        <div class="lib-label">RVC 环境</div>
        <div class="muted small">{{ info.ok ? ('已就绪 · ' + (info.models || []).length + ' 个模型') : '未安装' }}</div>
      </div>
    </aside>

    <!-- 中：播放 + 歌词 -->
    <main class="stage">
      <div class="stage-head">
        <div class="stage-title" :title="song ? song.name : ''">{{ song ? song.name : 'K 歌' }}</div>
        <div class="stage-sub mono ellipsis" :title="song && song.srcPath">{{ song ? (fmtTime(song.duration) + ' · ' + (song.hasInst ? '已分离' : '未分离') + ' · AI ' + (song.ai || []).length) : '选择一首歌开始' }}</div>
        <div class="stage-actions">
          <button class="btn primary" :disabled="!canPrepare" @click="prepare">
            {{ preparing ? (stage === 'separating' ? '分离中…' : stage === 'converting' ? '转换中…' : '处理中…') : (prepared ? '重新准备' : '准备音轨') }}
          </button>
          <button class="btn mini" :disabled="!preparing" @click="cancelPrepare">停止</button>
          <button class="btn mini" :disabled="!song || exporting" @click="exportMix">
            {{ exporting ? '导出中…' : '导出混音' }}
          </button>
        </div>
      </div>

      <div class="steps" v-if="preparing || song">
        <div class="step" v-for="(s, i) in STEP_LIST" :key="s.key" :class="{ done: i < currentStep, active: i === currentStep }">
          <span class="dot">{{ i < currentStep ? '✓' : (i + 1) }}</span>
          <span class="txt">{{ s.label }}</span>
        </div>
        <div class="steps-meta mono">
          {{ preparing ? ('已用 ' + fmtTime(elapsed)) : (stageMsg || (prepared ? '就绪' : '')) }}
        </div>
      </div>

      <section class="panel transport">
        <div class="transport-row">
          <button class="btn primary play-btn" :disabled="!song" @click="togglePlay">{{ playing ? '暂停' : '播放' }}</button>
          <span class="mono time">{{ fmtTime(curTime) }}</span>
          <input class="seek" type="range" min="0" :max="song ? song.duration || 1 : 1" step="0.05"
                 :value="curTime" @input="onSeek" :disabled="!song" />
          <span class="mono time">{{ fmtTime(song ? song.duration : 0) }}</span>
        </div>
      </section>

      <section class="panel tracks">
        <div class="panel-head"><span>音轨</span><span class="muted small">{{ activeTrackCount }} 条在播</span></div>
        <div class="track-row">
          <label class="chk"><input type="checkbox" v-model="tracks.orig.on" /> 原唱</label>
          <Slider v-model="tracks.orig.vol" :min="0" :max="1" :step="0.05" />
          <span class="mono vol">{{ Math.round(tracks.orig.vol * 100) }}%</span>
        </div>
        <div class="track-row">
          <label class="chk"><input type="checkbox" v-model="tracks.inst.on" :disabled="!song || !song.hasInst" /> 伴奏</label>
          <Slider v-model="tracks.inst.vol" :min="0" :max="1" :step="0.05" :disabled="!song || !song.hasInst" />
          <span class="mono vol">{{ Math.round(tracks.inst.vol * 100) }}%</span>
        </div>
        <div class="track-row">
          <label class="chk"><input type="checkbox" v-model="tracks.ai.on" :disabled="!aiForCurrent" /> AI 人声</label>
          <Slider v-model="tracks.ai.vol" :min="0" :max="1" :step="0.05" :disabled="!aiForCurrent" />
          <span class="mono vol">{{ Math.round(tracks.ai.vol * 100) }}%</span>
        </div>
        <div class="muted small" v-if="!prepared">点「准备音轨」后生成 AI 人声；也可以只用原唱 / 伴奏当伴奏带听</div>
      </section>

      <section class="panel lyrics" v-if="lrc.length">
        <div class="lyrics-head">歌词 <span class="muted small">点一行跳到那里</span></div>
        <div class="lyrics-body">
          <button v-for="(l, i) in lrc" :key="i" class="lyric-line" :class="{ active: i === activeLine }" @click="seekTo(l.t)">
            <span class="mono t">{{ fmtTime(l.t) }}</span>
            <span class="txt">{{ l.text || '…' }}</span>
          </button>
        </div>
      </section>
      <section class="panel" v-else>
        <div class="muted small">还没有歌词。可以在左边点「导入 .lrc」，或把同名 .lrc 放在歌曲旁边再导入一次。</div>
      </section>

      <div class="alert" v-if="exportMsg">已导出：<span class="mono">{{ exportMsg }}</span>
        <button class="btn mini" style="margin-left:8px" @click="openOutputDir">打开目录</button>
      </div>
      <div class="alert" v-if="error">{{ error }}</div>
      <div class="retry-row" v-if="error && song"><button class="btn mini" @click="prepare">重试</button></div>

      <section class="panel log-card">
        <div class="log-head"><span>日志</span></div>
        <div class="log-body">
          <div v-for="(l, i) in logLines.slice(-6)" :key="i">{{ l }}</div>
          <div v-if="!logLines.length" class="muted small">暂无日志</div>
        </div>
      </section>
    </main>

    <!-- 右：参数 -->
    <aside class="insp">
      <div class="insp-title">AI 人声参数</div>
      <div class="insp-sec">
        <label class="insp-label">音色模型</label>
        <select v-model="model" class="sel">
          <option v-for="m in (info.models || [])" :key="m.path" :value="m.path">{{ m.name }} · {{ m.sizeMB }}MB</option>
        </select>
        <div class="muted small" style="margin-top:2px">{{ cacheLabel('models', '本地模型列表') }}</div>
        <div class="muted small" v-if="info.hint" style="color:var(--warn)">{{ info.hint }}</div>
        <label class="insp-label" style="margin-top:6px">检索索引</label>
        <select v-model="index" class="sel">
          <option value="">不使用索引</option>
          <option v-for="i in (info.indices || [])" :key="i.path" :value="i.path">{{ i.name }}</option>
        </select>
      </div>

      <div class="insp-sec">
        <div class="row"><span>检索率</span><input class="num" type="number" step="0.05" min="0" max="1" v-model.number="indexRate" /></div>
        <Slider v-model="indexRate" :min="0" :max="1" :step="0.05" />
        <div class="row"><span>保护（气声/齿音）</span><input class="num" type="number" step="0.05" min="0" max="0.7" v-model.number="protect" /></div>
        <Slider v-model="protect" :min="0" :max="0.7" :step="0.05" />
        <div class="row"><span>变调（半音）</span><input class="num" type="number" step="1" min="-12" max="12" v-model.number="pitch" /></div>
        <Slider v-model="pitch" :min="-12" :max="12" :step="1" />
      </div>

      <div class="insp-sec">
        <div class="muted small">当前模型：<span class="mono">{{ modelBase || '—' }}</span></div>
        <div class="muted small" v-if="aiForCurrent">已有 AI 人声：{{ aiForCurrent.file }}</div>
        <div class="muted small" v-else>还没有这个模型/变调的 AI 人声</div>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.daw { display: grid; grid-template-columns: 176px minmax(0, 1fr) 224px; gap: 0; height: 100%; background: var(--bg); }
.daw > * { min-height: 0; }

/* 左栏 */
.lib { display: flex; flex-direction: column; gap: 12px; padding: 2px 12px 2px 0; border-right: 1px solid var(--line-soft); overflow-y: auto; }
.lib-title, .insp-title { font-size: 11.5px; letter-spacing: 1.5px; color: var(--muted); font-weight: 600; padding: 0 0 2px; }
.lib-sec { display: flex; flex-direction: column; gap: 6px; }
.lib-label { font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; }
.lib-file { font-size: 11.5px; color: var(--text-2); word-break: break-all; line-height: 1.5; }
.lib-btns { display: flex; gap: 4px; }
.meta-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.chip { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line-soft); color: var(--muted); white-space: nowrap; }
.chip.ok { color: var(--ok); border-color: var(--ok); }

/* 中栏 */
.stage { display: flex; flex-direction: column; gap: 8px; padding: 2px 12px; overflow: hidden; min-width: 0; }
.stage-head { display: flex; align-items: baseline; gap: 10px; }
.stage-title { font-size: 19px; font-weight: 700; color: var(--text); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 46%; }
.stage-sub { flex: 1; min-width: 0; font-size: 12px; color: var(--muted); }
.stage-actions { display: flex; gap: 6px; flex: 0 0 auto; }

.steps { display: flex; align-items: center; gap: 6px; }
.step { display: flex; align-items: center; gap: 5px; padding: 2px 10px 2px 3px; border-radius: 999px; border: 1px solid var(--line-soft); color: var(--muted); font-size: 11.5px; height: 24px; }
.step .dot { width: 16px; height: 16px; border-radius: 50%; display: grid; place-items: center; font-size: 10px; background: var(--panel-3); color: var(--muted); }
.step.active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.step.active .dot { background: var(--accent); color: var(--on-accent, #fff); }
.step.done { border-color: var(--accent-line); color: var(--text-2); }
.step.done .dot { background: var(--accent-soft); color: var(--accent); }
.steps-meta { margin-left: auto; font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.panel { background: var(--panel); border: 1px solid var(--line-soft); border-radius: 8px; padding: 8px 10px; }
.panel-head, .lyrics-head, .log-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: var(--muted); margin-bottom: 4px; }

.transport-row { display: flex; align-items: center; gap: 10px; }
.play-btn { min-width: 72px; }
.time { font-size: 12px; color: var(--text-2); min-width: 40px; }
.seek { flex: 1; min-width: 0; }

.tracks { display: flex; flex-direction: column; gap: 4px; }
.track-row { display: grid; grid-template-columns: 92px minmax(0, 1fr) 42px; align-items: center; gap: 8px; }
.track-row .chk { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--text-2); }
.track-row .vol { text-align: right; font-size: 11.5px; color: var(--muted); }

.lyrics { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 110px; overflow: hidden; }
.lyrics-body { overflow-y: auto; flex: 1 1 auto; display: flex; flex-direction: column; gap: 1px; }
.lyric-line { display: flex; gap: 10px; align-items: baseline; text-align: left; padding: 4px 8px; border-radius: 5px; border: 0; background: transparent; color: var(--text-2); cursor: pointer; font-size: 12.5px; height: auto; }
.lyric-line:hover { background: var(--panel-2); }
.lyric-line .t { font-size: 10.5px; color: var(--muted-2); flex: 0 0 auto; }
.lyric-line .txt { flex: 1; min-width: 0; }
.lyric-line.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }

.log-card { flex: 0 0 auto; padding: 6px 10px; }
.log-card .log-head { margin-bottom: 2px; }
.log-body { max-height: 56px; overflow-y: auto; font-family: var(--mono, monospace); font-size: 11px; line-height: 1.6; color: var(--muted); }
.alert { padding: 6px 10px; border-radius: 6px; background: var(--accent-soft); color: var(--text-2); font-size: 12px; word-break: break-all; }
.retry-row { display: flex; }

/* 右栏 */
.insp { display: flex; flex-direction: column; border-left: 1px solid var(--line-soft); padding-left: 12px; overflow-y: auto; }
.insp-title { padding: 0 0 2px; }
.insp-sec { display: flex; flex-direction: column; gap: 5px; padding: 8px 0; border-top: 1px solid var(--line-soft); }
.insp-sec:first-of-type { border-top: 0; padding-top: 4px; }
.insp-label { font-size: 11.5px; color: var(--muted); }
.sel { width: 100%; font-size: 12px; padding: 0 22px 0 8px; border-radius: 5px; border: 1px solid var(--line); background-color: var(--panel); color: var(--text); height: 28px; }
.row { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 12px; color: var(--text-2); margin-top: 2px; }
.num { width: 58px; text-align: right; font-family: var(--mono, monospace); font-size: 12px; padding: 0 6px; height: 26px; border-radius: 5px; border: 1px solid var(--line); background: var(--panel); color: var(--text); }

/* 按钮（与舞台页一致） */
.btn { border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 6px; padding: 0 11px; font-size: 12.5px; cursor: pointer; height: 30px; }
.btn:hover:not(:disabled) { border-color: var(--muted-2); background: var(--panel-2); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent, #fff); font-weight: 600; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.primary:disabled { opacity: .5; cursor: default; }
.btn.mini { padding: 0 8px; font-size: 11.5px; height: 26px; }
.btn.wide { width: 100%; }
.btn:disabled { opacity: .45; cursor: default; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.small { font-size: 11px; }
</style>
