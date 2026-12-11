import { reactive } from 'vue';

// 跨组件共享的运行状态（侧栏/状态栏用）
export const uiState = reactive({
  running: false,
  stage: '',
  label: '',
  elapsed: 0
});
