<script setup>
import { computed, onMounted, ref } from 'vue';

const props = defineProps({
  phase: { type: String, default: 'checking' },
  error: { type: String, default: '' }
});

const busy = ref(false);
const progress = ref(0);
const detail = ref('');
const logs = ref([]);
const showLog = ref(false);

const title = computed(() => ({
  checking: '正在检查运行环境',
  'need-payload': '需要安装运行环境',
  installing: '正在解压运行环境',
  'need-models': '首次启动：需要下载模型',
  downloading: '正在下载模型',
  extracting: '正在解压模型',
  error: '出错了'
}[props.phase] || '准备中…'));

const hint = computed(() => ({
  'need-payload': '把 payload.7z，或分卷 payload.7z.001 ~ .004（共约 3.3 GB）放到桌面/下载文件夹，程序会自动找到并拼合；也可以手动选择 .001。',
  'need-models': '预训练模型约 5.32 GB，从 ModelScope 国内源下载，只需一次，之后离线可用。',
  error: props.error || '请查看下方日志。'
}[props.phase] || ''));

const mainLabel = computed(() => ({
  'need-payload': '选择运行时包',
  'need-models': '下载模型（5.32 GB）',
  error: '重试'
}[props.phase] || '请稍候'));

onMounted(() => {
  window.api.on('download-progress', (p) => {
    progress.value = p.percent;
    detail.value = `${p.percent.toFixed(1)}% · ${(p.doneBytes / 1024 ** 3).toFixed(2)} / ${(p.totalBytes / 1024 ** 3).toFixed(2)} GB`;
  });
  window.api.on('install-progress', (p) => {
    progress.value = p.percent;
    detail.value = '解压 ' + p.percent + '%';
  });
  window.api.on('phase', (p) => {
    if (p.item) detail.value = p.item;
  });
  window.api.on('log', (l) => {
    logs.value.push(l);
    if (logs.value.length > 400) logs.value.splice(0, 100);
  });
});

async function run() {
  if (busy.value) return;
  busy.value = true;
  try {
    if (props.phase === 'need-payload') await window.api.pickPayload();
    else if (props.phase === 'need-models') await window.api.downloadModels();
    else await window.api.boot();
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="setup">
    <div class="card">
      <div class="brand">
        <div class="logo">
          <svg width="30" height="30" viewBox="0 0 34 34" fill="none">
            <rect x="6" y="12" width="3.2" height="10" rx="1.6" fill="var(--accent)"/>
            <rect x="12.2" y="8" width="3.2" height="18" rx="1.6" fill="var(--accent)"/>
            <rect x="18.4" y="5" width="3.2" height="24" rx="1.6" fill="var(--accent)"/>
            <rect x="24.6" y="9.5" width="3.2" height="15" rx="1.6" fill="var(--accent)"/>
          </svg>
        </div>
        <div>
          <div class="name">织声</div>
          <div class="sub">WeaveVoice · 本地语音合成</div>
        </div>
      </div>

      <h1>{{ title }}</h1>
      <p class="hint">{{ hint }}</p>

      <div class="bar" :class="{ indet: busy || phase === 'installing' }">
        <i :style="{ width: (busy || phase === 'installing') ? '' : progress + '%' }"></i>
      </div>
      <div class="detail mono">{{ detail }}</div>

      <div class="actions">
        <button class="primary" :disabled="busy || phase === 'installing'" @click="run">{{ mainLabel }}</button>
        <button class="ghost" @click="showLog = !showLog">{{ showLog ? '收起日志' : '查看日志' }}</button>
      </div>

      <div class="credit">作者 Koason · QQ 983064062　|　Copyright © 2026 Koason</div>

      <pre v-if="showLog" class="log mono">{{ logs.join('\n') }}</pre>
    </div>
  </div>
</template>

<style scoped>
.setup {
  height: 100%;
  display: grid;
  place-items: center;
  background: var(--bg);
}
.card {
  width: 560px;
  max-width: 92vw;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 20px 22px 18px;
}
.brand { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.logo {
  width: 40px; height: 40px;
  border-radius: var(--radius);
  background: var(--panel-2);
  border: 1px solid var(--line);
  display: grid; place-items: center;
}
.name { font-size: 14px; font-weight: 600; }
.sub { color: var(--muted); font-size: 12.5px; margin-top: 1px; }
h1 { font-size: 15px; margin: 0 0 6px; }
.hint { margin: 0 0 14px; }
.bar { height: 6px; border-radius: 0; background: var(--bg-2); border: 1px solid var(--line); overflow: hidden; }
.bar > i {
  display: block; height: 100%; width: 0;
  background: var(--accent);
  transition: width .25s ease;
}
.bar.indet > i { width: 35%; animation: slide 1.2s ease-in-out infinite; }
@keyframes slide { 0% { margin-left: -35%; } 100% { margin-left: 100%; } }
.detail { margin-top: 6px; font-size: 12.5px; color: var(--muted); height: 16px; }
.actions { display: flex; gap: 8px; margin-top: 14px; }
.actions button { flex: 1; height: 30px; }
.actions .ghost { flex: 0 0 110px; }
.credit { margin-top: 12px; font-size: 11.5px; color: var(--muted-2); text-align: center; }
.log {
  margin: 12px 0 0; height: 150px; overflow: auto;
  background: var(--inset);
  border: 1px solid var(--line); border-radius: var(--radius-sm);
  padding: 8px 10px;
  font-size: 12.5px; line-height: 1.5; color: var(--muted); white-space: pre-wrap;
  user-select: text;
}
</style>