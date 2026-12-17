<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { cacheStamp, stampCache } from '../cacheInfo.js';

const projects = ref([]);
const favOnly = ref(false);
const searchQ = ref('');
const syncAt = ref('');
const filteredProjects = computed(() => {
  const q = String(searchQ.value || '').trim().toLowerCase();
  return projects.value.filter((p) => {
    if (favOnly.value && !p.favorite) return false;
    if (!q) return true;
    return [p.name, p.title, p.voice, p.key].some((x) => String(x || '').toLowerCase().includes(q));
  });
});
function fmtStamp(iso) {
  try { const d = new Date(iso); if (isNaN(d.getTime())) return ''; const p2 = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes()); } catch (_) { return ''; }
}

const current = ref(null);
const tasks = ref([]);
const songs = ref([]);
const newName = ref('');
const newSongId = ref('');
const msg = ref('');
const creating = ref(false);
const busy = ref(false);
const selectedVersion = ref('');
const playing = ref('');
const playUrl = ref('');
const exportMsg = ref('');
let offs = [];

const assetList = computed(() => (current.value && current.value.assets) || {});
const statusMap = {
  PENDING: '等待中', QUEUED: '排队中', RUNNING: '运行中', SUCCESS: '完成', FAILED: '失败'
};
function statusText(s) { return statusMap[s] || s; }
function isAudio(type) { return ['SOURCE_VOCAL', 'AI_VOCAL', 'INSTRUMENTAL', 'RESULT_AUDIO'].includes(type); }
function fmtSize(n) {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

async function refreshProjects() {
  try {
    const r = await window.api.projectsList();
    if (r && r.ok) { projects.value = r.projects || []; syncAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false }); stampCache('projects'); }
  } catch (_) {}
}
async function refreshTasks() {
  try {
    const r = await window.api.projectsTasks({});
    if (r && r.ok) tasks.value = (r.tasks || []).slice().reverse();
  } catch (_) {}
}
async function loadSongs() {
  try {
    const r = await window.api.singCacheInfo();
    if (r && r.ok) songs.value = (r.items || []).filter((s) => s && s.hasSong);
  } catch (_) {}
}
async function selectProject(id) {
  msg.value = '';
  exportMsg.value = '';
  playing.value = '';
  playUrl.value = '';
  try {
    const r = await window.api.projectsGet({ id });
    if (r && r.ok) {
      current.value = r.project;
      selectedVersion.value = r.project.current || '';
    } else { msg.value = (r && r.error) || '加载项目失败'; }
  } catch (e) { msg.value = String(e.message || e); }
}

async function createFromSong() {
  if (creating.value) return;
  creating.value = true;
  msg.value = '';
  try {
    const s = songs.value.find((x) => x.id === newSongId.value);
    const name = (newName.value || (s && s.name) || '').trim() || '未命名项目';
    if (!newSongId.value) { msg.value = '先在上面选一首 K 歌 缓存里的歌'; return; }
    const voice = (s && Array.isArray(s.ai) && s.ai.length && (s.ai[0].modelBase || s.ai[0].model || s.ai[0].key)) || '';
    const r = await window.api.projectsCreate({ name, title: name, voice: String(voice), key: '原调', duration: Number(s && s.duration) || 0, songId: newSongId.value });
    if (r && r.ok) { newName.value = ''; newSongId.value = ''; await refreshProjects(); await selectProject(r.project.id); }
    else msg.value = (r && r.error) || '创建失败';
  } catch (e) { msg.value = String(e.message || e); }
  finally { creating.value = false; }
}
async function createFromFile() {
  if (creating.value) return;
  creating.value = true;
  msg.value = '';
  try {
    const p = await window.api.pickAudio();
    if (!p || !p.path) return;
    const name = (newName.value || (p.path.split(/[\\/]/).pop() || '未命名项目')).replace(/\.[^.]+$/, '');
    const r = await window.api.projectsCreate({ name, sourcePath: p.path, files: { SOURCE_VOCAL: p.path } });
    if (r && r.ok) { newName.value = ''; await refreshProjects(); await selectProject(r.project.id); }
    else msg.value = (r && r.error) || '创建失败';
  } catch (e) { msg.value = String(e.message || e); }
  finally { creating.value = false; }
}

