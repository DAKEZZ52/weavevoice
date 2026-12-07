<script setup>
import Slider from '../components/Slider.vue';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

const emit = defineEmits(['refresh']);

const dir = ref('');
const fileCount = ref(0);
const expName = ref('myvoice');
const voiceRole = ref('read');
const s2Epochs = ref(8);
const s1Epochs = ref(30);
const batch = ref(2);
const prefilled = ref(null);


// 用途切换时联动默认轮数（只改还没手动调过的）
const ROLE_PRESETS = { read: { s2: 8, s1: 30 }, sing: { s2: 10, s1: 40 } };
watch(voiceRole, (now, prev) => {
  const p = ROLE_PRESETS[prev] || ROLE_PRESETS.read;
  const n = ROLE_PRESETS[now] || ROLE_PRESETS.read;
  if (Number(s2Epochs.value) === p.s2) s2Epochs.value = n.s2;
  if (Number(s1Epochs.value) === p.s1) s1Epochs.value = n.s1;
});

const phase = ref('idle'); // idle|preparing|prepared|training|done|failed
const separate = ref(false);
const incremental = ref(false);
const resume = ref(false);
const resumeExp = ref('');
const steps = ref([
  { key: 'separate', label: '人声分离', status: 'idle', detail: '' },
  { key: 'slice', label: '切片', status: 'idle', detail: '' },
  { key: 'asr', label: '语音识别打标', status: 'idle', detail: '' },
  { key: 'text', label: '文本与 BERT 特征', status: 'idle', detail: '' },
  { key: 'hubert', label: 'HuBERT 特征', status: 'idle', detail: '' },
  { key: 'sv', label: '声纹特征', status: 'idle', detail: '' },
  { key: 'semantic', label: '语义 token', status: 'idle', detail: '' },
  { key: 'sovits', label: 'SoVITS 微调', status: 'idle', detail: '' },
  { key: 'gpt', label: 'GPT 微调', status: 'idle', detail: '' }
]);
const log = ref([]);
const showLog = ref(false);
const error = ref('');
const epochInfo = ref({ stage: '', epoch: 0, total: 0 });
const summary = ref(null);

const busy = computed(() => phase.value === 'preparing' || phase.value === 'training');
const visibleSteps = computed(() => steps.value.filter((s) => s.key !== 'separate' || separate.value));
const canPrepare = computed(() => !!dir.value && !busy.value && !!expName.value.trim());
const canTrain = computed(() => phase.value === 'prepared' || phase.value === 'done');

function setStep(p) {
  const s = steps.value.find((x) => x.key === p.step);
  if (!s) return;
  s.status = p.status;
  if (p.detail) s.detail = p.detail;
}

onMounted(() => {
  try {
    const raw = localStorage.getItem('vv-train-prefill');
    if (!raw) return;
    const p = JSON.parse(raw);
    if (p.s2Epochs) s2Epochs.value = Math.min(30, Math.max(4, Number(p.s2Epochs)));
    if (p.s1Epochs) s1Epochs.value = Math.min(60, Math.max(5, Number(p.s1Epochs)));
    if (p.batch) batch.value = Math.min(8, Math.max(1, Number(p.batch)));
    if (p.voiceRole === 'sing' || p.voiceRole === 'read') voiceRole.value = p.voiceRole;
    prefilled.value = p.from || true;
    localStorage.removeItem('vv-train-prefill');
  } catch (_) {}
});
onMounted(async () => {
  window.api.on('train:step', setStep);
  window.api.on('train:log', (l) => {
    log.value.push(l);
    if (log.value.length > 400) log.value.splice(0, 100);
  });
  window.api.on('train:epoch', (e) => { epochInfo.value = e; });

  // 自动化测试/调试：允许通过环境变量预置素材目录
  const st = await window.api.state();
  if (st && st.testTrainDir) {
    const r = await window.api.trainInspect({ dir: st.testTrainDir });
    if (r.ok) {
      dir.value = r.dir;
      fileCount.value = r.count;
      expName.value = 'selftest_voice';
    }
  }
});

onUnmounted(() => {});

async function pickDir() {
  const res = await window.api.pickTrainDir();
  if (!res.ok) { if (res.error) error.value = res.error; return; }
  dir.value = res.dir;
  fileCount.value = res.count;
  const guess = res.dir.split(/[\\/]/).filter(Boolean).pop();
  if (guess) expName.value = guess.replace(/[^\w\u4e00-\u9fa5]/g, '_').slice(0, 24);
  phase.value = 'idle';
  error.value = '';
}

