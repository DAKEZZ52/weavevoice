<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import Slider from '../components/Slider.vue';

const support = ref({ ok: false, hasTrain: false, error: '' });
// 训练包（按需下载）：未安装时点开始训练弹安装引导
const pack = ref({ status: 'checking', installed: false, percent: 0 });
const packPrompt = ref(false);
const packBusy = ref(false);
const packMsg = ref('');
function fmtBytes(n) { const v = Number(n) || 0; if (v >= 1073741824) return (v / 1073741824).toFixed(2) + ' GB'; if (v >= 1048576) return (v / 1048576).toFixed(1) + ' MB'; if (v >= 1024) return (v / 1024).toFixed(0) + ' KB'; return v + ' B'; }
function packStatusText(p) { const m = { not_installed: '未安装', downloading: '下载中', installing: '安装中', installed: '已安装', failed: '安装失败', corrupt: '已损坏', update_available: '可更新', checking: '检查中' }; return m[p && p.status] || (p && p.status) || ''; }
async function loadPack(refresh) {
  try { const r = await window.api.packStatus({ refresh: !!refresh }); if (r) pack.value = r; } catch (_) {}
}
async function cancelPack() { try { await window.api.packCancel(); } catch (_) {} await loadPack(); }
async function downloadPack() {
  packBusy.value = true; packMsg.value = '';
  try {
    const r = await window.api.packInstall({});
    if (r && r.ok === false && !r.canceled) packMsg.value = r.error || '下载安装失败';
    if (r && r.ok) { packPrompt.value = false; support.value = await window.api.rvcTrainSupport(); }
  } catch (e) { packMsg.value = String(e && e.message || e); }
  finally { packBusy.value = false; await loadPack(); }
}
async function installPackLocal() {
  packBusy.value = true; packMsg.value = '';
  try {
    const r = await window.api.packInstallLocal({});
    if (r && r.ok === false && !r.canceled) packMsg.value = r.error || '本地安装失败';
    if (r && r.ok) { packPrompt.value = false; support.value = await window.api.rvcTrainSupport(); }
  } catch (e) { packMsg.value = String(e && e.message || e); }
  finally { packBusy.value = false; await loadPack(); }
}
async function importExistingModel() {
  packMsg.value = '';
  try {
    const r = await window.api.voicesImport({});
    if (r && r.ok) { packMsg.value = '已导入音色：' + (r.voice && r.voice.name) + '（可直接去翻唱/跟唱使用）'; packPrompt.value = false; }
    else if (r && !r.canceled) packMsg.value = r.error || '导入失败';
  } catch (e) { packMsg.value = String(e && e.message || e); }
}

const exps = ref([]);
const resumeExp = ref('');
const inputDir = ref('');
const name = ref('');
const sr = ref(48000);
const epochs = ref(120);
const batch = ref(3);
const threads = ref(6);
const running = ref(false);
const stage = ref('');
const percent = ref(0);
const elapsed = ref(0);
const logs = ref([]);
const result = ref(null);
const previewing = ref(false);
const installing = ref(false);
async function installTrainEnv() {
  installing.value = true;
  try {
    const r = await window.api.rvcInstall({});
    if (r && r.ok) { support.value = await window.api.rvcTrainSupport(); }
    else if (r && !r.canceled) error.value = r.error || '安装失败';
  } catch (e) { error.value = String(e.message || e); }
  finally { installing.value = false; }
}
const previewUrl = ref('');
const previewPath = ref('');
const error = ref('');
let timerId = null;
let offs = [];

const stageLabel = {
  slice: '① 切分素材',
  f0: '② 提音高',
  feature: '③ 提特征',
  train: '④ 训练中',
  index: '⑤ 生成索引',
  done: '完成'
};
const elapsedText = () => {
  const m = Math.floor(elapsed.value / 60);
  const s = elapsed.value % 60;
  return m + '分' + String(s).padStart(2, '0') + '秒';
};

async function pickDir() {
  const r = await window.api.pickTrainDir();
  if (r && r.dir) { inputDir.value = r.dir; analyzeDir(); }
}

