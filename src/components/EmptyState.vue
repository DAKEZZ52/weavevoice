<template>
  <div class="empty-state">
    <div class="es-title">{{ title }}</div>
    <div class="es-reason" v-if="reason">{{ reason }}</div>
    <div class="es-actions" v-if="$slots.default"><slot /></div>
  </div>
</template>

<script setup>
defineProps({
  title: { type: String, default: '' },
  reason: { type: String, default: '' }
});
</script>

<style scoped>
.empty-state { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center; padding: 18px 12px; color: var(--muted); }
.es-title { font-size: 17px; font-weight: 600; color: var(--text-2); }
.es-reason { font-size: 12px; line-height: 1.6; max-width: 46ch; }
.es-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; margin-top: 4px; }
</style>
