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

  // 监听总线：干声 + 混响（用合成脉冲响应的卷积混响），默认静音；由 applyMix 用 200ms 平滑设定
  function makeImpulse(c, seconds, decay) {
    const rate = c.sampleRate;
    const len = Math.max(1, Math.floor(rate * seconds));
    const buf = c.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch += 1) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i += 1) {
        const t = i / len;
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay);
      }
    }
    return buf;
  }
  const dryGain = ctx.createGain();
  dryGain.gain.value = 0;
  src.connect(dryGain);
  dryGain.connect(ctx.destination);
  const convolver = ctx.createConvolver();
  try { convolver.buffer = makeImpulse(ctx, 1.2, 2.6); } catch (_) {}
  const wetGain = ctx.createGain();
  wetGain.gain.value = 0;
  src.connect(convolver);
  convolver.connect(wetGain);
  wetGain.connect(ctx.destination);
  if (o.monitor) { dryGain.gain.value = 0.5; }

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
        if (on) dryGain.gain.value = 0.5; else { dryGain.gain.value = 0; wetGain.gain.value = 0; }
      } catch (_) {}
    },
    // 监听总线平滑设定：dry = 自己音量，wet = 混响量（0~1）
    setMonitorLevels(dry, wet) {
      try {
        const t = ctx.currentTime;
        const d = Math.max(0, Math.min(1, Number(dry) || 0));
        const w = Math.max(0, Math.min(1, Number(wet) || 0));
        dryGain.gain.setTargetAtTime(d, t, 0.06);
        wetGain.gain.setTargetAtTime(w, t, 0.06);
      } catch (_) {}
    },
    close() {
      if (closed) return;
      closed = true;
      try { node.port.postMessage({ type: 'rec-stop' }); } catch (_) {}
      try { node.port.onmessage = null; } catch (_) {}
      try { src.disconnect(); node.disconnect(); sink.disconnect(); } catch (_) {}
      try { dryGain.disconnect(); wetGain.disconnect(); convolver.disconnect(); } catch (_) {}
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      try { ctx.close(); } catch (_) {}
    }
  };
  return api;
}