// 素材体检（train:profile）
const profile = ref(null);
const profileBusy = ref(false);
const profileErr = ref('');
async function analyzeDir() {
  profile.value = null;
  profileErr.value = '';
  if (!inputDir.value) return;
  profileBusy.value = true;
  try {
    const r = await window.api.trainProfile({ dir: inputDir.value });
    if (r && r.ok) profile.value = r;
    else profileErr.value = (r && r.error) || '素材体检失败';
  } catch (e) { profileErr.value = String(e.message || e); }
  finally { profileBusy.value = false; }
}
const profileWeak = computed(() => {
  const p = profile.value;
  if (!p) return false;
  return p.dataset_quality_score < 0.5 || (p.issues || []).some((i) => /时长不足|噪声偏高|音量太低|几乎没有/.test(i));
});

const isResume = computed(() => !!resumeExp.value);
const selExp = computed(() => exps.value.find((x) => x.name === resumeExp.value) || null);
const fromWeightOnly = computed(() => !!(selExp.value && !selExp.value.canResume && selExp.value.hasFinal));

function selectExp(x) {
  if (!x.canResume && !x.hasFinal) { error.value = '「' + x.name + '」既没有检查点也没有权重，不能加训'; return; }
  error.value = '';
  if (resumeExp.value === x.name) resumeExp.value = '';
  else { resumeExp.value = x.name; name.value = x.name; }
}
function clearNewDir() { inputDir.value = ''; profile.value = null; profileErr.value = ''; }

async function start() {
  if (running.value) return;
  if (!(pack.value && pack.value.installed)) {
    packPrompt.value = true;
    packMsg.value = '';
    loadPack(true);
    return;
  }
  error.value = '';
  result.value = null;
  logs.value = [];
  percent.value = 0;
  stage.value = 'slice';
  running.value = true;
  elapsed.value = 0;
  timerId = setInterval(() => { elapsed.value += 1; }, 1000);
  try {
    const useResume = !!resumeExp.value;
    const r = await window.api.rvcTrainStart({
      inputDir: inputDir.value,
      name: useResume ? resumeExp.value : name.value,
      sr: sr.value,
      epochs: Number(epochs.value),
      batch: Number(batch.value),
      threads: Number(threads.value),
      resume: useResume
    });
    if (!r.ok) { error.value = r.error || '训练失败'; }
    else { result.value = r; stage.value = 'done'; percent.value = 100; }
  } catch (e) {
    error.value = String(e.message || e);
  } finally {
    running.value = false;
    if (timerId) { clearInterval(timerId); timerId = null; }
  }
}

async function previewSong() {
  const nm = (resumeExp.value || name.value || '').trim();
  if (!nm) { error.value = '先选一个训练过的音色'; return; }
  previewing.value = true;
  error.value = '';
  try {
    const r = await window.api.rvcTrainPreview({ name: nm });
    if (!r || !r.ok) { error.value = (r && r.error) || '试唱失败'; return; }
    previewPath.value = r.path;
    const a = await window.api.readAudio({ path: r.path });
    if (a && a.ok) previewUrl.value = 'data:audio/wav;base64,' + a.base64;
  } catch (e) { error.value = String(e.message || e); }
  finally { previewing.value = false; }
}

async function cancel() { await window.api.rvcTrainCancel(); }

