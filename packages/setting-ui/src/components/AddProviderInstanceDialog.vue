<script setup lang="ts">
// One creation dialog for Settings and the chat picker, as in T3's
// ComposerAddProviderDialog.tsx and AddProviderInstanceDialog.tsx (e783df705).
import { inject, onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { LocalAgentConnectionInput } from '@memoflow/ai-contracts';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { settingUiHost } from '../setting-ui-host';
import AgentInstanceWizard from './AgentInstanceWizard.vue';

defineProps<{ existingSlugs: string[] }>();
const emit = defineEmits<{ close: []; created: [instanceId: string] }>();
const registry = inject(settingUiHost.AI_AGENT_REGISTRY_KEY, undefined);
const local = inject(settingUiHost.AI_LOCAL_AGENT_KEY, undefined);
const ai = settingUiHost.useAiFacade();
const scope = useSettingIdentityScope();
const { t } = useI18n();
const busy = ref(false);
const failure = ref('');
let active = true;
function close() {
  active = false;
  emit('close');
}
watch(scope, close, { flush: 'sync' });
onBeforeUnmount(() => {
  active = false;
});

async function createNative(input: LocalAgentConnectionInput, credential?: string) {
  if (!active || busy.value || !local || !registry || !input.instanceSlug) return;
  busy.value = true;
  failure.value = '';
  try {
    await registry.execute({
      action: 'create',
      instance: {
        instanceId: input.instanceSlug,
        driver: input.driver,
        name: input.name,
        accentColor: input.accentColor ?? '#6469da',
        enabled: input.enabled,
        nativeConfig: {
          executablePath: input.executablePath,
          homePath: input.homePath,
          ...(input.wslDistribution ? { wslDistribution: input.wslDistribution } : {}),
          writeScopes: input.writeScopes,
          ...(input.customModels ? { customModels: input.customModels } : {}),
          nativePermissionMode: input.nativePermissionMode,
          ...(input.acpLaunch ? { acpLaunch: input.acpLaunch } : {}),
        },
      },
      // Write-only: the host vaults it and persists only the opaque handle.
      ...(credential ? { credentialValue: credential } : {}),
    });
    if (!active) return;
    ai.invalidateConfiguration();
    emit('created', input.instanceSlug);
    close();
  } catch (error) {
    if (active)
      failure.value = settingUiHost.getAIErrorMessage(
        error,
        t,
        'setting.agentInstances.instanceSaveError',
      );
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <AgentInstanceWizard
    :open="true"
    :native="Boolean(local)"
    :existing-slugs="existingSlugs"
    :busy="busy"
    :error="failure || false"
    @close="close"
    @save-local="createNative"
  />
</template>
