<script setup>
import { computed, onMounted, ref } from 'vue';

defineProps({ voicesCount: { type: Number, default: 0 } });

const rvc = ref({ ok: false, root: '', models: [], indices: [] });
const outputs = ref([]);
const outDir = ref('');
const version = ref('');
const theme = ref('light');
const busy = ref('');
const error = ref('');
const patchUrl = ref('');
const patchSaved = ref(false);
const playing = ref('');
const audioEl = ref(null);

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
  await Promise.all([refreshRvc(), refreshOutputs()]);
}

async function pruneAll() {
  if (!confirm('删除所有历史检查点（_eNN_sMM 结尾的 .pth）？只保留最终模型。')) return;
  const r = await window.api.rvcPrune();
  if (r && r.ok) { await refreshRvc(); error.value = (r.removed ? ('已删除 ' + r.removed + ' 个检查点') : '没有需要清理的检查点'); setTimeout(() => { error.value = ''; }, 3000); }
  else error.value = (r && r.error) || '清理失败';
}

async function importModel() {
  const r = await window.api.rvcImport({});
  if (r && r.ok) await refreshRvc();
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

function openOutputDir() { window.api.openCoverOutput(); }
function openRvcDir() { if (rvc.value.root) window.api.openDir({ path: rvc.value.root }); }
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
  } catch (_) {}
  await refresh();
});
</script>

<template>
  <div class="settings-daw">
    <main class="settings-main">
      <section class="card">
        <div class="head">
          <span>RVC 模型</span>
          <div class="head-actions">
            <span class="muted">{{ (rvc.models || []).length }} 个模型 · {{ totalModelMB.toFixed(1) }} MB</span>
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
            <button class="btn mini" @click="openOutputDir">打开 Switch Output</button>
            <button class="btn mini" :disabled="busy === 'out'" @click="refreshOutputs">刷新</button>
          </div>
        </div>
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
</style>
