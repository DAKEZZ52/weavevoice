import { reactive } from 'vue';

const DEFAULTS = {
  backend: 'system',
  inputId: '',
  outputId: '',
  sampleRate: 48000,
  bufferSize: 'normal',
  inputChannels: 1,
  outputChannels: 2,
  latencyOffsetMs: 0,
  monitor: false,
  asioHostApi: '',
  asioInputDevice: '',
  asioOutputDevice: '',
  asioBlockSize: 256
};

export const BUFFER_OPTIONS = [
  { id: 'low', label: '低延迟', frames: 128, hint: '128 帧，适合跟唱，偶有爆音就用「标准」' },
  { id: 'normal', label: '标准', frames: 256, hint: '256 帧，推荐' },
  { id: 'stable', label: '稳定', frames: 512, hint: '512 帧，最稳，延迟略高' }
];

export const audioState = reactive({
  settings: Object.assign({}, DEFAULTS),
  inputs: [],      // { deviceId, label }
  outputs: [],     // { deviceId, label }
  hasLabels: false,
  devicesError: '',
  probe: null,     // audio:probe 结果
  audioFocus: false // 设置页打开时滚动到「音频」分区
});

export function bufferFrames(id) {
  const o = BUFFER_OPTIONS.find((x) => x.id === id);
  return o ? o.frames : 256;
}
export function bufferLabel(id) {
  const o = BUFFER_OPTIONS.find((x) => x.id === id);
  return o ? o.label : '标准';
}
export function estimateLatencyMs(s) {
  const sr = Number(s.sampleRate) || 48000;
  const ms = (bufferFrames(s.bufferSize) / sr) * 1000;
  const asio = s.backend === 'asio' ? (Number(s.asioBlockSize) || 256) : bufferFrames(s.bufferSize);
  const base = s.backend === 'asio' ? (asio / sr) * 1000 : ms;
  return Math.round(base + (Number(s.latencyOffsetMs) || 0));
}

// 没授权过时 enumerateDevices 的 label 是空的：短暂打开一次输入只为拿设备名，立即释放
export async function ensureDeviceLabels() {
  if (audioState.hasLabels) return;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    const st = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    st.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
  } catch (_) {}
  await refreshAudioDevices();
}

export async function loadAudioState() {
  try {
    const s = await window.api.audioGet();
    if (s) Object.assign(audioState.settings, Object.assign({}, DEFAULTS, s));
  } catch (_) {}
  await refreshAudioDevices();
  await ensureDeviceLabels();
}

export async function refreshAudioDevices() {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      audioState.devicesError = '当前环境不支持设备枚举';
      return;
    }
    const list = await navigator.mediaDevices.enumerateDevices();
    const real = list.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    audioState.inputs = real.filter((d) => d.kind === 'audioinput').map((d) => ({ deviceId: d.deviceId, label: d.label || '麦克风输入' }));
    audioState.outputs = real.filter((d) => d.kind === 'audiooutput').map((d) => ({ deviceId: d.deviceId, label: d.label || '音频输出' }));
    audioState.hasLabels = list.some((d) => d.label);
    audioState.devicesError = '';
  } catch (e) {
    audioState.devicesError = String((e && e.message) || e);
  }
}

export async function saveAudioSettings(patch) {
  Object.assign(audioState.settings, patch);
  try {
    const r = await window.api.audioSet(patch);
    if (r && r.ok && r.settings) Object.assign(audioState.settings, r.settings);
    return r;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export async function resetAudioSettings() {
  try {
    const r = await window.api.audioReset();
    if (r && r.ok && r.settings) Object.assign(audioState.settings, r.settings);
  } catch (_) {}
  return audioState.settings;
}

export async function probeAudioBackend() {
  try {
    const r = await window.api.audioProbe();
    audioState.probe = r || null;
  } catch (e) {
    audioState.probe = { ok: false, sounddevice: false, reason: String((e && e.message) || e), hostapis: [], devices: [], asio: [] };
  }
  return audioState.probe;
}

export function isBluetooth(label) {
  return /蓝牙|bluetooth|hands-?free|airpods|buds|wh-|wf-|freebuds|耳机\s*\(.*bt/i.test(String(label || ''));
}
export function guessDeviceType(label) {
  const s = String(label || '').replace(/^(Default|Communications)\s*-\s*/i, '');
  if (/cable|voicemeeter|virtual|虚拟|vb-audio|routist|loopback|blackhole|soundflower/i.test(s)) return '虚拟';
  if (isBluetooth(s)) return '蓝牙';
  if (/耳机|headphone|headset|earphone|buds|airpods/i.test(s)) return '耳机';
  if (/扬声器|speaker|speakers|monitor|输出/i.test(s)) return '扬声器';
  if (/线路|line in|line-in|aux|mix|机架/i.test(s)) return '线路';
  if (/麦克风|microphone|mic|array/i.test(s)) return '麦克风';
  return '';
}
export function outputName(id) {
  if (!id) return '系统默认输出';
  const d = audioState.outputs.find((o) => o.deviceId === id);
  return d ? d.label : '（已断开的输出设备）';
}
export function inputName(id) {
  if (!id) return '系统默认输入';
  const d = audioState.inputs.find((o) => o.deviceId === id);
  return d ? d.label : '（已断开的输入设备）';
}

// 给 HTMLMediaElement / AudioContext 指定输出设备（Chromium setSinkId）
export async function applySinkId(target, deviceId) {
  try {
    if (target && typeof target.setSinkId === 'function') {
      await target.setSinkId(deviceId || '');
      return { ok: true };
    }
    return { ok: false, error: '当前环境不支持 setSinkId' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