onMounted(async () => {
  await loadPack();
  offs.push(window.api.on('pack:status', (p) => { if (p) pack.value = p; }));
  support.value = await window.api.rvcTrainSupport();
  try { const l = await window.api.rvcTrainList(); if (l && l.ok) exps.value = l.exps || []; } catch (_) {}
  if (support.value && support.value.has48k === false && support.value.has40k) sr.value = 40000;
  offs.push(window.api.on('rvctrain:log', (l) => {
    logs.value.push(l);
    if (logs.value.length > 300) logs.value.splice(0, 100);
  }));
  offs.push(window.api.on('rvctrain:progress', (p) => {
    if (p.stage) stage.value = p.stage;
    if (typeof p.percent === 'number') percent.value = p.percent;
  }));
  // 调试/自动化：hash 里带 dir=<编码后的目录> 时直接载入素材并体检
  try {
    const m = /(?:^|[#&?])dir=([^&]+)/.exec(String(location.hash || ''));
    if (m) {
      const d = decodeURIComponent(m[1]);
      if (d) { inputDir.value = d; analyzeDir(); }
    }
    const mn = /(?:^|[#&?])name=([^&]+)/.exec(String(location.hash || ''));
    if (mn) { const nm = decodeURIComponent(mn[1]).toLowerCase().replace(/[^a-z0-9_\-]/g, ''); if (nm) name.value = nm; }
  } catch (_) {}
});

onUnmounted(() => { offs.forEach((f) => { try { f(); } catch (_) {} }); if (timerId) clearInterval(timerId); });
</script>

<template>
  <div class="daw">
    <!-- 左：素材 -->
    <aside class="lib">
      <div class="lib-title">训练素材</div>
      <div class="lib-sec">
        <button class="btn primary wide" @click="pickDir">{{ isResume ? (inputDir ? '更换新增素材文件夹' : (fromWeightOnly ? '选择新素材文件夹（必选）' : '选择新增素材（可选）')) : '选择素材文件夹' }}</button>
        <div class="lib-file mono" :title="inputDir">{{ inputDir || (isResume ? (fromWeightOnly ? '需要选择新素材' : '不新增素材（仅续训）') : '未选择') }}</div>
        <div class="muted small" v-if="!isResume">建议 10~40 分钟干净人声（分离过伴奏的 wav）</div>
        <div class="muted small" v-else-if="fromWeightOnly && !inputDir">这个音色只有最终权重（没有训练检查点）：加训需要选新素材，会从该权重起步训练并覆盖更新同名模型（原权重自动备份）</div>
        <div class="muted small" v-else-if="inputDir">这些新素材会切分后并入「{{ resumeExp }}」，{{ fromWeightOnly ? '并从最终权重起步训练' : '旧素材保留' }}。<button class="btn mini" style="margin-left: 6px" @click="clearNewDir">不加新素材</button></div>
        <div class="muted small" v-else>不选也可以：直接从「{{ resumeExp }}」最新检查点继续训练原素材</div>
      </div>

      <div class="lib-sec">
        <div class="lib-label">训练包 <span class="muted">{{ packStatusText(pack) }}<template v-if="pack.version"> · v{{ pack.version }}</template></span></div>
        <div class="muted small" v-if="pack.status === 'downloading'">{{ Math.round(pack.percent || 0) }}% · {{ fmtBytes(pack.received) }}/{{ fmtBytes(pack.total) }}<template v-if="pack.etaSec"> · 剩余约 {{ pack.etaSec }} 秒</template></div>
        <div class="muted small" v-else>{{ pack.installed ? ('已安装 · 占用 ' + fmtBytes(pack.diskBytes)) : '未安装（按需下载，不装也能用翻唱/跟唱）' }}</div>
        <div class="muted small" v-if="pack.status === 'downloading' || pack.status === 'installing'"><button class="btn mini" @click="cancelPack">取消</button></div>
        <div class="muted small" v-if="!pack.installed && pack.status !== 'downloading' && pack.status !== 'installing'">
          <button class="btn mini" @click="packPrompt = true; loadPack(true)">安装训练包</button>
          <button class="btn mini" style="margin-left:4px" @click="importExistingModel">导入已有模型</button>
        </div>
      </div>

      <div class="lib-sec grow">
        <div class="lib-label">已有音色（点选即可加训） <span class="muted">{{ exps.length }}</span></div>
        <div class="lib-list">
          <button v-for="x in exps" :key="x.name" class="exp-item" :class="{ on: resumeExp === x.name, disabled: !x.canResume && !x.hasFinal }"
            :title="x.canResume ? ('点击选择「' + x.name + '」加训 / 续训') : (x.hasFinal ? ('「' + x.name + '」只有最终权重：选择它并新选素材即可加训') : '这个音色没有检查点也没有权重')"
            @click="selectExp(x)">
            <span class="exp-radio" :class="{ on: resumeExp === x.name }"></span>
            <span class="exp-name ellipsis">{{ x.name }}</span>
            <span class="exp-tag" :class="{ on: resumeExp === x.name }">{{ resumeExp === x.name ? '加训中' : (x.canResume ? (x.ckptCount + ' 档') : (x.hasFinal ? '仅权重' : '无检查点')) }}</span>
          </button>
          <div v-if="!exps.length" class="muted small">还没有音色（训练或导入 RVC 模型后会出现在这里）</div>
        </div>
        <div class="muted small" v-if="resumeExp && fromWeightOnly">已选「{{ resumeExp }}」：只有最终权重，加训需要选新素材（从权重起步）</div>
        <div class="muted small" v-else-if="resumeExp">已选「{{ resumeExp }}」：将从最新检查点继续；选新素材就是加训，不选就是原素材续训</div>
      </div>

      <div class="lib-sec" v-if="result">
        <div class="lib-label">产出</div>
        <div class="lib-file mono" style="word-break: break-all">{{ result.model }}</div>
        <div class="lib-file mono" v-if="result.index" style="word-break: break-all">{{ result.index }}</div>
      </div>
    </aside>

    <!-- 中：进度 -->
    <main class="stage">
      <div class="stage-head">
        <div class="stage-title">训练</div>
        <div class="stage-sub mono ellipsis">{{ (isResume ? resumeExp : name) || '未命名音色' }} · {{ sr === 48000 ? '48k' : '40k' }} · {{ isResume ? '追加 ' + epochs + ' 轮' : epochs + ' 轮' }}{{ isResume ? (fromWeightOnly ? (inputDir ? ' · 仅权重起步' : ' · 缺新素材') : (inputDir ? ' · 含新素材' : ' · 仅原素材')) : '' }}</div>
        <div class="stage-actions">
          <button class="btn primary" :disabled="running || !(isResume ? (fromWeightOnly ? (resumeExp && inputDir) : resumeExp) : (inputDir && name))" @click="start">
            {{ running ? (stageLabel[stage] || '训练中…') : (isResume ? (fromWeightOnly ? '用权重加训' : (inputDir ? '开始加训' : '继续训练')) : '开始训练') }}
          </button>
          <button class="btn mini" :disabled="!running" @click="cancel">停止</button>
          <button class="btn mini" :disabled="running || previewing" @click="previewSong">
            {{ previewing ? '试唱中…' : '快速试唱' }}
          </button>
        </div>
      </div>

      <div class="preview" v-if="previewUrl">
        <audio :src="previewUrl" controls class="player"></audio>
        <div class="mono small muted ellipsis" :title="previewPath">{{ previewPath }}</div>
      </div>

      <section class="card profile-card" v-if="profileBusy || profile || profileErr">
        <div class="pf-head">
          <span class="pf-title">素材体检</span>
          <template v-if="profile">
            <span class="pf-score" :class="{ weak: profile.dataset_quality_score < 0.55 }">{{ Math.round(profile.dataset_quality_score * 100) }}<em>/100</em></span>
            <span class="muted small">{{ profile.files }} 个文件 · {{ (profile.duration >= 60 ? (Math.round(profile.duration / 6) / 10) + ' 分钟' : Math.round(profile.duration) + ' 秒') }} · {{ profile.sample_rate }} Hz</span>
          </template>
          <span class="pf-spacer"></span>
          <button class="btn mini" :disabled="profileBusy || !inputDir" @click="analyzeDir">{{ profileBusy ? '分析中…' : '重新体检' }}</button>
        </div>
        <div class="muted small" v-if="profileBusy">正在分析素材（pyin 音高 + 谱平坦度 + 音量）…</div>
        <div class="pf-err small" v-if="profileErr">{{ profileErr }}</div>
        <template v-if="profile">
          <div class="pf-items">
            <div class="pf-item" v-for="it in profile.items" :key="it.key" :title="it.comment">
              <span class="pf-label">{{ it.label }}</span>
              <span class="pf-bar"><i :class="{ bad: !it.ok }" :style="{ width: Math.round((it.score || 0) * 100) + '%' }"></i></span>
              <span class="pf-val mono">{{ it.value }}</span>
            </div>
          </div>
          <div class="pf-note muted small" v-if="profile.issues && profile.issues.length">问题：{{ profile.issues.join('；') }}</div>
          <div class="pf-note small" v-if="profile.suggestions && profile.suggestions.length">建议：{{ profile.suggestions.join('；') }}</div>
          <div class="pf-warn small" v-if="profileWeak">素材有明显问题，建议先按上面建议处理；仍可点「{{ isResume ? '开始加训' : '开始训练' }}」强制继续。</div>
        </template>
      </section>

      <section class="card metrics-card" v-if="result && result.ok">
        <div class="pf-head"><span class="pf-title">训练结果</span><span class="pf-spacer"></span><span class="muted small">{{ result.exp }}</span></div>
        <div class="metrics-row">
          <span>轮数 <b class="mono">{{ result.epochs != null ? result.epochs : '—' }}</b></span>
          <span>batch <b class="mono">{{ result.batchSize != null ? result.batchSize : '—' }}</b></span>
          <span>最佳 loss_gen <b class="mono">{{ result.bestLoss && result.bestLoss.gen != null ? result.bestLoss.gen : '—' }}</b><em v-if="result.bestLoss && result.bestLoss.epoch"> @ 第 {{ result.bestLoss.epoch }} 轮</em></span>
          <span v-if="result.bestLoss && result.bestLoss.disc != null">loss_disc <b class="mono">{{ result.bestLoss.disc }}</b></span>
        </div>
      </section>

      <div class="progress" v-if="running">
        <div class="bar"><i class="active"></i></div>
        <div class="progress-meta">
          <span>{{ stageLabel[stage] || '处理中…' }}</span>
          <b class="mono">已用 {{ elapsedText() }}</b>
        </div>
      </div>

      <section class="card log-card">
        <div class="log-head"><span>训练日志</span><span class="muted small" v-if="running">切分/特征约 5~15 分钟，训练按轮数</span></div>
        <div class="log-body">
          <div v-for="(l, i) in logs" :key="i">{{ l }}</div>
          <div v-if="!logs.length" class="muted small">还没有记录。选素材、填音色名、点「开始训练」。</div>
        </div>
      </section>

      <div class="alert" v-if="error">{{ error }}</div>
      <div class="alert" v-if="!support.ok">
        {{ support.error || '当前 RVC 环境不支持训练' }}
        <button class="btn mini" style="margin-left: 10px" :disabled="installing" @click="installTrainEnv">
          {{ installing ? '安装中…' : '安装带训练的 RVC（约 658 MB）' }}
        </button>
      </div>
    </main>

    <!-- 右：参数 -->
    <aside class="insp">
      <div class="insp-title">训练参数</div>

      <div class="insp-sec">
        <label class="insp-label">音色名（英文/数字）</label>
        <input v-model="name" class="sel mono" placeholder="qingge" :disabled="isResume" />
        <div class="muted small" v-if="isResume">加训沿用已选音色名「{{ resumeExp }}」</div>
        <div class="muted small" v-else>想给同一个音色加数据？先点左边「已有音色」再选新素材。</div>
      </div>

      <div class="insp-sec">
        <label class="insp-label">采样率</label>
        <select v-model.number="sr" class="sel" :disabled="isResume">
          <option :value="48000" :disabled="support.has48k === false">48k（细节多，推荐）{{ support.has48k === false ? ' · 缺底模' : '' }}</option>
          <option :value="40000" :disabled="support.has40k === false">40k（更快，兼容好）{{ support.has40k === false ? ' · 缺底模' : '' }}</option>
        </select>
        <div class="muted small" v-if="support.has40k === false">40k 底模未随包提供，用 48k 即可。</div>
        <div class="muted small" v-if="isResume">加训沿用该音色原来的采样率</div>
      </div>

      <div class="insp-sec">
        <div class="row"><span>{{ isResume ? '本次追加轮数' : '训练轮数' }}</span><b class="mono">{{ epochs }}</b></div>
        <Slider v-model="epochs" :min="10" :max="300" :step="10" />
        <div class="muted small" v-if="isResume">在最新检查点的进度上继续跑这么多轮，不是总轮数</div>

        <div class="row"><span>批大小（显存）</span><b class="mono">{{ batch }}</b></div>
        <Slider v-model="batch" :min="1" :max="8" :step="1" />
        <div class="muted small">6 GB 显存建议 2~3</div>

        <div class="row"><span>并行线程</span><b class="mono">{{ threads }}</b></div>
        <Slider v-model="threads" :min="2" :max="12" :step="1" />
      </div>
    </aside>
    <!-- 训练包安装引导 -->
    <div v-if="packPrompt" style="position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;z-index:80" @click.self="packPrompt = false">
      <div style="width:min(520px,94vw);background:var(--panel,#fff);border:1px solid var(--line,#ddd);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:8px">
        <div style="font-size:15px;font-weight:700">训练包未安装</div>
        <div class="muted small" v-if="pack.status === 'downloading'">{{ packStatusText(pack) }} {{ Math.round(pack.percent || 0) }}% · {{ fmtBytes(pack.received) }} / {{ fmtBytes(pack.total) }}<template v-if="pack.etaSec"> · 剩余约 {{ pack.etaSec }} 秒</template></div>
        <div class="muted small" v-else>训练需要训练包（PyTorch/CUDA、RVC 训练流水线、索引构建与 ONNX 导出脚本）<template v-if="pack.latest && pack.latest.size">，约 {{ fmtBytes(pack.latest.size) }}</template>，下载 + 解压需要约 2.5 倍磁盘空间。不安装训练包不影响翻唱、跟唱、练唱、评分与已有模型导入使用。</div>
        <div class="muted small" style="color:var(--err)" v-if="packMsg">{{ packMsg }}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px">
          <button class="btn primary" :disabled="packBusy || pack.status === 'downloading' || pack.status === 'installing'" @click="downloadPack">{{ pack.status === 'downloading' ? '下载中…' : (pack.status === 'installing' ? '安装中…' : '下载并安装训练包') }}</button>
          <button class="btn" :disabled="packBusy || pack.status === 'downloading' || pack.status === 'installing'" @click="installPackLocal">从本地压缩包安装…</button>
          <button class="btn" @click="importExistingModel">只导入已有模型</button>
          <button class="btn" v-if="pack.status === 'downloading' || pack.status === 'installing'" @click="cancelPack">取消</button>
          <button class="btn" @click="packPrompt = false">稍后再说</button>
        </div>
        <button class="btn mini" v-if="pack.status === 'downloading' || pack.status === 'installing'" style="display:none">.</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.daw { display: grid; grid-template-columns: 188px minmax(0, 1fr) 236px; height: 100%; background: var(--bg); }
.daw > * { min-height: 0; }
.lib { display: flex; flex-direction: column; gap: 10px; padding: 10px; border-right: 1px solid var(--line); overflow-y: auto; }
.lib-title, .insp-title { font-size: 12px; letter-spacing: 2px; color: var(--muted); padding: 2px 2px 6px; }
.lib-sec { display: flex; flex-direction: column; gap: 6px; }
.lib-sec.grow { flex: 1; min-height: 60px; }
.lib-label { font-size: 11.5px; color: var(--muted); }
.lib-file { font-size: 11.5px; color: var(--text-soft); word-break: break-all; line-height: 1.5; }
.stage { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; overflow-y: auto; }
.stage-head { display: flex; align-items: center; gap: 10px; }
.stage-title { font-size: 15px; font-weight: 600; }
.stage-sub { flex: 1; min-width: 0; font-size: 12px; color: var(--muted); }
.stage-actions { display: flex; gap: 6px; }
.progress { display: flex; flex-direction: column; gap: 4px; }
.progress-meta { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-soft); }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 9px; padding: 10px 12px; }
.log-card { flex: 1; display: flex; flex-direction: column; min-height: 220px; }
.log-head { display: flex; justify-content: space-between; font-size: 12px; color: var(--muted); margin-bottom: 6px; }
.log-body { flex: 1; overflow-y: auto; font-family: var(--mono, monospace); font-size: 11.5px; line-height: 1.7; color: var(--text-soft); }
.log-body > div { white-space: pre-wrap; }
.insp { display: flex; flex-direction: column; border-left: 1px solid var(--line); overflow-y: auto; }
.insp-title { padding: 12px 12px 8px; }
.insp-sec { display: flex; flex-direction: column; gap: 5px; padding: 8px 12px; border-top: 1px solid var(--line-soft, var(--line)); }
.insp-label { font-size: 11.5px; color: var(--muted); }
.sel { width: 100%; font-size: 12px; padding: 5px 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--text); }
.row { display: flex; justify-content: space-between; align-items: center; font-size: 12px; color: var(--text-soft); margin-top: 4px; }
.btn { border: 1px solid var(--line); background: var(--card); color: var(--text); border-radius: 7px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.btn.primary:disabled { opacity: .5; cursor: default; }
.btn.mini { padding: 4px 9px; font-size: 11.5px; }
.btn.wide { width: 100%; }
.ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.small { font-size: 11px; }

.lib-list { display: flex; flex-direction: column; gap: 2px; overflow-y: auto; max-height: 190px; }
.lib-item { display: flex; gap: 6px; align-items: center; text-align: left; padding: 5px 6px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--text-soft); font-size: 12px; cursor: pointer; }
.lib-item:hover { background: rgba(0,0,0,.045); border-color: var(--line); }
.lib-item.on { border-color: var(--accent); color: var(--accent); }
.lib-item .t { color: var(--muted); font-size: 11px; flex: 0 0 auto; }

/* 试唱播放器 */
.preview { display: flex; flex-direction: column; gap: 4px; padding: 8px 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--card); }
.player { width: 100%; height: 34px; }


