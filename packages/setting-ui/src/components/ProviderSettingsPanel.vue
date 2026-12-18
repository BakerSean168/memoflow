<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderSettingsPanel.tsx + ProviderInstanceCard.tsx
// (detail editor translation for MemoFlow's Agent instance registry).
import { computed, inject, reactive, ref, useId, watch } from 'vue';
import { RefreshCw, Trash2 } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@memoflow/ui-vue-shadcn';
import {
  LocalAgentConnectionInputSchema,
  supportsCustomModels,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  isWslAgentDriver,
  AcpRegistrySettingsSchema,
  type LocalAgentConnection,
  type LocalAgentConnectionInput,
  type CustomModelDefinition,
  type LocalAgentDriver,
  type LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { providerClients, type ProviderClientDefinition } from '@memoflow/ai-client';
import { settingUiHost } from '../setting-ui-host';
import AgentWslLaunchField from './AgentWslLaunchField.vue';
import ProviderSettingsForm from './ProviderSettingsForm.vue';
import ProviderSetupSection from './ProviderSetupSection.vue';
import ProviderAuthenticationSection from './ProviderAuthenticationSection.vue';

const { SettingsPropertyRow, AgentDriverIcon, ProviderModelsSection } = settingUiHost.components;

const props = defineProps<{
  connection: LocalAgentConnection | null;
  identity?: Pick<LocalAgentConnectionInput, 'name' | 'instanceSlug' | 'accentColor'>;
  driver: LocalAgentDriver;
  enabled?: boolean;
  status?: LocalAgentStatus;
  canProbe?: boolean;
  revision?: number;
  busy: boolean;
  error: boolean | string;
}>();
const emit = defineEmits<{
  save: [input: LocalAgentConnectionInput, credential?: string];
  check: [];
  remove: [];
  cancel: [];
  verified: [status: LocalAgentStatus];
  toggle: [enabled: boolean];
}>();

const { t } = useI18n();
const uid = `ai-native-${useId()}`;
const resolveIdentity = settingUiHost.useServerStateIdentityScope();
const local = inject(settingUiHost.AI_LOCAL_AGENT_KEY, undefined);
const visibilityInstanceId = computed(
  () =>
    props.identity?.instanceSlug ??
    props.connection?.instanceSlug ??
    props.connection?.id ??
    props.driver,
);
const names: Readonly<Record<LocalAgentDriver, string>> = {
  codex: 'Codex',
  claude: 'Claude Code',
  pi: 'Pi',
  dsh: 'DSH',
  antigravity: 'Antigravity (AGY)',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  goose: 'Goose',
  'custom-acp': 'Custom ACP Agent',
};

const form = reactive<LocalAgentConnectionInput>({
  driver: props.driver,
  name: '',
  executablePath: '',
  homePath: '',
  enabled: true,
  writeScopes: [],
  nativePermissionMode: 'supervised',
});
const wslDistribution = ref<string>();
const wslDistributions = ref<string[]>([]);
let wslDiscoveryToken = 0;
const showWsl = computed(
  () =>
    isWslAgentDriver(props.driver) &&
    (/Windows/iu.test(globalThis.navigator?.userAgent ?? '') ||
      props.connection?.wslDistribution !== undefined),
);
const isCustomAcp = computed(() => props.driver === 'custom-acp');
const acpSource = ref<'registry' | 'local'>('registry');
const acpRegistryId = ref('');
const acpAuthMethodId = ref('');
const acpArgs = ref('');
const acpCredentialEnv = ref('');
const acpCredential = ref('');

watch(
  () => [props.connection?.id, props.connection?.revision, props.driver, props.enabled],
  () => {
    const current = props.connection;
    wslDistribution.value = current?.wslDistribution;
    acpSource.value = current?.acpLaunch?.source ?? 'registry';
    acpRegistryId.value = current?.acpLaunch?.registryAgentId ?? '';
    acpAuthMethodId.value = current?.acpLaunch?.authMethodId ?? '';
    acpArgs.value = current?.acpLaunch?.args.join(' ') ?? '';
    acpCredentialEnv.value = current?.acpLaunch?.credentialEnvName ?? '';
    acpCredential.value = '';
    Object.assign(form, {
      driver: props.driver,
      name: current?.name ?? props.identity?.name ?? names[props.driver],
      instanceSlug: current?.instanceSlug ?? props.identity?.instanceSlug,
      accentColor: current?.accentColor ?? props.identity?.accentColor,
      executablePath: current?.executablePath ?? LOCAL_AGENT_DEFAULT_EXECUTABLES[props.driver],
      homePath: current?.homePath ?? '',
      enabled: props.enabled ?? current?.enabled ?? true,
      nativePermissionMode: current?.nativePermissionMode ?? 'supervised',
      customModels: current?.customModels?.map((entry) => ({ ...entry })),
      writeScopes: [...(current?.writeScopes ?? ['goals:write', 'tasks:write'])],
    });
  },
  { immediate: true },
);

const draftDirty = computed(() => {
  const connection = props.connection;
  if (!connection) return false;
  return (
    form.executablePath !== connection.executablePath ||
    (form.homePath?.trim() ?? '') !== (connection.homePath ?? '') ||
    wslDistribution.value !== connection.wslDistribution
  );
});
const launchChanged = computed(
  () =>
    wslDistribution.value !== props.connection?.wslDistribution ||
    (wslDistribution.value !== undefined && draftDirty.value),
);
function chooseManagedExecutable(path: string) {
  if (wslDistribution.value === undefined) form.executablePath = path;
}

watch(wslDistribution, async (distribution, previous) => {
  if (
    distribution === undefined ||
    !local?.discoverWsl ||
    (props.driver !== 'codex' && props.driver !== 'dsh')
  ) {
    return;
  }
  const shouldTrigger =
    previous === undefined || (distribution.length > 0 && distribution !== previous);
  if (!shouldTrigger) return;
  const token = ++wslDiscoveryToken;
  try {
    const res = await local.discoverWsl(props.driver, distribution.trim() || undefined);
    if (token !== wslDiscoveryToken || wslDistribution.value === undefined) return;
    wslDistributions.value = res.distributions;
    if (!wslDistribution.value && res.distribution) {
      wslDistribution.value = res.distribution;
    }
    if (
      res.executablePath &&
      (!form.executablePath.trim() ||
        form.executablePath === LOCAL_AGENT_DEFAULT_EXECUTABLES[props.driver])
    ) {
      form.executablePath = res.executablePath;
    }
    if (res.homePath && !form.homePath?.trim()) {
      form.homePath = res.homePath;
    }
  } catch {
    // Fall back to manual input when WSL discovery is unavailable.
  }
});

const models = computed(() =>
  !launchChanged.value && props.status?.status === 'ready' ? props.status.models : [],
);
const account = computed(() =>
  !launchChanged.value && props.enabled !== false && props.status?.status === 'ready'
    ? props.status.account
    : undefined,
);
const executableSource = computed(() =>
  /[\\/]/u.test(props.connection?.executablePath ?? '')
    ? t('setting.agentInstances.configuredPath')
    : t('setting.agentInstances.hostPath'),
);
const discoveryHint = computed(() => {
  if (!form.enabled || draftDirty.value || launchChanged.value) return '';
  const status = props.status;
  if (status?.status === 'not_installed') return t('setting.agentInstances.discoveryMissing');
  if (status?.status === 'ready' && !status.models.length)
    return t('setting.agentInstances.discoveryNoModels');
  if (status?.status !== 'ready' && status?.discoveryIssue === 'no_models')
    return t('setting.agentInstances.discoveryNoModels');
  if (props.driver === 'dsh' && status?.status === 'ready' && !status.account)
    return t('setting.agentInstances.discoveryAuthUnknown');
  return '';
});
const statusLabel = computed(() => {
  if (launchChanged.value) return t('setting.agentInstances.unchecked');
  if (!form.enabled) return t('setting.ai.inactiveProvider');
  if (props.status?.status === 'ready')
    return (
      settingUiHost.getNativeAgentExecutionFailureMessage(props.status.lastExecutionFailure, t) ||
      t('setting.agentInstances.discoveredModels', {
        count: props.status.models.length,
      })
    );
  if (props.driver === 'antigravity') {
    if (props.status?.status === 'login_required')
      return t('setting.agentInstances.antigravityLoginRequired');
    if (props.status?.status === 'not_installed')
      return t('setting.agentInstances.antigravityExecutableMissing');
    if (props.status?.status === 'unavailable')
      return t('setting.agentInstances.antigravityUnavailable');
    return t('setting.agentInstances.unchecked');
  }
  return props.status?.message || t('setting.agentInstances.unchecked');
});

// ProviderSettingsForm projection from MemoFlow native config.
function driverKindForDefinition(driver: LocalAgentDriver): string | undefined {
  if (driver === 'claude') return 'claudeAgent';
  if (driver === 'custom-acp') return 'acpRegistry';
  if (driver === 'codex' || driver === 'pi' || driver === 'opencode' || driver === 'antigravity') {
    return driver;
  }
  return undefined;
}
const providerDefinition = computed<ProviderClientDefinition | undefined>(() => {
  const kind = driverKindForDefinition(props.driver);
  if (kind === 'acpRegistry') {
    return {
      driverKind: 'acpRegistry',
      label: 'ACP Registry',
      settingsSchema: AcpRegistrySettingsSchema,
      hasDefaultInstance: false,
    } as unknown as ProviderClientDefinition;
  }
  return kind ? providerClients.get(kind as never) : undefined;
});
const providerConfig = computed<Record<string, unknown>>(() => {
  if (isCustomAcp.value) {
    return {
      source: acpSource.value,
      agentId: acpRegistryId.value,
      commandPath: form.executablePath ?? '',
      authMethodId: acpAuthMethodId.value,
      commandArgs: acpArgs.value
        .split(/\s+/u)
        .map((value) => value.trim())
        .filter(Boolean),
    };
  }
  return {
    binaryPath: form.executablePath ?? '',
    homePath: form.homePath ?? '',
  };
});
const fieldTestIds = computed(() => {
  const map: Record<string, string> = isCustomAcp.value
    ? {
        source: 'ai-native-acp-source',
        agentId: 'ai-native-acp-registry-id',
        commandPath: 'ai-native-executable',
        authMethodId: 'ai-native-acp-auth-method',
      }
    : {
        binaryPath: 'ai-native-executable',
        homePath: 'ai-native-home',
      };
  return map;
});
function onProviderConfigChange(next: Record<string, unknown> | undefined) {
  if (isCustomAcp.value) {
    const config = next ?? {};
    if (typeof config.source === 'string') {
      acpSource.value = config.source === 'local' ? 'local' : 'registry';
    }
    if (typeof config.agentId === 'string') acpRegistryId.value = config.agentId;
    if (typeof config.commandPath === 'string') form.executablePath = config.commandPath;
    else if (config.commandPath === undefined && config.source !== undefined)
      form.executablePath = '';
    if (typeof config.authMethodId === 'string') acpAuthMethodId.value = config.authMethodId;
    if (Array.isArray(config.commandArgs)) {
      acpArgs.value = config.commandArgs
        .filter((value): value is string => typeof value === 'string')
        .join(' ');
    }
    return;
  }
  const config = next ?? {};
  form.executablePath = typeof config.binaryPath === 'string' ? config.binaryPath : '';
  form.homePath = typeof config.homePath === 'string' ? config.homePath : '';
}

const validated = computed(() =>
  LocalAgentConnectionInputSchema.safeParse({
    ...form,
    homePath: form.homePath?.trim() || undefined,
    wslDistribution: wslDistribution.value,
    writeScopes: wslDistribution.value === undefined ? form.writeScopes : [],
    ...(isCustomAcp.value
      ? {
          acpLaunch: {
            source: acpSource.value,
            ...(acpSource.value === 'registry' && acpRegistryId.value.trim()
              ? { registryAgentId: acpRegistryId.value.trim() }
              : {}),
            ...(acpSource.value === 'registry' && acpAuthMethodId.value.trim()
              ? { authMethodId: acpAuthMethodId.value.trim() }
              : {}),
            args: acpArgs.value
              .split(/\s+/u)
              .map((value) => value.trim())
              .filter(Boolean),
            ...(acpCredentialEnv.value.trim()
              ? { credentialEnvName: acpCredentialEnv.value.trim() }
              : {}),
          },
        }
      : {}),
  }),
);
function save() {
  if (validated.value.success)
    emit(
      'save',
      validated.value.data,
      isCustomAcp.value && acpCredential.value ? acpCredential.value : undefined,
    );
}

const setupSection = ref<InstanceType<typeof ProviderSetupSection>>();
const canShowManagedRemediation = computed(
  () =>
    setupSection.value?.isManagedSupported?.() === true &&
    !!discoveryHint.value &&
    props.status?.status === 'not_installed',
);
function showManagedRemediation() {
  setupSection.value?.openManagedRemediation?.();
}
const managedCliDriver = computed(() => {
  if (launchChanged.value) return undefined;
  if (props.driver === 'codex' || props.driver === 'opencode') return props.driver;
  return undefined;
});
const managedConfiguredPath = computed(() =>
  managedCliDriver.value === 'codex' && !draftDirty.value
    ? props.connection?.executablePath
    : undefined,
);

async function saveCustomModels(next: ReadonlyArray<CustomModelDefinition>): Promise<boolean> {
  if (props.busy) return false;
  const normalized = next.map((entry) => ({
    slug: entry.slug,
    ...(entry.name && entry.name !== entry.slug ? { name: entry.name } : {}),
  }));
  const parsed = LocalAgentConnectionInputSchema.safeParse({
    ...(validated.value.success ? validated.value.data : {}),
    customModels: normalized,
  });
  if (!parsed.success) return false;
  form.customModels = normalized;
  return true;
}
</script>

<template>
  <form
    data-testid="ai-provider-detail"
    class="min-w-0 space-y-6 p-1 sm:p-2"
    @submit.prevent="save"
  >
    <header class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2">
      <div class="flex min-w-0 flex-1 basis-40 items-center gap-3">
        <AgentDriverIcon
          :driver="driver"
          class="size-5"
          :style="{ color: identity?.accentColor }"
        />
        <div class="min-w-0">
          <h3 class="truncate text-base font-semibold">
            {{ connection?.name ?? identity?.name ?? names[driver] }}
          </h3>
          <code
            v-if="connection && !launchChanged"
            class="block truncate text-xs text-muted-foreground"
            :title="connection.executablePath"
            data-testid="ai-provider-command"
            >{{ connection.executablePath }}</code
          >
          <div
            v-if="connection && !launchChanged"
            class="truncate text-xs text-muted-foreground"
            :title="status?.resolvedExecutablePath"
            data-testid="ai-provider-discovery-source"
          >
            {{ executableSource
            }}<span v-if="!draftDirty && status?.resolvedExecutablePath"
              >: {{ status.resolvedExecutablePath }}</span
            >
          </div>
          <p
            v-if="discoveryHint"
            class="text-xs text-muted-foreground"
            data-testid="ai-provider-discovery-hint"
          >
            {{ discoveryHint }}
          </p>
          <Button
            v-if="canShowManagedRemediation"
            type="button"
            size="sm"
            variant="link"
            class="h-auto p-0 text-xs"
            data-testid="ai-provider-managed-remediation"
            :disabled="busy"
            @click="showManagedRemediation"
            >{{ t('setting.agentInstances.managedCliRemediation') }}</Button
          >
          <div class="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span
              class="min-w-0 truncate whitespace-nowrap"
              role="status"
              :title="statusLabel"
              data-testid="ai-provider-status"
              >{{ statusLabel }}</span
            >
          </div>
        </div>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-1.5">
        <span
          v-if="!draftDirty && !launchChanged && status?.version"
          class="max-w-24 shrink-0 truncate font-mono text-xs text-muted-foreground"
          data-testid="ai-provider-runtime-version"
          >v{{ status.version.replace(/^v/, '') }}</span
        >
        <Button
          v-if="connection || canProbe"
          type="button"
          variant="ghost"
          size="icon"
          class="size-7"
          :disabled="busy || !enabled || draftDirty || launchChanged"
          :aria-label="t('aiAssistant.local.check')"
          :title="t('aiAssistant.local.check')"
          data-testid="ai-provider-check-status"
          @click="emit('check')"
          ><RefreshCw class="size-3.5"
        /></Button>
        <Button
          v-if="revision ? revision > 0 : Boolean(connection)"
          type="button"
          variant="ghost"
          size="icon"
          class="size-7 shrink-0 rounded-md text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
          :disabled="busy"
          :aria-label="t('setting.ai.deleteProvider')"
          :title="t('setting.ai.deleteProvider')"
          data-testid="ai-agent-delete"
          @click="emit('remove')"
          ><Trash2 class="size-3.5"
        /></Button>
      </div>
    </header>

    <div class="border-t border-border pt-5">
      <SettingsPropertyRow
        :label="t('setting.ai.displayName')"
        :description="t('setting.agentInstances.nameHint')"
        :html-for="`${uid}-name`"
        ><Input
          :id="`${uid}-name`"
          v-model="form.name"
          data-testid="ai-native-name"
          required
          :maxlength="120"
          :disabled="busy"
          class="h-8 rounded-lg text-sm"
      /></SettingsPropertyRow>
      <SettingsPropertyRow
        :label="t('setting.agentInstances.instanceId')"
        :description="t('setting.agentInstances.idReadonlyHint')"
        :html-for="`${uid}-id`"
        ><Input
          :id="`${uid}-id`"
          :model-value="identity?.instanceSlug ?? connection?.instanceSlug ?? connection?.id ?? ''"
          data-testid="ai-native-id"
          readonly
          class="h-8 rounded-lg text-xs text-muted-foreground"
      /></SettingsPropertyRow>
    </div>

    <ProviderAuthenticationSection
      :connection="connection"
      :driver="driver"
      :instance-id="visibilityInstanceId"
      :enabled="form.enabled"
      :status="status"
      :account="account"
      :draft-dirty="draftDirty"
      :launch-changed="launchChanged"
      :busy="busy"
      @verified="emit('verified', $event)"
      @check="emit('check')"
    />

    <section class="space-y-3">
      <h4 class="px-3 text-xs font-medium text-muted-foreground">
        {{ t('aiAssistant.local.runtime') }}
      </h4>
      <div class="border-t border-border pt-5">
        <AgentWslLaunchField
          v-if="showWsl"
          v-model="wslDistribution"
          :busy="busy"
          :distributions="wslDistributions"
        />
        <template v-if="providerDefinition && !isCustomAcp">
          <ProviderSettingsForm
            :definition="providerDefinition"
            :value="providerConfig"
            :id-prefix="uid"
            variant="settings"
            :field-keys="['binaryPath', 'homePath']"
            :field-test-ids="fieldTestIds"
            :on-change="onProviderConfigChange"
          />
        </template>
        <template v-else-if="isCustomAcp && providerDefinition">
          <ProviderSettingsForm
            :definition="providerDefinition"
            :value="providerConfig"
            :id-prefix="`${uid}-acp`"
            variant="settings"
            :field-test-ids="fieldTestIds"
            :on-change="onProviderConfigChange"
          />
          <SettingsPropertyRow
            :label="t('setting.agentInstances.acpCredentialEnv')"
            :description="t('setting.agentInstances.acpCredentialEnvHint')"
            :html-for="`${uid}-acp-env`"
            ><Input
              :id="`${uid}-acp-env`"
              v-model="acpCredentialEnv"
              data-testid="ai-native-acp-credential-env"
              placeholder="MY_AGENT_API_KEY"
              :disabled="busy"
              class="h-8 rounded-lg text-xs"
          /></SettingsPropertyRow>
          <SettingsPropertyRow
            :label="t('setting.agentInstances.acpCredential')"
            :description="t('setting.agentInstances.acpCredentialHint')"
            :html-for="`${uid}-acp-secret`"
            ><Input
              :id="`${uid}-acp-secret`"
              v-model="acpCredential"
              data-testid="ai-native-acp-credential"
              type="password"
              autocomplete="off"
              :disabled="busy || !acpCredentialEnv.trim()"
              class="h-8 rounded-lg text-xs"
          /></SettingsPropertyRow>
        </template>
        <template v-else>
          <SettingsPropertyRow
            :label="t('aiAssistant.local.executable')"
            :description="
              t(
                driver === 'antigravity'
                  ? 'setting.agentInstances.antigravityBinaryHint'
                  : wslDistribution !== undefined
                    ? 'setting.agentInstances.wslBinaryHint'
                    : 'setting.agentInstances.binaryHint',
              )
            "
            :html-for="`${uid}-executable`"
            ><Input
              :id="`${uid}-executable`"
              v-model="form.executablePath"
              data-testid="ai-native-executable"
              required
              :maxlength="4096"
              :disabled="busy"
              class="h-8 rounded-lg text-xs"
          /></SettingsPropertyRow>
          <SettingsPropertyRow
            :label="t('aiAssistant.local.home')"
            :description="
              t(
                driver === 'antigravity'
                  ? 'setting.agentInstances.antigravityHomeHint'
                  : wslDistribution !== undefined
                    ? 'setting.agentInstances.wslHomeHint'
                    : 'setting.agentInstances.homeHint',
              )
            "
            :html-for="`${uid}-home`"
            ><Input
              :id="`${uid}-home`"
              v-model="form.homePath"
              data-testid="ai-native-home"
              :maxlength="4096"
              :disabled="busy"
              class="h-8 rounded-lg text-xs"
          /></SettingsPropertyRow>
        </template>
        <ProviderSetupSection
          ref="setupSection"
          :driver="driver"
          :connection="connection"
          :provider="connection"
          :display-name="names[driver]"
          :enabled="form.enabled"
          :busy="busy"
          :configured-path="managedConfiguredPath"
          :draft-dirty="draftDirty"
          :launch-changed="launchChanged"
          show-manual-setup
          @choose="chooseManagedExecutable"
        />
      </div>
    </section>

    <section class="space-y-3 border-t border-border pt-5">
      <h4 class="text-sm font-medium">{{ t('setting.permissions.native') }}</h4>
      <p class="text-xs text-muted-foreground">
        {{ t('setting.permissions.nativeHint') }}
      </p>
      <Select v-model="form.nativePermissionMode" :disabled="busy">
        <SelectTrigger class="w-full" data-testid="ai-agent-native-permission">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="supervised">
            {{ t('setting.permissions.nativeConfirm') }}
          </SelectItem>
          <SelectItem value="auto-approve">
            {{ t('setting.permissions.nativeAuto') }}
          </SelectItem>
        </SelectContent>
      </Select>
    </section>

    <section class="space-y-3">
      <div class="flex items-center justify-between px-3">
        <h4 class="text-xs font-medium text-muted-foreground">
          {{ t('setting.agentInstances.models') }}
        </h4>
        <Button
          v-if="connection || canProbe"
          type="button"
          variant="ghost"
          size="sm"
          class="h-6 px-1 text-xs"
          :disabled="busy || !form.enabled || launchChanged"
          @click="emit('check')"
          ><RefreshCw class="mr-1.5 size-3" />{{ t('setting.ai.refreshModels') }}</Button
        >
      </div>
      <ProviderModelsSection
        :identity="resolveIdentity()"
        :instance-id="visibilityInstanceId"
        :connection-id="connection?.id"
        :context="status?.status === 'ready' ? status.modelVisibilityContext : undefined"
        :models="models"
        :driver-kind="driver === 'custom-acp' ? 'acpRegistry' : driver"
        :custom-models="form.customModels ?? []"
        :can-manage-custom-models="supportsCustomModels(driver)"
        :has-custom-models="Boolean(form.customModels?.length)"
        :disabled="busy || enabled === false || launchChanged"
        :on-change-custom-models="saveCustomModels"
      />
    </section>

    <p v-if="!validated.success" role="alert" class="px-3 text-xs text-destructive">
      {{ t('setting.agentInstances.configInvalid') }}
    </p>
    <p
      v-if="error"
      role="alert"
      class="min-w-0 truncate whitespace-nowrap px-3 text-xs leading-5 text-muted-foreground"
      :title="typeof error === 'string' ? error : t('aiAssistant.local.actionFailed')"
    >
      {{ typeof error === 'string' ? error : t('aiAssistant.local.actionFailed') }}
    </p>
    <footer
      class="sticky bottom-0 z-10 flex items-center justify-end gap-3 border-t border-border/60 bg-background/95 px-3 py-3 backdrop-blur"
    >
      <div class="flex gap-2">
        <Button
          type="submit"
          size="sm"
          :disabled="busy || !validated.success"
          data-testid="ai-native-save"
          >{{ t('setting.ai.saveConfiguration') }}</Button
        >
      </div>
    </footer>
  </form>
</template>
