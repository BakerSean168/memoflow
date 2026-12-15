<script setup lang="ts">
import { inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { SystemChannels } from '@memoflow/desktop-contracts';
import { settingUiHost } from '../setting-ui-host';

const docs = {
  claude: 'https://code.claude.com/docs/en/setup#install-claude-code',
  dsh: 'https://github.com/deepseek-ai/deepseek-harness#run-from-npm',
} as const;
const props = defineProps<{ driver: keyof typeof docs; disabled: boolean }>();
const bridge = inject(settingUiHost.DESKTOP_BRIDGE_KEY, undefined);
const { t } = useI18n();
const opening = ref(false);
const failed = ref(false);

async function openInstructions() {
  if (!bridge || props.disabled || opening.value) return;
  opening.value = true;
  failed.value = false;
  try {
    const result = await bridge.invoke(SystemChannels.OPEN_EXTERNAL_URL, {
      url: docs[props.driver],
    });
    failed.value = !result || typeof result !== 'object' || !('ok' in result) || result.ok !== true;
  } catch {
    failed.value = true;
  } finally {
    opening.value = false;
  }
}
</script>

<template>
  <div v-if="bridge" class="space-y-2 px-3 text-xs" data-testid="ai-manual-agent-setup">
    <p class="text-muted-foreground">{{ t('setting.agentInstances.manualCliHint') }}</p>
    <Button
      type="button"
      size="sm"
      variant="outline"
      :disabled="disabled || opening"
      @click="openInstructions"
    >
      {{ t('setting.agentInstances.manualCliDocs') }}
    </Button>
    <p v-if="failed" role="status" class="break-all text-muted-foreground">
      {{ t('setting.agentInstances.manualCliLinkFailed') }} {{ docs[driver] }}
    </p>
  </div>
</template>
