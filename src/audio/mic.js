// 舞台麦克风采集：getUserMedia + AudioContext + AudioWorklet（实时 YIN 音高 + PCM 录音）
// 约束按要求关闭回声消除 / 降噪 / 自动增益，latencyHint:'interactive'
import { SING_WORKLET_CODE } from './worklet.js';

let workletUrl = null;

export async function openMic(opts) {
  const o = opts || {};
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('当前环境不支持麦克风采集');
  }
  const constraints = {
    audio: {
      deviceId: o.deviceId ? { exact: o.deviceId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: Number(o.channels) || 1
    },
    video: false
  };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const sampleRate = Number(o.sampleRate) || 48000;
  const ctx = new Ctx({ sampleRate, latencyHint: 'interactive' });
  if (typeof ctx.setSinkId === 'function') {
    try { await ctx.setSinkId(o.outputId || ''); } catch (_) {}
  }
  if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }

  if (!workletUrl) {
    const blob = new Blob([SING_WORKLET_CODE], { type: 'application/javascript' });
    workletUrl = URL.createObjectURL(blob);
  }
  await ctx.audioWorklet.addModule(workletUrl);

  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'sing-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1]
  });
  // 节点必须连到 destination 才会被驱动；用一个 0 增益节点避免回放原始麦克风
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(node);
  node.connect(sink);
  sink.connect(ctx.destination);

  let monitorGain = null;
  if (o.monitor) {
    monitorGain = ctx.createGain();
    monitorGain.gain.value = 0.5;
    src.connect(monitorGain);
    monitorGain.connect(ctx.destination);
  }

  node.port.onmessage = (e) => {
    const d = e.data || {};
    if (d.type === 'pitch') { if (o.onPitch) o.onPitch(d); }
    else if (d.type === 'pcm') { if (o.onPcm) o.onPcm(d.samples); }
  };

  let closed = false;
  const api = {
    ctx,
    stream,
    node,
    sampleRate: ctx.sampleRate,
    startRec() { try { node.port.postMessage({ type: 'rec-start' }); } catch (_) {} },
    stopRec() { try { node.port.postMessage({ type: 'rec-stop' }); } catch (_) {} },
    setMonitor(on) {
      try {
        if (on && !monitorGain) {
          monitorGain = ctx.createGain();
          monitorGain.gain.value = 0.5;
          src.connect(monitorGain);
          monitorGain.connect(ctx.destination);
        } else if (!on && monitorGain) {
          try { src.disconnect(monitorGain); monitorGain.disconnect(); } catch (_) {}
          monitorGain = null;
        }
      } catch (_) {}
    },
    close() {
      if (closed) return;
      closed = true;
      try { node.port.postMessage({ type: 'rec-stop' }); } catch (_) {}
      try { node.port.onmessage = null; } catch (_) {}
      try { src.disconnect(); node.disconnect(); sink.disconnect(); } catch (_) {}
      try { if (monitorGain) monitorGain.disconnect(); } catch (_) {}
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      try { ctx.close(); } catch (_) {}
    }
  };
  return api;
}
