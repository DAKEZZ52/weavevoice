<script setup>
import Slider from '../components/Slider.vue';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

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
const installing = ref(false);

const installText = computed(() => {
  const m = { download: '下载中', extract: '解压中', deps: '安装依赖', done: '安装完成', failed: '安装失败' };
  return m[installStage.value] || (installing.value ? '准备中' : '');
});
const inputFile = ref('');
const fileName = ref('');
const model = ref('');
const index = ref('');
const indexRate = ref(0.75);
const protect = ref(0.4);
const balance = ref(60);
const autoMix = ref(true);
const cleanTemp = ref(false);
async function saveCleanTemp() { try { await window.api.configSet({ cleanTemp: !!cleanTemp.value }); } catch (_) {} }
const pitch = ref(0);
const hintText = ref('');

watch(model, (v) => syncIndex(v));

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
const resultUrl = ref('');
function pushLog(msg) { const d = new Date(); const ts = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0'); logLines.value.push(ts + '  ' + msg); if (logLines.value.length > 60) logLines.value.shift(); }
let timerId = null;
function startTimer() { stopTimer(); elapsed.value = 0; timerId = setInterval(() => { elapsed.value += 1; }, 1000); }
function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }
const elapsedText = computed(() => { const m = Math.floor(elapsed.value / 60); const s = elapsed.value % 60; return m + '分' + String(s).padStart(2, '0') + '秒'; });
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

