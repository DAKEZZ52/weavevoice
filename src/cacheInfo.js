import { reactive } from 'vue';

// 各列表/历史/项目数据来自本地缓存的时间戳（离线数据提示用）
export const cacheStamp = reactive({
  modelsAt: '',
  songsAt: '',
  historyAt: '',
  projectsAt: '',
  envAt: ''
});

export function stampCache(key) {
  const d = new Date();
  cacheStamp[key] = d.toLocaleTimeString('zh-CN', { hour12: false });
}

// 例：cacheLabel('models', '本地模型') → "本地模型 · 离线数据 · 上次同步 10:12:03"
export function cacheLabel(key, text) {
  const t = cacheStamp[key];
  return text + ' · 离线数据' + (t ? (' · 上次同步 ' + t) : ' · 尚未同步');
}
