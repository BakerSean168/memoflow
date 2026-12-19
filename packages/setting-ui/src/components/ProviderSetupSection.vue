<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderSetupSection.tsx.
// MemoFlow maps runtime installation to its desktop maintenance bridge.
import { computed, inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { SystemChannels } from '@memoflow/desktop-contracts';
import type {
  AgentInstance,
  LocalAgentConnection,
  LocalAgentDriver,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { useSettingUiHost } from '../setting-ui-host';
import ManagedProviderCli from './ManagedProviderCli.vue';
import AntigravityAcpDownload from './AntigravityAcpDownload.vue';
import ProviderAuthenticationSection from './ProviderAuthenticationSection.vue';
const settingHost = useSettingUiHost();

const props = withDefaults(
  defineProps<{
    environmentLabel?: string | undefined;
    instanceId?: string | undefined;
    provider?: AgentInstance | LocalAgentConnection | null | undefined;
    driver?: LocalAgentDriver | undefined;
    binaryPath?: string | undefined;
    enabled?: boolean | undefined;
    readOnly?: boolean | undefined;
    displayName?: string | undefined;
    managedRuntime?: boolean | undefined;
    connection?: LocalAgentConnection | null | undefined;
    status?: LocalAgentStatus | undefined;
    busy?: boolean | undefined;
    draftDirty?: boolean | undefined;
    launchChanged?: boolean | undefined;
    immediate?: boolean | undefined;
    draftDirtyForAuth?: boolean | undefined;
    includeAuthentication?: boolean | undefined;
    showManualSetup?: boolean | undefined;
    configuredPath?: string | undefined;
  }>(),
  {
    environmentLabel: undefined,
    instanceId: undefined,
    provider: null,
    driver: undefined,
    binaryPath: undefined,
    enabled: true,
    readOnly: false,
    displayName: undefined,
    managedRuntime: false,
    connection: null,
    status: undefined,
    busy: false,
    draftDirty: false,
    launchChanged: false,
    immediate: false,
    draftDirtyForAuth: false,
    includeAuthentication: false,
    showManualSetup: false,
    configuredPath: undefined,
  },
);

const emit = defineEmits<{
  enable: [];
  choose: [path: string];
  verified: [status: LocalAgentStatus];
  check: [];
}>();

const { t } = useI18n();
const { SettingsPropertyRow } = settingHost.components;
const bridge = inject(settingHost.DESKTOP_BRIDGE_KEY, undefined);
const managedCli = ref<InstanceType<typeof ManagedProviderCli>>();
const managedSupported = ref(false);

const activeDriver = computed<LocalAgentDriver | undefined>(() => {
  if (props.driver) return props.driver;
  const provider = props.provider;
  return provider ? (provider.driver as LocalAgentDriver) : undefined;
});
const activeName = computed(
  () => props.displayName ?? props.provider?.name ?? activeDriver.value ?? 'Provider',
);
const environment = computed(
  () => props.environmentLabel ?? t('setting.agentInstances.launchWindows'),
);
const managedCliDriver = computed<'codex' | 'opencode' | undefined>(() => {
  if (props.launchChanged) return undefined;
  if (activeDriver.value === 'codex' || activeDriver.value === 'opencode') {
    return activeDriver.value;
  }
  return undefined;
});

const docs = {
  claude: 'https://code.claude.com/docs/en/setup#install-claude-code',
  dsh: 'https://github.com/deepseek-ai/deepseek-harness#run-from-npm',
} as const;
const manualDriver = computed<'claude' | 'dsh' | undefined>(() =>
  activeDriver.value === 'claude' || activeDriver.value === 'dsh' ? activeDriver.value : undefined,
);
const openingDocs = ref(false);
const docsFailed = ref(false);

async function openInstructions() {
  if (!bridge || !manualDriver.value || props.busy || openingDocs.value) return;
  openingDocs.value = true;
  docsFailed.value = false;
  try {
    const result = await bridge.invoke(SystemChannels.OPEN_EXTERNAL_URL, {
      url: docs[manualDriver.value],
    });
    docsFailed.value =
      !result || typeof result !== 'object' || !('ok' in result) || result.ok !== true;
  } catch {
    docsFailed.value = true;
  } finally {
    openingDocs.value = false;
  }
}

function choose(path: string) {
  emit('choose', path);
}

function openManagedRemediation() {
  const host = managedCli.value as unknown as
    | {
        $el?: HTMLElement;
      }
    | undefined;
  const panel = host?.$el?.querySelector('details') ?? host?.$el?.closest('details');
  if (!panel) return false;
  (panel as HTMLDetailsElement).open = true;
  panel.querySelector('summary')?.focus();
  return true;
}

function isManagedSupported(): boolean {
  return managedSupported.value || managedCli.value?.supported === true;
}

defineExpose({ openManagedRemediation, isManagedSupported });
</script>

<template>
  <section
    :aria-label="`${activeName} setup`"
    class="@container/setup min-w-0 divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
  >
    <SettingsPropertyRow label="Environment" description="Device that runs this provider.">
      <div class="flex min-w-0 flex-col gap-2 sm:items-end">
        <span class="text-muted-foreground [overflow-wrap:anywhere]">{{ environment }}</span>
        <Button
          v-if="!enabled && !readOnly"
          size="sm"
          variant="outline"
          class="h-8"
          @click="emit('enable')"
        >
          Enable {{ activeName }}
        </Button>
      </div>
    </SettingsPropertyRow>

    <SettingsPropertyRow :label="'Runtime'" :description="`Install and manage ${activeName}.`">
      <div class="flex w-full min-w-0 flex-col gap-2 sm:items-end">
        <div v-if="managedCliDriver" class="w-full min-w-0">
          <ManagedProviderCli
            ref="managedCli"
            :key="managedCliDriver"
            :driver="managedCliDriver"
            :configured-path="configuredPath"
            :disabled="busy || readOnly"
            :setup-only="immediate"
            @choose="choose"
            @supported="managedSupported = $event"
          />
        </div>
        <AntigravityAcpDownload
          v-if="activeDriver === 'antigravity'"
          :disabled="busy || readOnly"
        />
        <div
          v-if="showManualSetup && manualDriver && bridge"
          class="w-full min-w-0 space-y-2 px-3 text-xs"
          data-testid="ai-manual-agent-setup"
        >
          <p class="text-muted-foreground">{{ t('setting.agentInstances.manualCliHint') }}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            class="h-8"
            :disabled="busy || readOnly || openingDocs"
            @click="openInstructions"
          >
            {{ t('setting.agentInstances.manualCliDocs') }}
          </Button>
          <p v-if="docsFailed" role="status" class="break-all text-muted-foreground">
            {{ t('setting.agentInstances.manualCliLinkFailed') }} {{ docs[manualDriver] }}
          </p>
        </div>
      </div>
    </SettingsPropertyRow>

    <ProviderAuthenticationSection
      v-if="includeAuthentication && provider"
      :connection="connection"
      :driver="activeDriver ?? 'codex'"
      :instance-id="instanceId"
      :enabled="enabled"
      :status="status"
      :draft-dirty="draftDirtyForAuth"
      :launch-changed="launchChanged"
      :busy="busy || readOnly"
      :read-only="readOnly"
      @verified="emit('verified', $event)"
      @check="emit('check')"
    />
  </section>
</template>