onMounted(async () => {
  // 自动化测试用的入口：预先指定歌曲路径
  const hashParams = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
  const preset = hashParams.get('clip') || '';
  if (preset) {
    inputFile.value = preset;
    fileName.value = preset.split(/[\\\\/]/).pop();
  }
  try { const cfg0 = await window.api.configGet(); if (cfg0 && typeof cfg0.cleanTemp !== 'undefined') cleanTemp.value = !!cfg0.cleanTemp; } catch (_) {}
  info.value = await window.api.rvcInfo();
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
  const r = await window.api.rvcInfo();
  if (r.ok) {
    info.value = r;
    if (!model.value && r.models.length) model.value = r.models[0].path;
  } else {
    info.value = r;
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
  installError.value = '';
  try {
    const r = await window.api.rvcImport({});
    if (r.canceled) return;
    if (!r.ok) throw new Error(r.error || '导入失败');
    await refresh();
    const last = (r.imported || []).find((x) => x.endsWith('.pth'));
    if (last) {
      const hit = (info.value.models || []).find((m) => (m.name || m.path) === last);
      if (hit) model.value = hit.path;
    }
  } catch (e) {
    installError.value = String(e.message || e);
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

function openOutputDir() { (window.api.openCoverOutput ? window.api.openCoverOutput() : window.api.openOutput()); }
function openCoverLog() { window.api.openCoverLog(); }

function copyPath() { if (result.value) navigator.clipboard.writeText(result.value.path); }

async function replay(h) {
  result.value = { path: h.path };
  const r = await window.api.readAudio({ path: h.path });
  if (r.ok) { resultUrl.value = 'data:audio/wav;base64,' + r.base64; if (audioEl.value) { audioEl.value.src = resultUrl.value; audioEl.value.play().catch(() => {}); } }
}

async function pickAudio() {
  try {
    const r = await window.api.pickAudio();
    if (r && r.ok) {
      inputFile.value = r.path;
      fileName.value = r.path.split(/[\\/]/).pop();
      error.value = '';
    } else if (r && r.error) {
      error.value = r.error;
    }
  } catch (e) {
    error.value = '打开文件选择失败：' + String(e.message || e);
  }
}

async function convert() {
  if (!inputFile.value) { error.value = '先选一首歌'; return; }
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
  protect: Number(protect.value),
  balance: Number(balance.value),
  autoMix: !!autoMix.value,
      pitch: Number(pitch.value) || 0,
      separate: separate.value
    });
    if (!res.ok) { error.value = res.error; return; }
    result.value = res;
    convertHistory.value.unshift({ time: new Date().toTimeString().slice(0,5), name: String(res.path || '').replace(/^.*[\\\/]/, ''), path: res.path, voice: '完成' });
    if (convertHistory.value.length > 20) convertHistory.value.pop();
    pushLog('完成：' + String(res.path || '').replace(/^.*[\\\/]/, ''));
    await play();
  } catch (e) {
    pushLog('失败：' + String(e.message || e));
    error.value = String(e.message || e);
  } finally {
    running.value = false;
    stopTimer();
  }
}

async function play() {
  if (!result.value) return;
  const r = await window.api.readAudio({ path: result.value.path });
  if (!r.ok) { error.value = r.error; return; }
  await new Promise((res) => setTimeout(res, 30));
  if (audioEl.value) {
    resultUrl.value = 'data:audio/wav;base64,' + r.base64;
    if (audioEl.value) audioEl.value.src = resultUrl.value;
    audioEl.value.play().catch(() => {});
  }
}

async function stop() { await window.api.rvcCancel(); }
function openOutput() { window.api.openOutput(); }
function openRvc() { if (info.value.root) window.api.openDir({ path: info.value.root }); }
</script>

<template>
  <div class="cover split">
    <div class="split-main">
      <section class="card">
        <div class="editor-head">
          <span>源音频</span>
          <span class="head-actions">
            <button class="mini" @click="openRvc">打开 RVC 目录</button>
            <button class="mini" @click="importModel">导入模型…</button>
            <button class="mini" @click="refresh">刷新模型</button>
          </span>
        </div>

        <div v-if="!info.ok" class="card" style="border-color: var(--line); margin-top: 12px">
          <div class="editor-head"><span>翻唱需要另外安装 RVC</span></div>
          <div class="empty" style="margin: 12px">
            <b>本机没有检测到 RVC 运行环境</b>
            翻唱和「训练」是两套东西：训练页产出的是 <b>GPT-SoVITS</b> 音色（用于朗读、合成、有声书），
            翻唱要用 <b>RVC</b> 的模型（<code>.pth</code> + <code>.index</code>）。
            <br /><br />
            点下面的按钮，程序会自动下载并安装 RVC 运行环境（约 464 MB，装到本程序目录下，卸载时删掉即可），
            装完自动配置好路径。<b>模型仍需你自己准备</b>：把 <code>.pth</code> 放进
            <code>rvc\assets\weights</code>，配套 <code>.index</code> 放进 <code>rvc\assets\indices</code>。
          </div>
          <div style="margin: 0 12px 12px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap">
            <button class="primary" :disabled="installing" @click="installRvc()">
              {{ installing ? '正在安装…' : '下载并安装 RVC（约 464 MB）' }}
            </button>
            <button class="mini" :disabled="installing" @click="installRvc(true)">从本地离线包安装…</button>
            <span class="muted" style="font-size: 12px">{{ installText }}</span>
          </div>
          <div v-if="installing || installPercent" style="margin: 0 12px 12px">
            <div class="bar"><i :style="{ width: installPercent + '%' }"></i></div>
          </div>
          <div v-if="installError" class="alert" style="margin: 0 12px 12px">{{ installError }}</div>
        </div>

        <template v-else>
          <div class="pick">
            <button class="primary" @click="pickAudio">选择歌曲</button>
            <span class="muted mono ellipsis" :title="fileName">{{ fileName || 'mp3 / wav / m4a 都可以' }}</span>
          </div>
          <p class="hint">选好后在右侧点「开始转换」。带伴奏的歌不用自己分离，勾上自动处理就行。</p>
        </template>
      </section>

      <section class="card">
        <div class="editor-head"><span>说明</span></div>
        <ul class="tips">
          <li>先用 UVR5 把歌分离成人声和伴奏（CPU，约 1~3 分钟/首；带伴奏的歌勾上「自动分离」即可）</li>
          <li>再用 RVC 把人声换成你训练的音色（GPU，约 15 秒/首）</li>
          <li>最后按 -16 LUFS 混音导出，结果在输出目录，文件名带时间戳</li>
          <li>转换期间会暂停语音合成服务以释放显存，结束后自动恢复</li>
          <li>检索率越高越像本人、也越容易带出素材里的混响；卡音/破音就把「保护」调到 0.4~0.5</li>
        </ul>
      </section>

      <section class="card">
        <div class="editor-head">
          <span>转换结果</span>
          <b class="mono" v-if="running">{{ stageLabel[stage] || '处理中…' }} · 已用 {{ elapsedText }}</b>
          <span class="head-actions" v-else-if="result">
            <button class="mini" @click="play">再播一次</button>
            <button class="mini" @click="openOutputDir">打开目录</button>
          </span>
          <span class="muted" v-else>等待生成</span>
        </div>

        <template v-if="running">
          <div class="bar"><i class="active"></i></div>
          <div class="run-log">
            <div v-for="(line, i) in logLines" :key="i" class="run-log-line">{{ line }}</div>
          </div>
          <div class="muted run-tip">分离人声约 1~3 分钟；换音色约 15 秒；混音约 5 秒。别关窗口。</div>
        </template>

        <template v-else-if="result">
          <audio ref="audioEl" :src="resultUrl" controls style="width:100%;height:34px"></audio>
          <div class="path-row">
            <span class="mono path">{{ result.path }}</span>
            <button class="mini" @click="copyPath">复制路径</button>
          </div>

          <div v-if="score" class="score" :class="score.grade">
            <div class="score-head">
              <b>这首歌和音色的匹配度：{{ score.label }}</b>
              <span class="score-num mono">{{ (score.corr * 100).toFixed(0) }}%</span>
            </div>
            <div class="score-grid">
              <span>音高跟随 <b class="mono">{{ (score.corr * 100).toFixed(0) }}%</b></span>
              <span>音准偏差 <b class="mono">{{ score.cents }} 音分</b></span>
              <span>八度跳变 <b class="mono">{{ score.octave }}%</b></span>
              <span>原唱发声 <b class="mono">{{ score.voiced }}%</b></span>
            </div>
            <p class="score-tip">{{ score.tip }}</p>
          </div>
        </template>

        <div v-else class="empty">
          <b>还没有生成结果</b>
          选好歌、调好参数，点右侧「开始转换」；成品会写进输出目录，并在这里试听。
        </div>
      </section>

      <div v-if="error" class="alert">{{ error }}</div>

      <section class="card">
        <div class="editor-head"><span>最近转换</span><button class="mini" @click="openCoverLog">查看日志</button></div>
        <div class="hist-list">
          <button v-for="h in convertHistory" :key="h.path" class="hist" @click="replay(h)">
            <span class="hist-time mono">{{ h.time }}</span>
            <span class="hist-text">{{ h.name }}</span>
            <span class="hist-voice">{{ h.voice || '完成' }}</span>
          </button>
          <div v-if="!convertHistory.length" class="empty">本次启动还没有转换记录，转换完成的歌会按时间列在这里。</div>
        </div>
      </section>

      <section class="card">
        <div class="editor-head"><span>输出</span></div>
        <div class="empty">
          <b>文件写到哪里</b>
          翻唱成品统一保存在程序目录下的「Switch Output」文件夹，文件名带时间戳，格式 WAV（44.1k / 立体声，-16 LUFS 归一）。
        </div>
        <div style="margin: 0 12px 12px">
          <button class="mini" @click="openOutputDir">打开输出目录</button>
          <button class="mini" @click="openCoverLog">打开翻唱日志</button>
          <label class="muted" style="display: inline-flex; align-items: center; gap: 6px; font-size: 11px; margin-left: 10px">
            <input type="checkbox" v-model="cleanTemp" @change="saveCleanTemp" />
            只保留成品，自动清理中间文件
          </label>
        </div>
      </section>
    </div>

    <aside class="split-side">
      <section class="inspector">
        <div class="inspector-head">转换设置</div>

        <div class="field">
          <div class="field-label"><span>音色模型</span></div>
          <select v-model="model">
            <optgroup label="最新模型">
              <option v-for="m in finalModels" :key="m.path" :value="m.path">{{ m.name }} · {{ m.sizeMB }}MB</option>
            </optgroup>
            <optgroup label="训练检查点（同一个人，轮数不同）" v-if="historyModels.length">
              <option v-for="m in historyModels" :key="m.path" :value="m.path">{{ m.name }}</option>
            </optgroup>
          </select>
          <div class="model-actions">
            <button class="mini prune" v-if="historyModels.length" @click="prune">清理旧检查点</button>
            <button class="mini danger" :disabled="!model" @click="removeModel">删除此模型</button>
          </div>
          <span class="muted" style="font-size:11px">{{ modelHint }}</span>
        </div>

        <div class="field">
          <div class="field-label"><span>检索索引</span></div>
          <select v-model="index">
            <option value="">不使用</option>
            <option v-for="x in info.indices" :key="x.path" :value="x.path">{{ x.name }}</option>
          </select>
        </div>

        <div class="field">
          <div class="field-label"><span>检索率</span><b class="mono">{{ Number(indexRate).toFixed(2) }}</b></div>
          <Slider v-model="indexRate" :min="0" :max="1" :step="0.05" />
          <div class="muted" style="font-size: 11px; margin-top: 4px">越高越像本人，也越容易带出素材里的混响杂音</div>
        </div>

        <div class="field">
          <div class="field-label"><span>保护（气声/齿音）</span><b class="mono">{{ Number(protect).toFixed(2) }}</b></div>
          <Slider v-model="protect" :min="0" :max="0.7" :step="0.05" />
          <div class="muted" style="font-size: 11px; margin-top: 4px">卡音、破音时调高（0.4~0.5），发闷时调低</div>
        </div>

        <div class="inspector-sep"></div>

        <div class="field">
          <label class="check-line"><input v-model="separate" type="checkbox" /> 自动分离人声 / 伴奏</label>
        </div>

        <div class="field">
          <div class="field-label"><span>变调</span><b class="mono">{{ pitch > 0 ? '+' + pitch : pitch }} 半音</b></div>
          <Slider v-model="pitch" :min="-12" :max="12" :step="1" />
        </div>

        <div class="field">
          <div class="field-label">
            <span>人声 / 伴奏</span>
            <b class="mono">{{ balance < 50 ? '偏伴奏' : (balance > 50 ? '偏人声' : '均衡') }} {{ balance }}</b>
          </div>
          <Slider v-model="balance" :min="0" :max="100" :step="5" />
          <div class="muted" style="font-size: 11px; margin-top: 4px">伴奏盖住人声就往右拉；人声太突出、伴奏听不清就往左</div>
          <label class="muted" style="display: flex; align-items: center; gap: 6px; font-size: 11px; margin-top: 6px">
            <input type="checkbox" v-model="autoMix" />
            自动融合（先测两轨响度再配平，推荐开）
          </label>
        </div>

        <div class="inspector-actions">
          <button class="primary" :disabled="running || !inputFile" @click="convert">
            {{ running ? (stageLabel[stage] || '处理中…') : '开始转换' }}
          </button>
          <button class="mini" :disabled="!running" @click="stop">停止</button>
          <span class="muted hint" v-if="running">首次运行要加载模型，约 10~60 秒</span>
          <span class="hint-text" v-else-if="hintText">{{ hintText }}</span>
        </div>
</section>
    </aside>
  </div>
</template>

<style scoped>

.model-actions { display: flex; gap: 6px; margin-top: 2px; }

.model-actions .mini { margin: 0; }

.pick { display: flex; align-items: center; gap: 12px; margin: 4px 0 6px; }

.pick .ellipsis { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }

.path-row { margin-top: 10px; }

.path-row .path { font-size: 12.5px; color: var(--muted-2); word-break: break-all; }

.check-line { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--text-2); }