async function enqueue(type) {
  if (!current.value) return;
  busy.value = true;
  msg.value = '';
  try {
    const r = await window.api.projectsEnqueue({ projectId: current.value.id, type });
    if (!r || !r.ok) msg.value = (r && r.error) || '入队失败';
    await refreshTasks();
  } catch (e) { msg.value = String(e.message || e); }
  finally { busy.value = false; }
}
async function importNewAiVocal() {
  if (!current.value) return;
  const p = await window.api.pickAudio();
  if (!p || !p.path) return;
  const r = await window.api.projectsNewVersion({ id: current.value.id, label: '更新 AI 人声', files: { AI_VOCAL: p.path } });
  if (r && r.ok) { current.value = r.project; selectedVersion.value = r.project.current; await refreshProjects(); msg.value = '已生成新版本 ' + r.project.current; }
  else msg.value = (r && r.error) || '生成新版本失败';
}
async function switchVersion() {
  if (!current.value || !selectedVersion.value) return;
  const r = await window.api.projectsSwitchVersion({ id: current.value.id, version: selectedVersion.value });
  if (r && r.ok) {
    current.value = r.project;
    playing.value = ''; playUrl.value = '';
    await refreshProjects();
    msg.value = '已切换到 ' + r.project.current;
  } else msg.value = (r && r.error) || '切换失败';
}
async function openDir() { if (current.value) await window.api.projectsOpenDir({ id: current.value.id }); }
async function deleteProject() {
  if (!current.value) return;
  if (!window.confirm('删除项目「' + current.value.name + '」及其所有版本与资产？')) return;
  const r = await window.api.projectsDelete({ id: current.value.id });
  if (r && r.ok) { current.value = null; await refreshProjects(); await refreshTasks(); }
  else msg.value = (r && r.error) || '删除失败';
}
async function toggleFavorite(p) {
  if (!p) return;
  const r = await window.api.projectsFavorite({ id: p.id, favorite: !p.favorite });
  if (r && r.ok && r.project) {
    const idx = projects.value.findIndex((x) => x.id === p.id);
    if (idx >= 0) projects.value.splice(idx, 1, r.project);
    if (current.value && current.value.id === p.id) current.value = r.project;
  }
}
function playAsset(type, file) {
  if (!current.value) return;
  playing.value = type + ' · ' + file;
  playUrl.value = 'wvmedia://project/' + encodeURIComponent(current.value.id) + '/' + encodeURIComponent(file) + '?t=' + Date.now();
}
async function exportAsset(type) {
  if (!current.value) return;
  exportMsg.value = '';
  const r = await window.api.projectsExportAsset({ id: current.value.id, type });
  if (r && r.ok) exportMsg.value = '已导出：' + r.path;
  else exportMsg.value = (r && r.error) || '导出失败';
  await refreshTasks();
}
async function retry(id) {
  const r = await window.api.projectsRetry({ id });
  if (r && !r.ok) msg.value = r.error || '重试失败';
  await refreshTasks();
}

function upsertTask(t) {
  if (!t || !t.id) return;
  const idx = tasks.value.findIndex((x) => x.id === t.id);
  const copy = Object.assign({}, t);
  if (idx >= 0) tasks.value.splice(idx, 1, copy);
  else tasks.value.unshift(copy);
}
let refreshTimer = null;
function onTaskDone() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await refreshProjects();
    if (current.value) {
      try {
        const r = await window.api.projectsGet({ id: current.value.id });
        if (r && r.ok) { current.value = r.project; selectedVersion.value = r.project.current; }
      } catch (_) {}
    }
  }, 400);
}

onMounted(async () => {
  await Promise.all([refreshProjects(), refreshTasks(), loadSongs()]);
  offs.push(window.api.on('projects:task', (t) => { upsertTask(t); if (t && (t.status === 'SUCCESS' || t.status === 'FAILED')) onTaskDone(); }));
  offs.push(window.api.on('projects:updated', () => { onTaskDone(); }));
  if (projects.value.length) await selectProject(projects.value[0].id);
});
onUnmounted(() => {
  offs.forEach((f) => { try { f(); } catch (_) {} });
  offs = [];
  if (refreshTimer) clearTimeout(refreshTimer);
});
</script>

