import { reactive } from 'vue';

// 音频引擎状态快照（设置页查看）：延迟 / 丢帧 / 电平 / 采样率 / 看门狗恢复次数
export const audioStats = reactive({
  latencyMs: 0,
  sampleRate: 0,
  frames: 0,
  dropped: 0,
  level: 0,
  watchdog: 0,
  ctxState: '',
  updatedAt: ''
});
