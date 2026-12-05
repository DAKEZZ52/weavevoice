<template>
  <input
    class="vv-range"
    type="range"
    :min="min"
    :max="max"
    :step="step"
    :value="modelValue"
    :disabled="disabled"
    :style="{ '--p': pct }"
    @input="onInput"
  />
</template>

<script setup>
import { computed } from 'vue';

const props = defineProps({
  modelValue: { type: Number, default: 0 },
  min: { type: Number, default: 0 },
  max: { type: Number, default: 100 },
  step: { type: Number, default: 1 },
  disabled: { type: Boolean, default: false },
});

const emit = defineEmits(['update:modelValue']);

const pct = computed(() => {
  const span = props.max - props.min || 1;
  const ratio = Math.min(1, Math.max(0, (Number(props.modelValue) - props.min) / span));
  return (ratio * 100).toFixed(2) + '%';
});

function onInput(e) {
  emit('update:modelValue', Number(e.target.value));
}
</script>

<style scoped>
.vv-range {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 20px;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}
.vv-range::-webkit-slider-runnable-track {
  height: 4px;
  border-radius: 2px;
  background: linear-gradient(
    to right,
    var(--accent) 0,
    var(--accent) var(--p, 0%),
    var(--panel-3) var(--p, 0%),
    var(--panel-3) 100%
  );
}
.vv-range::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 16px;
  height: 16px;
  margin-top: -6px;
  border-radius: 50%;
  background: var(--panel);
  border: 1px solid #b0b0b0;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.18);
  transition: border-color 120ms, box-shadow 120ms;
}
.vv-range:hover::-webkit-slider-thumb {
  border-color: var(--accent);
}
.vv-range:active::-webkit-slider-thumb {
  border-color: var(--accent);
  box-shadow: 0 0 0 4px var(--accent-soft);
}
.vv-range:focus-visible {
  outline: none;
}
.vv-range:focus-visible::-webkit-slider-thumb {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}
.vv-range:disabled {
  cursor: default;
  opacity: 0.5;
}
</style>