/* 最近训练：明确的按钮外观 */
.exp-item {
  width: 100%; display: flex; align-items: center; gap: 8px;
  padding: 7px 9px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--card);
  color: var(--text); font-size: 12px; cursor: pointer; text-align: left;
  transition: border-color .12s, background .12s;
}
.exp-item:hover { border-color: var(--accent-line); background: var(--accent-soft); }
.exp-item.on { border-color: var(--accent); background: var(--accent-soft); font-weight: 600; }
.exp-item.disabled { opacity: .5; cursor: default; }
.exp-radio { width: 13px; height: 13px; border-radius: 50%; border: 1.5px solid var(--muted-2, var(--line)); flex: 0 0 auto; }
.exp-radio.on { border-color: var(--accent); background: radial-gradient(circle, var(--accent) 0 4px, transparent 4px); }
.exp-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.exp-tag { flex: 0 0 auto; font-size: 10.5px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--line); color: var(--muted); }
.exp-tag.on { border-color: var(--accent); color: var(--accent); background: var(--card); font-weight: 600; }

/* 素材体检 / 训练指标 */
.profile-card, .metrics-card { display: flex; flex-direction: column; gap: 6px; }
.pf-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.pf-title { font-size: 12.5px; font-weight: 600; color: var(--text); }
.pf-spacer { flex: 1; }
.pf-score { font-size: 20px; font-weight: 700; color: var(--ok); line-height: 1; }
.pf-score.weak { color: var(--err); }
.pf-score em { font-style: normal; font-size: 11px; font-weight: 400; color: var(--muted); margin-left: 1px; }
.pf-err { color: var(--err); }
.pf-items { display: grid; grid-template-columns: 1fr 1fr; gap: 3px 14px; }
.pf-item { display: grid; grid-template-columns: 56px minmax(0,1fr) 78px; align-items: center; gap: 6px; font-size: 11.5px; }
.pf-label { color: var(--muted); }
.pf-bar { height: 5px; border-radius: 3px; background: var(--panel-3); overflow: hidden; }
.pf-bar i { display: block; height: 100%; background: var(--ok); border-radius: 3px; }
.pf-bar i.bad { background: var(--err); }
.pf-val { text-align: right; color: var(--text-2); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pf-note { color: var(--text-2); line-height: 1.5; }
.pf-note.muted { color: var(--muted); }
.pf-warn { color: var(--warn); }
.metrics-row { display: flex; gap: 16px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); }
.metrics-row b { color: var(--text); font-weight: 600; }
.metrics-row em { font-style: normal; color: var(--muted); font-size: 11px; }
</style>