<template>
  <div class="pj">
    <aside class="pj-left">
      <div class="pj-title">作品库</div>
      <div class="pj-sec">
        <div class="pj-label">新建项目</div>
        <input class="inp" v-model="newName" placeholder="项目名（可留空）" />
        <select class="sel" v-model="newSongId">
          <option value="">从 K歌 缓存选择歌曲…</option>
          <option v-for="s in songs" :key="s.id" :value="s.id">{{ s.name || s.id }}</option>
        </select>
        <button class="btn primary wide" :disabled="creating" @click="createFromSong">{{ creating ? '创建中…' : '用所选歌曲建项目' }}</button>
        <button class="btn wide" :disabled="creating" @click="createFromFile">从音频文件新建…</button>
        <div class="muted small" v-if="msg">{{ msg }}</div>
      </div>
      <div class="pj-sec grow">
        <div class="pj-label">项目 <span class="muted">{{ filteredProjects.length }}/{{ projects.length }}</span></div>
        <input class="inp" v-model="searchQ" placeholder="搜索项目 / 音色 / 调" />
        <div class="pj-fav-tabs">
          <button class="btn mini" :class="{ on: !favOnly }" @click="favOnly = false">全部</button>
          <button class="btn mini" :class="{ on: favOnly }" @click="favOnly = true">已收藏</button>
        </div>
        <div class="muted small">离线数据{{ syncAt ? ' · 上次同步 ' + syncAt : '' }}</div>
        <div class="pj-list">
          <button v-for="p in filteredProjects" :key="p.id" class="pj-item" :class="{ on: current && current.id === p.id }" @click="selectProject(p.id)">
            <span class="ellipsis">{{ p.favorite ? '★ ' : '' }}{{ p.name }}</span>
            <span class="muted small">{{ p.current || '—' }} · {{ p.versionCount }} 版 · {{ p.voice || '未标音色' }}</span>
          </button>
          <div v-if="!filteredProjects.length" class="muted small">{{ projects.length ? '没有匹配的项目（换关键词或切回「全部」）' : '还没有项目：用上面的按钮从歌曲或音频新建' }}</div>
        </div>
      </div>
    </aside>

    <main class="pj-main">
      <div class="pj-head" v-if="current">
        <div class="pj-cover" v-if="current.cover">
          <img :src="'wvmedia://project/' + current.id + '/' + current.cover + '?t=' + encodeURIComponent(current.updatedAt || '')" alt="封面" />
        </div>
        <div class="pj-head-text">
          <div class="pj-name-big ellipsis">{{ current.name }}</div>
          <div class="muted small ellipsis" :title="current.name">歌名 {{ current.title || current.name }} · 音色 {{ current.voice || '—' }} · 调 {{ current.key || '—' }} · {{ Math.round(current.duration || 0) }} 秒 · 版本 {{ current.current }} · {{ fmtStamp(current.updatedAt) }}</div>
        </div>
        <div class="pj-spacer"></div>
        <template v-if="current">
          <button class="btn mini" @click="toggleFavorite(current)">{{ current.favorite ? '★ 已收藏' : '☆ 收藏' }}</button>
          <select class="sel" v-model="selectedVersion">
            <option v-for="v in current.versions" :key="v.id" :value="v.id">{{ v.id }} · {{ v.label }}</option>
          </select>
          <button class="btn" :disabled="!selectedVersion || selectedVersion === current.current" @click="switchVersion">切换 / 回退版本</button>
        </template>
      </div>
      <div class="pj-head" v-else>
        <div class="pj-name-big ellipsis">作品库</div>
      </div>
      <div class="muted small" v-if="current">当前版本 {{ current.current }} · 共 {{ current.versionCount }} 个版本（旧版本保留可回退）</div>

      <template v-if="current">
        <section class="panel">
          <div class="panel-head"><span>项目操作</span></div>
          <div class="pj-actions">
            <button class="btn primary" :disabled="busy" @click="enqueue('QUALITY')">素材体检</button>
            <button class="btn" :disabled="busy" @click="enqueue('MIX')">混音生成成品（新版本）</button>
            <button class="btn" :disabled="busy" @click="importNewAiVocal">导入新 AI 人声（新版本）…</button>
            <button class="btn" :disabled="busy" @click="openDir">打开目录</button>
            <button class="btn danger" :disabled="busy" @click="deleteProject">删除项目</button>
          </div>
        </section>

        <section class="panel" v-if="current.quality">
          <div class="panel-head"><span>素材体检</span><span class="muted small">{{ current.quality.files }} 个文件 · {{ Math.round(current.quality.duration || 0) }} 秒</span></div>
          <div class="q-score">综合 {{ Math.round((current.quality.dataset_quality_score || 0) * 100) }} 分</div>
          <div class="muted small" v-if="current.quality.issues && current.quality.issues.length">问题：{{ current.quality.issues.join('；') }}</div>
          <div class="muted small" v-if="current.quality.suggestions && current.quality.suggestions.length">建议：{{ current.quality.suggestions.join('；') }}</div>
        </section>

        <section class="panel pj-grow">
          <div class="panel-head"><span>当前版本资产</span><span class="muted small">音频可试听 / 导出</span></div>
          <div class="asset-list">
            <div v-for="(a, type) in assetList" :key="type" class="asset-row">
              <span class="asset-type">{{ type }}</span>
              <span class="ellipsis asset-name">{{ a.file }}</span>
              <span class="muted small">{{ fmtSize(a.size) }}</span>
              <button class="btn mini" v-if="isAudio(type)" @click="playAsset(type, a.file)">试听</button>
              <button class="btn mini" @click="exportAsset(type)">导出</button>
            </div>
            <div v-if="!assetList.length" class="muted small">这个版本还没有资产</div>
          </div>
          <div class="asset-player" v-if="playing">
            <audio v-if="playUrl" :src="playUrl" controls autoplay class="player"></audio>
            <span class="muted small">{{ playing }}</span>
          </div>
          <div class="muted small" v-if="exportMsg" style="word-break: break-all">{{ exportMsg }}</div>
        </section>
      </template>
      <div v-else class="pj-empty muted">左侧选择或新建一个项目</div>
    </main>

    <aside class="pj-right">
      <div class="panel-head"><span>任务队列</span><span class="muted small">串行 · 并发 1</span></div>
      <div class="task-list">
        <div v-for="t in tasks" :key="t.id" class="task">
          <div class="task-top">
            <span class="ellipsis task-label">{{ t.label }}</span>
            <span class="task-status" :class="'ts-' + String(t.status || '').toLowerCase()">{{ statusText(t.status) }}</span>
          </div>
          <div class="muted small ellipsis">{{ t.projectName || t.projectId }} · 第 {{ (t.attempts || 0) + 1 }} 次</div>
          <div class="task-bar"><i :style="{ width: Math.max(0, Math.min(100, t.progress || 0)) + '%' }"></i></div>
          <div class="muted small" v-if="t.status === 'RUNNING'">{{ t.progress || 0 }}%<span v-if="t.etaSec"> · 预计剩余 {{ t.etaSec }} 秒</span></div>
          <div class="small task-err" v-if="t.status === 'FAILED'">
            <b>{{ t.errorCode }}</b> {{ t.errorText }}
            <div class="muted" v-if="t.errorDetail">{{ String(t.errorDetail).slice(0, 140) }}</div>
            <button class="btn mini" @click="retry(t.id)">重试</button>
          </div>
        </div>
        <div v-if="!tasks.length" class="muted small">暂无任务</div>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.pj { display: grid; grid-template-columns: 208px minmax(0, 1fr) 236px; gap: 0; height: 100%; }
