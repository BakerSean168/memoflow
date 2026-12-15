<script setup lang="ts">
import { inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { SystemChannels } from '@memoflow/desktop-contracts';
import { settingUiHost } from '../setting-ui-host';
const props = defineProps<{ disabled: boolean }>();
const emit = defineEmits<{ choose: [path: string] }>();
const bridge = inject(settingUiHost.DESKTOP_BRIDGE_KEY, undefined);
const version = ref('0.177.4');
const running = ref(false);
const stage = ref('');
const { locale } = useI18n();
const labels = {
  install: ['安装', 'Install'],
  update: ['并排更新', 'Update alongside'],
  select: ['使用', 'Use'],
  repair: ['修复', 'Repair'],
  remove: ['卸载', 'Uninstall'],
  cancel: ['取消', 'Cancel'],
  confirm: ['等待确认', 'Confirm'],
  download: ['下载中', 'Downloading'],
  verify: ['校验中', 'Verifying'],
  done: ['完成，请核对路径后保存', 'Done. Review the path before saving.'],
  failed: [
    '未完成。请检查网络、版本是否已安装、文件完整性和实例引用。',
    'Check network, installed version, file integrity and references.',
  ],
  cancelled: ['已取消', 'Cancelled'],
};
function label(key: string) {
  return labels[key as keyof typeof labels]?.[locale.value.startsWith('zh') ? 0 : 1];
}
async function request(action: string) {
  const reply = (await bridge?.invoke(SystemChannels.MANAGED_CODEX, {
    action,
    version: version.value,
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
      {{ locale.startsWith('zh') ? '仅本机，不适用于 WSL' : 'local only, not WSL' }})
    </summary>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <select v-model="version" aria-label="Codex CLI" :disabled="running || disabled">
        <option>0.177.4</option>
        <option>0.177.3</option>
      </select>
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
