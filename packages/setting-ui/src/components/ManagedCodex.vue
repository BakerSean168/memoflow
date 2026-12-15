<script setup lang="ts">
import { inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { ProviderMaintenanceChannels } from '@memoflow/desktop-contracts';
import { settingUiHost } from '../setting-ui-host';
const props = defineProps<{ disabled: boolean }>();
const emit = defineEmits<{ choose: [path: string] }>();
const bridge = inject(settingUiHost.DESKTOP_BRIDGE_KEY, undefined);
const version = ref('0.177.4');
const running = ref(false);
const stage = ref('');
const { t, locale } = useI18n();
function label(key: string) {
  return key ? t('setting.agentInstances.managedCodex.' + key) : '';
}
async function request(action: string) {
  const reply = (await bridge?.invoke(ProviderMaintenanceChannels.MANAGED_CODEX, {
    action,
    version: version.value,
    locale: locale.value.startsWith('zh') ? 'zh' : 'en',
  })) as { ok: boolean; data?: { stage: string; path?: string } };
  if (!reply?.ok || !reply.data) throw Error('maintenance');
  return reply.data;
}
async function run(action: string) {
  if (action === 'cancel') {
    await request(action).catch(() => undefined);
    return;
  }
  if (running.value || props.disabled) return;
  running.value = true;
  stage.value = 'confirm';
  const timer = setInterval(() => {
    void request('status')
      .then((result) => {
        if (running.value && result.stage !== 'idle') stage.value = result.stage;
      })
      .catch(() => undefined);
  }, 500);
  try {
    const result = await request(action);
    stage.value = result.stage;
    if (result.path && !props.disabled) emit('choose', result.path);
  } catch {
    stage.value = 'failed';
  } finally {
    clearInterval(timer);
    running.value = false;
  }
}
</script>
<template>
  <details v-if="bridge" class="px-3 text-xs">
    <summary>
      MemoFlow · Codex CLI (Windows / Linux x64 ·
      {{ label('local') }})
    </summary>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <Button
        v-for="v in ['0.177.4', '0.177.3']"
        :key="v"
        type="button"
        size="sm"
        :variant="version === v ? 'default' : 'outline'"
        :aria-pressed="version === v"
        :disabled="running || disabled"
        @click="version = v"
        >{{ v }}</Button
      >
      <Button
        v-for="action in running ? ['cancel'] : ['install', 'update', 'select', 'repair', 'remove']"
        :key="action"
        type="button"
        size="sm"
        variant="outline"
        :disabled="disabled && !running"
        @click="run(action)"
        >{{ label(action) }}</Button
      >
      <span role="status">{{ label(stage) }}</span>
    </div>
  </details>
</template>
