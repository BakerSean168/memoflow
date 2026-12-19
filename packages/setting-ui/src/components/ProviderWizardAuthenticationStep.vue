<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd3219558c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderWizardAuthenticationStep.tsx.
// MemoFlow has no server-side provider auth RPC: built-in providers use the local
// account section, while ACP registry agents simply finish the wizard.
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import type {
  LocalAgentConnection,
  LocalAgentDriver,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { useSettingUiHost } from '../setting-ui-host';
import ProviderSetupSection from './ProviderSetupSection.vue';
import ProviderAuthenticationSection from './ProviderAuthenticationSection.vue';
const settingHost = useSettingUiHost();

const props = withDefaults(
  defineProps<{
    environmentId?: string | undefined;
    environmentLabel?: string | undefined;
    instanceId: string;
    driver?: LocalAgentDriver | undefined;
    provider?: { readonly displayName?: string | undefined } | null | undefined;
    connection?: LocalAgentConnection | null | undefined;
    status?: LocalAgentStatus | undefined;
    enabled?: boolean | undefined;
    busy?: boolean | undefined;
    onFinish?: (() => void) | undefined;
  }>(),
  {
    environmentId: undefined,
    environmentLabel: undefined,
    driver: undefined,
    provider: null,
    connection: null,
    status: undefined,
    enabled: true,
    busy: false,
    onFinish: undefined,
  },
);
const emit = defineEmits<{ finish: [] }>();
const { t } = useI18n();
const { SettingsPropertyRow } = settingHost.components;

const activeDriver = computed<LocalAgentDriver>(
  () => props.driver ?? props.connection?.driver ?? 'custom-acp',
);
const displayName = computed(
  () =>
    props.provider?.displayName ??
    props.connection?.name ??
    (activeDriver.value === 'custom-acp' ? 'ACP Registry' : activeDriver.value),
);
const isAcpRegistry = computed(() => activeDriver.value === 'custom-acp');
const isBuiltInAuth = computed(
  () => activeDriver.value === 'antigravity' && Boolean(props.connection?.id),
);

function finish() {
  props.onFinish?.();
  emit('finish');
}
</script>

<template>
  <div class="min-h-72">
    <ProviderSetupSection
      v-if="isBuiltInAuth && connection"
      :environment-label="environmentLabel"
      :instance-id="instanceId"
      :driver="activeDriver"
      :connection="connection"
      :provider="connection"
      :status="status"
      :enabled="enabled"
      :busy="busy"
      :display-name="displayName"
      include-authentication
      @check="emit('finish')"
    />
    <ProviderAuthenticationSection
      v-else-if="isBuiltInAuth && status"
      :connection="connection"
      :driver="activeDriver"
      :instance-id="instanceId"
      :enabled="enabled"
      :status="status"
      :busy="busy"
    />
    <SettingsPropertyRow
      v-else
      :label="t('setting.ai.account')"
      :description="
        isAcpRegistry
          ? t('setting.agentInstances.providerWizardAuthHint')
          : t('setting.agentInstances.providerWizardNoSignIn')
      "
    />
  </div>
  <footer
    class="flex shrink-0 items-center justify-end gap-2 px-6 py-4"
    data-testid="ai-agent-wizard-footer"
  >
    <Button
      type="button"
      size="sm"
      variant="outline"
      class="h-8"
      :disabled="busy"
      data-testid="ai-provider-wizard-auth-finish"
      @click="finish"
    >
      {{ t('setting.agentInstances.skipForNow') }}
    </Button>
  </footer>
</template>