.pj > * { min-height: 0; }
.pj-left { display: flex; flex-direction: column; gap: 10px; padding: 2px 12px 2px 0; border-right: 1px solid var(--line-soft); overflow-y: auto; }
.pj-title { font-size: 11.5px; letter-spacing: 1.5px; color: var(--muted); font-weight: 600; }
.pj-label { font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; }
.pj-sec { display: flex; flex-direction: column; gap: 6px; }
.pj-sec.grow { flex: 1; min-height: 60px; }
.pj-list { display: flex; flex-direction: column; gap: 3px; overflow-y: auto; }
.pj-item { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; text-align: left; height: auto; padding: 6px 8px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text); font-size: 12.5px; cursor: pointer; }
.pj-item:hover { background: var(--panel-2); border-color: var(--line-soft); }
.pj-item.on { border-color: var(--accent); background: var(--accent-soft); }
.pj-main { display: flex; flex-direction: column; gap: 8px; padding: 2px 12px; overflow: hidden; min-width: 0; }
.pj-head { display: flex; align-items: center; gap: 8px; }
.pj-cover { width: 44px; height: 44px; flex: 0 0 auto; border-radius: 8px; overflow: hidden; border: 1px solid var(--line-soft); background: var(--panel-2); }
.pj-cover img { width: 100%; height: 100%; display: block; object-fit: cover; }
.pj-head-text { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.pj-fav-tabs { display: flex; gap: 4px; }
.btn.mini.on { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.pj-name-big { font-size: 19px; font-weight: 700; color: var(--text); min-width: 0; }
.pj-spacer { flex: 1; }
.panel { background: var(--panel); border: 1px solid var(--line-soft); border-radius: 8px; padding: 8px 10px; }
.panel-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; color: var(--muted); margin-bottom: 4px; }
.pj-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.pj-grow { flex: 1; display: flex; flex-direction: column; overflow: hidden; min-height: 100px; }
.asset-list { display: flex; flex-direction: column; gap: 3px; overflow-y: auto; }
.asset-row { display: grid; grid-template-columns: 132px minmax(0, 1fr) 56px auto auto; gap: 8px; align-items: center; font-size: 12px; padding: 3px 4px; border-radius: 4px; }
.asset-row:hover { background: var(--panel-2); }
.asset-type { font-family: var(--mono, monospace); font-size: 10.5px; color: var(--accent); white-space: nowrap; }
.asset-name { color: var(--text-2); }
.asset-player { display: flex; flex-direction: column; gap: 3px; margin-top: 4px; }
.player { width: 100%; height: 32px; }
.q-score { font-size: 16px; font-weight: 700; color: var(--ok); margin-bottom: 2px; }
.pj-empty { flex: 1; display: flex; align-items: center; justify-content: center; }
.pj-right { display: flex; flex-direction: column; gap: 6px; padding: 2px 0 2px 12px; border-left: 1px solid var(--line-soft); overflow: hidden; }
.task-list { display: flex; flex-direction: column; gap: 6px; overflow-y: auto; }
.task { border: 1px solid var(--line-soft); border-radius: 6px; padding: 5px 7px; background: var(--panel); display: flex; flex-direction: column; gap: 3px; }
.task-top { display: flex; align-items: center; gap: 6px; }
.task-label { flex: 1; font-size: 12px; color: var(--text); }
.task-status { font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line-soft); color: var(--muted); white-space: nowrap; }
.task-status.ts-running { color: var(--accent); border-color: var(--accent); }
.task-status.ts-queued, .task-status.ts-pending { color: var(--text-2); }
.task-status.ts-success { color: var(--ok); border-color: var(--ok); }
.task-status.ts-failed { color: var(--err); border-color: var(--err); }
.task-bar { height: 4px; background: var(--panel-3); border-radius: 2px; overflow: hidden; }
.task-bar i { display: block; height: 100%; background: var(--accent); border-radius: 2px; }
.task-err { color: var(--err); line-height: 1.5; }
.btn { border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 6px; padding: 0 11px; font-size: 12.5px; cursor: pointer; height: 30px; }
.btn:hover:not(:disabled) { border-color: var(--muted-2); background: var(--panel-2); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent, #fff); font-weight: 600; }
.btn.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn.mini { padding: 0 8px; font-size: 11.5px; height: 26px; }
.btn.wide { width: 100%; }
.btn.danger { color: var(--err); }
.btn:disabled { opacity: .45; cursor: default; }
.inp { width: 100%; height: 28px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 12.5px; }
.sel { height: 28px; font-size: 12.5px; padding: 0 22px 0 8px; border-radius: 5px; border: 1px solid var(--line); background-color: var(--panel); color: var(--text); max-width: 180px; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.small { font-size: 11px; }
.muted { color: var(--muted); }
</style>
