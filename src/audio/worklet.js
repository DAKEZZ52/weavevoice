// AudioWorklet 处理器源码（以 Blob URL 加载，dev 与打包后都能用，不依赖额外静态文件）
export const SING_WORKLET_CODE = `
class SingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ds = sampleRate >= 40000 ? 3 : 2;
    this.dsRate = sampleRate / this.ds;
    this.ringSize = 2048;
    this.ring = new Float32Array(this.ringSize);
    this.ringPos = 0;
    this.ringFill = 0;
    this.accSum = 0;
    this.accCount = 0;
    this.hop = Math.max(1, Math.round(this.dsRate * 0.01));
    this.hopCount = 0;
    this.minLag = Math.max(2, Math.floor(this.dsRate / 1000));
    this.maxLag = Math.min(this.ringSize - 4, Math.ceil(this.dsRate / 65));
    this.diff = new Float32Array(this.maxLag + 2);
    this.cm = new Float32Array(this.maxLag + 2);
    this.x = new Float32Array(1024);
    this.rmsSum = 0;
    this.rmsCnt = 0;
    this.recording = false;
    this.recBuf = new Float32Array(4096);
    this.recLen = 0;
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.type === 'rec-start') { this.recording = true; this.recLen = 0; }
      else if (d.type === 'rec-stop') { this.recording = false; this.flushRec(); }
    };
  }
  flushRec() {
    if (this.recLen > 0) {
      this.port.postMessage({ type: 'pcm', samples: this.recBuf.slice(0, this.recLen) });
      this.recLen = 0;
    }
  }
  pushRec(buf, n) {
    let i = 0;
    while (i < n) {
      const take = Math.min(4096 - this.recLen, n - i);
      this.recBuf.set(buf.subarray(i, i + take), this.recLen);
      this.recLen += take;
      i += take;
      if (this.recLen >= 4096) this.flushRec();
    }
  }
  computeYin() {
    const N = 1024;
    const size = this.ringSize;
    let idx = (this.ringPos - N + size) % size;
    const x = this.x;
    for (let i = 0; i < N; i += 1) { x[i] = this.ring[idx]; idx += 1; if (idx >= size) idx = 0; }
    const maxLag = this.maxLag;
    const minLag = this.minLag;
    const diff = this.diff;
    diff[0] = 0;
    for (let tau = 1; tau <= maxLag; tau += 1) {
      let d = 0;
      const lim = N - tau;
      for (let j = 0; j < lim; j += 1) { const delta = x[j] - x[j + tau]; d += delta * delta; }
      diff[tau] = d;
    }
    let running = 0;
    const cm = this.cm;
    cm[0] = 1;
    let best = 0, bestVal = 1e9;
    for (let tau = 1; tau <= maxLag; tau += 1) {
      running += diff[tau];
      const v = (running > 1e-12) ? (diff[tau] * tau / running) : 1;
      cm[tau] = v;
      if (v < bestVal) { bestVal = v; best = tau; }
    }
    let tau = -1;
    for (let t = minLag; t < maxLag; t += 1) {
      if (cm[t] < 0.15) {
        while (t + 1 < maxLag && cm[t + 1] < cm[t]) t += 1;
        tau = t;
        break;
      }
    }
    if (tau < 0 && bestVal < 0.4 && best >= minLag) tau = best;
    let f0 = 0, conf = 0;
    if (tau > 0) {
      let shift = 0;
      if (tau > 1 && tau < maxLag) {
        const a = cm[tau - 1], b = cm[tau], c = cm[tau + 1];
        const denom = a - 2 * b + c;
        if (Math.abs(denom) > 1e-9) shift = 0.5 * (a - c) / denom;
      }
      const period = tau + shift;
      f0 = period > 0 ? (this.dsRate / period) : 0;
      conf = Math.max(0, 1 - cm[tau]);
      if (f0 < 65 || f0 > 1000) f0 = 0;
    }
    return { f0, conf };
  }
  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch || !ch.length) return true;
    const n = ch.length;
    if (this.recording) this.pushRec(ch, n);
    for (let i = 0; i < n; i += 1) {
      const s = ch[i];
      this.rmsSum += s * s;
      this.rmsCnt += 1;
      this.accSum += s;
      this.accCount += 1;
      if (this.accCount >= this.ds) {
        const v = this.accSum / this.accCount;
        this.accSum = 0;
        this.accCount = 0;
        this.ring[this.ringPos] = v;
        this.ringPos = (this.ringPos + 1) % this.ringSize;
        if (this.ringFill < this.ringSize) this.ringFill += 1;
        this.hopCount += 1;
        if (this.hopCount >= this.hop) {
          this.hopCount = 0;
          let f0 = 0, conf = 0;
          if (this.ringFill >= 1024) {
            const r = this.computeYin();
            f0 = r.f0; conf = r.conf;
          }
          const rms = this.rmsCnt > 0 ? Math.sqrt(this.rmsSum / this.rmsCnt) : 0;
          this.rmsSum = 0;
          this.rmsCnt = 0;
          this.port.postMessage({ type: 'pitch', f0, conf, rms });
        }
      }
    }
    return true;
  }
}
registerProcessor('sing-processor', SingProcessor);
`;