async function prepare() {
  if (!canPrepare.value) return;
  error.value = '';
  summary.value = null;
  phase.value = 'preparing';
  steps.value.forEach((s) => { s.status = 'idle'; s.detail = ''; });
  const res = await window.api.trainPrepare({
    inputDir: dir.value,
    expName: expName.value.trim(),
    s2Epochs: Number(s2Epochs.value),
    s1Epochs: Number(s1Epochs.value),
    batch: Number(batch.value),
    role: voiceRole.value,
    separate: separate.value,
    incremental: incremental.value
  });
  if (!res.ok) {
    phase.value = 'failed';
    error.value = res.error || '处理失败';
    return;
  }
  phase.value = 'prepared';
  summary.value = res;
  emit('refresh');
}

async function startTrain() {
  if (!canTrain.value) return;
  error.value = '';
  phase.value = 'training';
  const res = await window.api.trainStart({
    expName: expName.value.trim(),
    s2Epochs: Number(s2Epochs.value),
    s1Epochs: Number(s1Epochs.value),
    batch: Number(batch.value),
    resume: resume.value,
    resumeExp: resumeExp.value.trim() || expName.value.trim()
  });
  if (!res.ok) {
    phase.value = 'failed';
    error.value = res.error || '训练失败';
    return;
  }
  phase.value = 'done';
  try { await window.api.setVoiceRole({ name: expName.value.trim().toLowerCase(), role: voiceRole.value }); } catch (_) {}
  emit('refresh');
}

async function cancel() {
  await window.api.trainCancel();
  phase.value = 'failed';
  error.value = '已取消';
}

function statusText(s) {
  return ({ idle: '待执行', running: '进行中', done: '完成', failed: '失败' })[s] || s;
}
</script>