.hint-text { font-size: 12.5px; color: var(--accent); text-align: center; }

.cover { gap: 16px; }

.hint-text { font-size: 12.5px; color: var(--accent); }


.score {
  margin-top: 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--panel-2);
}

.score.good { border-color: rgba(79, 184, 154, .45); }

.score.mid { border-color: rgba(217, 160, 91, .45); }

.score.bad { border-color: rgba(228, 103, 95, .45); }

.score-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }

.score-head b { font-size: 12.5px; font-weight: 600; }

.score.good .score-head b { color: var(--ok); }

.score.mid .score-head b { color: var(--warn); }

.score.bad .score-head b { color: var(--err); }

.score-num { font-size: 15px; font-weight: 650; }

.score-grid { display: flex; flex-wrap: wrap; gap: 6px 22px; margin: 10px 0 8px; font-size: 12.5px; color: var(--muted); }

.score-grid b { color: var(--text); font-weight: 550; }

.score-tip { margin: 0; font-size: 12.5px; line-height: 1.7; color: var(--muted); }

.score-tip:empty { display: none; }

.head-actions { display: flex; align-items: center; gap: 8px; }

.row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }

.lbl { flex: 0 0 68px; font-size: 12px; color: var(--muted); }

.sel { flex: 1; background: var(--bg-2); border: 1px solid var(--line); border-radius: 8px; color: var(--text); padding: 7px 10px; font-size: 12.5px; }