<template>
  <div class="train split">
    <div class="split-main">
      <section class="card">
        <div class="editor-head"><span>训练素材</span><span class="muted mono">{{ fileCount ? fileCount + ' 个文件' : '' }}</span></div>
        <div class="pick-row">
          <button class="primary" @click="pickDir">选择素材文件夹</button>
          <span class="mono dir">{{ dir || '未选择（建议 5~30 分钟同一人的干净录音）' }}</span>
        </div>
        <p class="hint">
          <label class="sep-line">
            <input type="checkbox" v-model="separate" :disabled="busy" />
            先分离人声（素材带伴奏 / 整首歌时勾上，CPU 处理约 1~3 分钟/首）
          </label>
        </p>
        <p class="hint">
          <label class="sep-line">
            <input type="checkbox" v-model="incremental" :disabled="busy" />
            增量处理（已处理过的素材跳过，只算新增的歌；特征仍会全量重算）
          </label>
        </p>
        <p class="hint">
          支持 wav / mp3 / flac / m4a。程序会自动切片（3~10 秒）、识别文字打标、提取特征；
          素材越多样（不同句子、不同语气），训出来的音色越不容易「哑」。
        </p>
      </section>

      <section class="card">
        <div class="editor-head">
          <span>流程</span>
          <span class="muted mono" v-if="epochInfo.stage">
            {{ epochInfo.stage === 'sovits' ? 'SoVITS' : 'GPT' }} {{ epochInfo.epoch }} / {{ epochInfo.total }}
          </span>
        </div>
        <div class="steps">
          <div v-for="(s, i) in visibleSteps" :key="s.key" class="step" :class="s.status">
            <span class="idx mono">{{ String(i + 1).padStart(2, '0') }}</span>
            <span class="label">{{ s.label }}</span>
            <span class="detail muted">{{ s.detail }}</span>
            <span class="state">{{ statusText(s.status) }}</span>
          </div>
        </div>

        <div v-if="phase === 'done'" class="done train-done">
          训练完成：{{ summary ? summary.slices + ' 段 / ' + summary.seconds + ' 秒素材' : expName }}。
          去「单句合成」页左侧点一下音色，就能选到 <b>{{ expName }}</b> 试听。
        </div>
        <pre v-if="showLog" class="log mono">{{ log.join('\n') }}</pre>
      </section>
    </div>

    <aside class="split-side">
      <section class="inspector">
        <div class="inspector-head">训练参数</div>

        <div class="field">
          <div class="field-label"><span>实验名</span></div>
          <input v-model="expName" type="text" class="mono" :disabled="busy" />
        </div>

        <div class="field">
          <div class="field-label"><span>用途</span></div>
          <select v-model="voiceRole" :disabled="busy">
            <option value="read">朗读有声书（念文章）</option>
            <option value="sing">唱歌（翻唱 / 演唱）</option>
          </select>
        </div>
        <div class="hint muted" v-if="voiceRole === 'sing'">唱歌：切片 5~15 秒、静音 −30dB，S1 默认 40 轮</div>
        <div class="hint muted" v-else>朗读有声书：切片 3~10 秒、静音 −34dB，S1 默认 30 轮</div>

        <div class="inspector-sep"></div>

        <div class="field">
          <div class="field-label"><span>SoVITS 轮数</span><b class="mono">{{ s2Epochs }}</b></div>
          <Slider v-model="s2Epochs" :min="4" :max="30" :step="1" :disabled="busy" />
        </div>

        <div class="field">
          <div class="field-label"><span>GPT 轮数</span><b class="mono">{{ s1Epochs }}</b></div>
          <Slider v-model="s1Epochs" :min="5" :max="60" :step="1" :disabled="busy" />
        </div>

        <div class="field">
          <div class="field-label"><span>batch</span><b class="mono">{{ batch }}</b></div>
          <Slider v-model="batch" :min="1" :max="8" :step="1" :disabled="busy" />
          <span class="muted" style="font-size:11px">6GB 显存建议 1~2</span>
        </div>

        <div class="inspector-sep"></div>

        <div class="field">
          <label class="sep-line">
            <input type="checkbox" v-model="resume" :disabled="busy" />
            从已有权重续训（加歌后不用从头练）
          </label>
          <input
            v-if="resume"
            v-model="resumeExp"
            type="text"
            class="mono"
            :placeholder="expName || '音色名（默认同实验名）'"
            :disabled="busy"
          />
          <span class="muted" style="font-size:11px">
            续训会把训练起点换成本音色上次的权重，只需 20~30 轮就能收敛；勾了但没训过会提示
          </span>
        </div>

        <div class="inspector-actions">
          <button class="primary" :disabled="!canPrepare" @click="prepare">
            {{ phase === 'preparing' ? '处理中…' : '开始处理' }}
          </button>
          <button :disabled="!canTrain || busy" @click="startTrain">
            {{ phase === 'training' ? '训练中…' : '开始训练' }}
          </button>
          <button class="mini" :disabled="!busy" @click="cancel">取消</button>
          <button class="mini" @click="showLog = !showLog">{{ showLog ? '收起日志' : '查看日志' }}</button>
        </div>

        <div v-if="error" class="alert" style="margin-top:12px">{{ error }}</div>
      </section>
    </aside>
  </div>
</template>

<style scoped>

.sep-line { display: flex; align-items: center; gap: 8px; color: var(--text-2); font-size: 12.5px; margin-bottom: 4px; }
.pick-row { display: flex; align-items: center; gap: 12px; }

.dir { font-size: 12.5px; color: var(--muted-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }

.grid label { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; color: var(--muted); }

.grid input { width: 100%; }

.steps { display: flex; flex-direction: column; gap: 0; }

.step { display: flex; align-items: center; gap: 12px; height: 30px; padding: 0 8px; border-radius: 7px; border: 1px solid transparent; border-bottom-color: var(--line-soft); }

.step:last-child { border-bottom-color: transparent; }

.step.running { background: var(--accent-soft); border-color: var(--accent-line); }

.step .idx { width: 20px; font-size: 12px; color: var(--muted-2); }

.step .label { width: 140px; font-size: 12px; color: var(--text); }

.step .detail { flex: 1; font-size: 12.5px; color: var(--muted-2); }

.step .state { font-size: 12px; color: var(--muted-2); }

.step.done .state { color: var(--ok); }

.step.running .state { color: var(--accent); }

.step.failed .state { color: var(--err); }

.actions { display: flex; gap: 8px; margin-top: 12px; }

.actions button { min-width: 132px; }

.done { border: 1px solid var(--accent-line); background: var(--accent-soft); color: var(--text); border-radius: var(--radius); padding: 9px 11px; margin-top: 12px; font-size: 12.5px; }

.log { margin: 12px 0 0; max-height: 220px; overflow: auto; background: var(--inset); border: 1px solid var(--line-soft); border-radius: var(--radius); padding: 10px 12px; font-size: 12px; line-height: 1.7; color: var(--muted-2); white-space: pre-wrap; user-select: text; }
</style>