.opts { display: flex; align-items: center; gap: 16px; font-size: 12px; color: var(--muted); }

.num { width: 62px; background: var(--bg-2); border: 1px solid var(--line); border-radius: 8px; color: var(--text); padding: 4px 6px; font-size: 12px; }

.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 420px; }

.run-log { max-height: 190px; overflow-y: auto; font-family: var(--mono, monospace); font-size: 11.5px; line-height: 1.75; color: var(--text-soft); }
.run-log-line { white-space: pre-wrap; }
.run-status { margin-top: 10px; }
.run-line { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-soft); margin-bottom: 4px; }
.run-tip { font-size: 11px; margin-top: 4px; }
.bar { height: 3px; border-radius: 2px; background: var(--line-soft); overflow: hidden; margin: 6px 0 12px; }

.bar i { display: block; height: 100%; width: 0; background: var(--accent); }

.bar i.active { width: 100%; animation: pulse 1.4s ease-in-out infinite; }
 0%, 100% { opacity: .35; }
 50% { opacity: 1; }

.actions { display: flex; align-items: center; gap: 10px; }

.primary { height: 28px; padding: 0 16px; }

.primary:disabled { opacity: .5; }

.mini { background: transparent; border-color: transparent; color: var(--muted); }

.ok { margin-top: 10px; font-size: 12px; color: var(--ok); word-break: break-all; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

.tips { margin: 0; padding-left: 18px; font-size: 12px; color: var(--muted); line-height: 1.9; }

code { background: var(--panel-2); padding: 0 4px; border-radius: 4px; }
</style>