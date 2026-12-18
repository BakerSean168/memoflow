<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/AddProviderInstanceDialog.tsx,
// AddProviderInstanceWizardSteps.tsx and ProviderWizardAuthenticationStep.tsx.
// Maps the provider-instance wizard onto MemoFlow's Agent registry and local Agent port.
import { computed, inject, onBeforeUnmount, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, ChevronDown, ChevronRight, X } from '@lucide/vue';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
} from '@memoflow/ui-vue-shadcn';
import {
  AcpRegistrySettingsSchema,
  AgentInstanceSlugSchema,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  LocalAgentConnectionInputSchema,
  isWslAgentDriver,
  type AgentDriverKind,
  type LiveAcpRegistryAgent,
  type LocalAgentConnectionInput,
} from '@memoflow/ai-contracts';
import { providerClients } from '@memoflow/ai-client';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';
import { settingUiHost } from '../setting-ui-host';
import AddProviderInstanceWizardSteps from './AddProviderInstanceWizardSteps.vue';
import ProviderWizardAuthenticationStep from './ProviderWizardAuthenticationStep.vue';
import ProviderSettingsForm from './ProviderSettingsForm.vue';
import AgentWslLaunchField from './AgentWslLaunchField.vue';
import AcpCatalogPicker from './AcpCatalogPicker.vue';
import AnimatedHeight from './AnimatedHeight.vue';
import ManagedProviderCli from './ManagedProviderCli.vue';
import AntigravityAcpDownload from './AntigravityAcpDownload.vue';
import {
  ADD_PROVIDER_WIZARD_STEPS,
  ACP_REGISTRY_WIZARD_STEPS,
  LOCAL_ACP_WIZARD_STEPS,
  resolveAcpRegistryWizardNavigation,
  resolveWizardNavigation,
  updateProviderIdentityDraft,
  type ProviderIdentityDraft,
  type WizardNavigation,
} from './add-provider-instance-dialog.logic';

const props = defineProps<{ existingSlugs: string[] }>();
const emit = defineEmits<{ close: []; created: [instanceId: string] }>();

const { t } = useI18n();
const registry = inject(settingUiHost.AI_AGENT_REGISTRY_KEY, undefined);
const local = inject(settingUiHost.AI_LOCAL_AGENT_KEY, undefined);
const ai = settingUiHost.useAiFacade();
const scope = useSettingIdentityScope();
const { SettingsPropertyRow, AgentDriverIcon } = settingUiHost.components;
const uid = `agent-add-${useId()}`;

interface DriverOption {
  readonly id: AgentDriverKind;
  readonly label: string;
  readonly featured: boolean;
}
const DRIVER_OPTIONS: readonly DriverOption[] = [
  { id: 'codex', label: 'Codex', featured: true },
  { id: 'claude', label: 'Claude Code', featured: true },
  { id: 'opencode', label: 'OpenCode', featured: true },
  { id: 'antigravity', label: 'Antigravity (AGY)', featured: true },
  { id: 'pi', label: 'Pi', featured: true },
  { id: 'dsh', label: 'DSH', featured: true },
  { id: 'gemini', label: 'Gemini CLI', featured: false },
  { id: 'goose', label: 'Goose', featured: false },
];
const FEATURED_OPTIONS = DRIVER_OPTIONS.filter((option) => option.featured);
const MORE_OPTIONS = DRIVER_OPTIONS.filter((option) => !option.featured);
const palette = ['#6469da', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#ec4899'];
const DEFAULT_WRITE_SCOPES: LocalAgentConnectionInput['writeScopes'] = [
  'goals:write',
  'tasks:write',
  'routines:write',
  'notifications:write',
  'schedules:write',
  'relations:write',
  'knowledge:write',
];
const ACP_DEFINITION = {
  driverKind: 'acpRegistry' as const,
  label: 'ACP Registry',
  settingsSchema: AcpRegistrySettingsSchema,
  hasDefaultInstance: false,
};

function providerDefinitionFor(driver: AgentDriverKind) {
  if (driver === 'custom-acp') return ACP_DEFINITION;
  const kind = driver === 'claude' ? 'claudeAgent' : driver;
  if (kind === 'codex' || kind === 'claudeAgent' || kind === 'pi' || kind === 'opencode') {
    return providerClients.get(kind as never);
  }
  return undefined;
}
function defaultConfigFor(driver: AgentDriverKind): Record<string, unknown> {
  if (driver === 'custom-acp') {
    return { source: 'registry', agentId: '', commandPath: '', authMethodId: '', commandArgs: [] };
  }
  return {
    binaryPath: LOCAL_AGENT_DEFAULT_EXECUTABLES[driver],
    homePath: '',
  };
}

const active = ref(true);
const wizardStep = ref(0);
const showMoreProviders = ref(false);
const driver = ref<AgentDriverKind>('codex');
const identityByDriver = ref<Record<string, ProviderIdentityDraft>>({});
const selectedAcp = ref<LiveAcpRegistryAgent | null>(null);
const isManualAcpConfiguration = ref(false);
const configByDriver = ref<Record<string, Record<string, unknown>>>({});
const wslDistribution = ref<string>();
const wslDistributions = ref<string[]>([]);
const acpCredential = ref('');
const hasAttemptedSubmit = ref(false);
const isSaving = ref(false);
const failure = ref('');
const createdInstanceId = ref<string | null>(null);
const createdDriver = ref<AgentDriverKind>('codex');
const setupCli = ref<InstanceType<typeof ManagedProviderCli>>();
const managedPath = ref('');
let wslDiscoveryToken = 0;

const currentOption = computed(
  () => DRIVER_OPTIONS.find((option) => option.id === driver.value) ?? DRIVER_OPTIONS[0]!,
);
const isAcpRegistry = computed(() => driver.value === 'custom-acp');
const configDraft = computed<Record<string, unknown>>(
  () => configByDriver.value[driver.value] ?? defaultConfigFor(driver.value),
);
const isLocalAcp = computed(
  () =>
    isAcpRegistry.value && isManualAcpConfiguration.value && configDraft.value.source === 'local',
);
const providerDefinition = computed(() => providerDefinitionFor(driver.value));
const defaultIdentity = computed<ProviderIdentityDraft>(() => ({
  label: currentOption.value.label,
  accentColor: '',
  instanceIdOverride: null,
}));
const identityDraft = computed<ProviderIdentityDraft>(
  () => identityByDriver.value[driver.value] ?? defaultIdentity.value,
);
const label = computed(() => identityDraft.value.label);
const accentColor = computed(() => identityDraft.value.accentColor);
const previewLabel = computed(() => label.value.trim() || `${currentOption.value.label} Workspace`);

function slugifyLabel(value: string): string {
  const base =
    value
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'agent';
  return base.slice(0, 64).replace(/-+$/gu, '') || 'agent';
}
function defaultSlug(value: string): string {
  const base = slugifyLabel(value);
  let candidate: string = base;
  for (let n = 2; props.existingSlugs.includes(candidate); n++) {
    const suffix = `-${n}`;
    candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return candidate;
}
const instanceId = computed(() => {
  const override = identityDraft.value.instanceIdOverride;
  if (override !== null) return override;
  if (isAcpRegistry.value) {
    const agentId =
      typeof configDraft.value.agentId === 'string' ? configDraft.value.agentId.trim() : '';
    if (selectedAcp.value) return defaultSlug(selectedAcp.value.id);
    if (isLocalAcp.value) return defaultSlug('local-acp');
    if (agentId) return defaultSlug(agentId);
    return defaultSlug('custom-acp');
  }
  const optionLabel = currentOption.value.label;
  if (label.value.trim() === optionLabel) return defaultSlug(driver.value);
  return label.value.trim() ? defaultSlug(label.value) : defaultSlug(driver.value);
});
const instanceIdError = computed(() => {
  const id = instanceId.value;
  if (id.length === 0) return 'Instance ID is required.';
  if (id.length > 64) return 'Instance ID must be 64 characters or fewer.';
  if (!AgentInstanceSlugSchema.safeParse(id).success) {
    return "Instance ID must start with a letter and use lowercase letters, digits, or '-'.";
  }
  if (props.existingSlugs.includes(id)) return `An instance named '${id}' already exists.`;
  return null;
});
const validLabel = computed(
  () => label.value.trim().length > 0 && label.value.trim().length <= 120,
);
const validIdentity = computed(() => validLabel.value && instanceIdError.value === null);
const showInstanceIdError = computed(
  () => hasAttemptedSubmit.value && instanceIdError.value !== null,
);

const acpSelectionError = computed<string | null>(() => {
  if (!isAcpRegistry.value) return null;
  const commandPath =
    typeof configDraft.value.commandPath === 'string' ? configDraft.value.commandPath.trim() : '';
  const agentId =
    typeof configDraft.value.agentId === 'string' ? configDraft.value.agentId.trim() : '';
  if (isLocalAcp.value) return commandPath.length > 0 ? null : 'Executable is required.';
  if (selectedAcp.value !== null || (isManualAcpConfiguration.value && agentId.length > 0))
    return null;
  return 'Select an ACP or configure one manually.';
});

const wizardSteps = computed(() =>
  isAcpRegistry.value
    ? isLocalAcp.value
      ? LOCAL_ACP_WIZARD_STEPS
      : ACP_REGISTRY_WIZARD_STEPS
    : ADD_PROVIDER_WIZARD_STEPS,
);
const wizardStepSummaries = computed(() => {
  if (isAcpRegistry.value) {
    const agentId =
      typeof configDraft.value.agentId === 'string' ? configDraft.value.agentId.trim() : '';
    return [
      isLocalAcp.value ? 'Local ACP command' : (selectedAcp.value?.name ?? (agentId || null)),
      previewLabel.value,
      null,
    ] as const;
  }
  return [currentOption.value.label, previewLabel.value, null] as const;
});

function setConfigDraft(config: Record<string, unknown> | undefined) {
  const key = driver.value;
  const next = { ...configByDriver.value };
  if (config === undefined || Object.keys(config).length === 0) delete next[key];
  else next[key] = config;
  configByDriver.value = next;
}
function setConfigField(field: string, value: unknown) {
  setConfigDraft({ ...configDraft.value, [field]: value });
}
function setIdentityDraft(update: Partial<ProviderIdentityDraft>) {
  identityByDriver.value = updateProviderIdentityDraft(
    identityByDriver.value,
    driver.value,
    update,
  );
}
function selectDriver(value: AgentDriverKind) {
  if (driver.value === value) return;
  driver.value = value;
  isManualAcpConfiguration.value = false;
  selectedAcp.value = null;
  hasAttemptedSubmit.value = false;
  if (!identityByDriver.value[value]) {
    identityByDriver.value = {
      ...identityByDriver.value,
      [value]: {
        label: DRIVER_OPTIONS.find((option) => option.id === value)?.label ?? value,
        accentColor: '',
        instanceIdOverride: null,
      },
    };
  }
  if (!configByDriver.value[value]) setConfigDraft(defaultConfigFor(value));
}

const showWsl = computed(
  () => isWslAgentDriver(driver.value) && /Windows/iu.test(globalThis.navigator?.userAgent ?? ''),
);
const isCustomAcp = computed(() => driver.value === 'custom-acp');
const managedCliDriver = computed<'codex' | 'opencode' | undefined>(() => {
  if (!local || wslDistribution.value !== undefined) return undefined;
  return driver.value === 'codex' || driver.value === 'opencode' ? driver.value : undefined;
});
const showManagedCli = computed(() => Boolean(managedCliDriver.value));
const showAntigravityDownload = computed(() => driver.value === 'antigravity');
const showExplicitPaths = computed(
  () =>
    driver.value === 'antigravity' ||
    driver.value === 'dsh' ||
    driver.value === 'gemini' ||
    driver.value === 'goose',
);

watch(wslDistribution, async (distribution, previous) => {
  if (
    distribution !== undefined &&
    managedPath.value &&
    configDraft.value.binaryPath === managedPath.value
  ) {
    setConfigField('binaryPath', '');
  }
  managedPath.value = '';
  if (
    distribution === undefined ||
    !local?.discoverWsl ||
    (driver.value !== 'codex' && driver.value !== 'dsh')
  ) {
    return;
  }
  const shouldTrigger =
    previous === undefined || (distribution.length > 0 && distribution !== previous);
  if (!shouldTrigger) return;
  const token = ++wslDiscoveryToken;
  try {
    const res = await local.discoverWsl(driver.value, distribution.trim() || undefined);
    if (token !== wslDiscoveryToken || wslDistribution.value === undefined) return;
    wslDistributions.value = res.distributions;
    if (!wslDistribution.value && res.distribution) {
      wslDistribution.value = res.distribution;
    }
    if (
      res.executablePath &&
      (!String(configDraft.value.binaryPath ?? '').trim() ||
        configDraft.value.binaryPath === LOCAL_AGENT_DEFAULT_EXECUTABLES[driver.value])
    ) {
      setConfigField('binaryPath', res.executablePath);
    }
    if (res.homePath && !String(configDraft.value.homePath ?? '').trim()) {
      setConfigField('homePath', res.homePath);
    }
  } catch {
    // Fall back to manual input when WSL discovery is unavailable.
  }
});

function chooseManagedPath(path: string) {
  if (!active.value || isSaving.value || wslDistribution.value !== undefined) return;
  managedPath.value = path;
  setConfigField('binaryPath', path);
}

const nativeInput = computed(() =>
  LocalAgentConnectionInputSchema.safeParse({
    driver: driver.value,
    name: label.value.trim(),
    instanceSlug: instanceId.value.trim(),
    accentColor: accentColor.value || '#6469da',
    executablePath: (() => {
      if (isAcpRegistry.value) {
        const value = configDraft.value.commandPath;
        return typeof value === 'string' ? value.trim() : '';
      }
      const value = configDraft.value.binaryPath;
      return (
        (typeof value === 'string' ? value.trim() : '') ||
        LOCAL_AGENT_DEFAULT_EXECUTABLES[driver.value]
      );
    })(),
    homePath:
      typeof configDraft.value.homePath === 'string' && configDraft.value.homePath.trim()
        ? configDraft.value.homePath.trim()
        : undefined,
    wslDistribution: wslDistribution.value,
    enabled: true,
    writeScopes: wslDistribution.value !== undefined ? [] : DEFAULT_WRITE_SCOPES,
    ...(isAcpRegistry.value
      ? {
          acpLaunch: {
            source: configDraft.value.source === 'local' ? 'local' : 'registry',
            ...(configDraft.value.source !== 'local' &&
            typeof configDraft.value.agentId === 'string' &&
            configDraft.value.agentId.trim()
              ? { registryAgentId: configDraft.value.agentId.trim() }
              : {}),
            ...(configDraft.value.source !== 'local' &&
            typeof configDraft.value.authMethodId === 'string' &&
            configDraft.value.authMethodId.trim()
              ? { authMethodId: configDraft.value.authMethodId.trim() }
              : {}),
            args: Array.isArray(configDraft.value.commandArgs)
              ? configDraft.value.commandArgs
                  .filter((value): value is string => typeof value === 'string')
                  .map((value) => value.trim())
                  .filter(Boolean)
              : [],
            ...(typeof configDraft.value.credentialEnvName === 'string' &&
            configDraft.value.credentialEnvName.trim()
              ? { credentialEnvName: configDraft.value.credentialEnvName.trim() }
              : {}),
          },
        }
      : {}),
  }),
);

const fieldTestIds = computed(() => {
  const map: Record<string, string> = isAcpRegistry.value
    ? {
        source: 'ai-instance-acp-source',
        agentId: 'ai-instance-acp-registry-id',
        commandPath: 'ai-instance-executable',
        authMethodId: 'ai-instance-acp-auth-method',
      }
    : {
        binaryPath: 'ai-instance-executable',
        homePath: 'ai-instance-home',
      };
  return map;
});

function applyWizardNavigation(navigation: WizardNavigation) {
  if (isSaving.value || createdInstanceId.value) return;
  if (navigation.kind === 'blocked') hasAttemptedSubmit.value = true;
  if (
    isAcpRegistry.value &&
    !isLocalAcp.value &&
    navigation.kind === 'navigate' &&
    navigation.step === 2
  ) {
    void handleSave();
    return;
  }
  wizardStep.value = navigation.step;
}
function navigateToStep(requestedStep: number) {
  if (isAcpRegistry.value) {
    if (isLocalAcp.value) {
      applyWizardNavigation(
        resolveWizardNavigation(wizardStep.value, requestedStep, LOCAL_ACP_WIZARD_STEPS.length, {
          instanceIdError: instanceIdError.value,
          prerequisite: { step: 0, error: acpSelectionError.value },
        }),
      );
    } else {
      applyWizardNavigation(
        resolveAcpRegistryWizardNavigation(wizardStep.value, requestedStep, {
          instanceIdError: instanceIdError.value,
          selectionError: acpSelectionError.value,
        }),
      );
    }
    return;
  }
  applyWizardNavigation(
    resolveWizardNavigation(wizardStep.value, requestedStep, ADD_PROVIDER_WIZARD_STEPS.length, {
      instanceIdError: instanceIdError.value,
    }),
  );
}

function handleAcpPrepared(agent: LiveAcpRegistryAgent) {
  if (!active.value || isSaving.value) return;
  driver.value = 'custom-acp';
  selectedAcp.value = agent;
  isManualAcpConfiguration.value = false;
  identityByDriver.value = updateProviderIdentityDraft(identityByDriver.value, 'custom-acp', {
    label: agent.name,
    instanceIdOverride: defaultSlug(agent.id),
  });
  configByDriver.value = {
    ...configByDriver.value,
    'custom-acp': {
      source: 'registry',
      agentId: agent.id,
      commandPath: agent.command ?? '',
      authMethodId: '',
      commandArgs: [...(agent.args ?? [])],
    },
  };
  hasAttemptedSubmit.value = false;
  wizardStep.value = 1;
}
function handleManualAcpConfiguration() {
  if (!active.value || isSaving.value) return;
  driver.value = 'custom-acp';
  selectedAcp.value = null;
  isManualAcpConfiguration.value = true;
  const next = { ...configByDriver.value };
  delete next['custom-acp'];
  configByDriver.value = next;
  identityByDriver.value = updateProviderIdentityDraft(identityByDriver.value, 'custom-acp', {
    label: '',
    instanceIdOverride: null,
  });
  hasAttemptedSubmit.value = false;
}
function handleLocalAcpConfiguration() {
  if (!active.value || isSaving.value) return;
  driver.value = 'custom-acp';
  selectedAcp.value = null;
  isManualAcpConfiguration.value = true;
  configByDriver.value = {
    ...configByDriver.value,
    'custom-acp': { source: 'local', commandPath: '', commandArgs: [] },
  };
  identityByDriver.value = updateProviderIdentityDraft(identityByDriver.value, 'custom-acp', {
    label: 'Local ACP',
    instanceIdOverride: null,
  });
  acpCredential.value = '';
  hasAttemptedSubmit.value = false;
}

function close() {
  active.value = false;
  emit('close');
}
watch(scope, close, { flush: 'sync' });
onBeforeUnmount(() => {
  active.value = false;
});

async function handleSave(options: { signIn?: boolean } = {}) {
  if (!active.value || isSaving.value || createdInstanceId.value || !registry) return;
  hasAttemptedSubmit.value = true;
  if (
    instanceIdError.value !== null ||
    (isAcpRegistry.value && acpSelectionError.value !== null) ||
    !validIdentity.value ||
    !nativeInput.value.success
  ) {
    return;
  }
  const input = nativeInput.value.data;
  isSaving.value = true;
  failure.value = '';
  try {
    const instanceIdValue = input.instanceSlug!;
    await registry.execute({
      action: 'create',
      instance: {
        instanceId: instanceIdValue,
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
      ...(input.driver === 'custom-acp' && acpCredential.value
        ? { credentialValue: acpCredential.value }
        : {}),
    });
    if (!active.value) return;
    ai.invalidateConfiguration();
    emit('created', instanceIdValue);
    if (options.signIn || (isAcpRegistry.value && !isLocalAcp.value)) {
      createdInstanceId.value = instanceIdValue;
      createdDriver.value = input.driver;
      wizardStep.value = 2;
      isSaving.value = false;
      return;
    }
    close();
  } catch (error) {
    if (active.value) {
      failure.value = settingUiHost.getAIErrorMessage(
        error,
        t,
        'setting.agentInstances.instanceSaveError',
      );
    }
  } finally {
    isSaving.value = false;
  }
}

function handleIdentityKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.key !== 'Enter' || event.repeat || event.isComposing) return;
  if (event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return;
  event.preventDefault();
  if (isAcpRegistry.value) void handleSave();
  else navigateToStep(wizardStep.value + 1);
}

// Seed the initial config once the dialog opens.
if (!configByDriver.value['codex']) {
  configByDriver.value = { codex: defaultConfigFor('codex') };
}
</script>

<template>
  <Dialog :open="true" @update:open="!$event && !isSaving && close()">
    <DialogContent
      data-testid="ai-agent-wizard"
      class="flex max-h-[min(90dvh,46rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-background p-0 outline-none ring-0 transition-[max-width] duration-200 ease-out focus:outline-none focus-visible:outline-none focus-visible:ring-0"
      :class="wizardStep === 2 || isAcpRegistry ? 'max-w-2xl' : 'max-w-xl'"
      @escape-key-down="isSaving && $event.preventDefault()"
    >
      <header class="relative space-y-3 px-6 pb-4 pt-5">
        <div class="pr-8">
          <DialogTitle class="text-lg font-semibold">{{ t('setting.ai.addProvider') }}</DialogTitle>
          <DialogDescription class="mt-1 text-sm text-muted-foreground">{{
            t('setting.agentInstances.wizardDescription')
          }}</DialogDescription>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="absolute right-4 top-3 size-8 text-muted-foreground"
          :disabled="isSaving"
          :aria-label="t('common.close')"
          @click="close"
          ><X class="size-4"
        /></Button>
        <AddProviderInstanceWizardSteps
          :current-step="wizardStep"
          :summaries="wizardStepSummaries"
          :instance-id-error="instanceIdError"
          :steps="wizardSteps"
          :identity-step="1"
          :prerequisite="isAcpRegistry ? { step: 0, error: acpSelectionError } : undefined"
          :disabled="isSaving || createdInstanceId !== null"
          @navigation="applyWizardNavigation"
        />
      </header>

      <template v-if="createdInstanceId">
        <div
          class="min-h-48 min-w-0 flex-1 overflow-y-auto border-y border-[hsl(var(--border-subtle))] bg-muted/10 px-6 py-5"
          data-testid="ai-agent-wizard-body"
        >
          <ProviderWizardAuthenticationStep
            :instance-id="createdInstanceId"
            :driver="createdDriver"
            :environment-label="t('setting.agentInstances.launchWindows')"
            @finish="close"
          />
        </div>
      </template>
      <template v-else>
        <div
          class="min-h-48 min-w-0 flex-1 overflow-y-auto border-y border-[hsl(var(--border-subtle))] bg-muted/10 px-6 py-5"
          data-testid="ai-agent-wizard-body"
        >
          <AnimatedHeight>
            <!-- Step 0: provider -->
            <div v-if="wizardStep === 0" class="space-y-4">
              <div class="space-y-2.5">
                <p class="text-sm font-medium text-foreground">
                  {{ t('setting.agentInstances.agent') }}
                </p>
                <div
                  role="radiogroup"
                  :aria-label="t('setting.agentInstances.agent')"
                  class="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                >
                  <button
                    v-for="option in FEATURED_OPTIONS"
                    :key="option.id"
                    type="button"
                    role="radio"
                    :aria-checked="driver === option.id"
                    :disabled="isSaving"
                    class="relative flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                    :class="
                      driver === option.id
                        ? 'bg-primary/8 font-medium text-foreground ring-2 ring-inset ring-primary hover:bg-primary/8'
                        : 'bg-card'
                    "
                    :data-testid="`ai-provider-catalog-${option.id}`"
                    @click="selectDriver(option.id)"
                  >
                    <AgentDriverIcon :driver="option.id" class="size-4 shrink-0" />
                    <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{{
                      option.label
                    }}</span>
                    <span
                      v-if="driver === option.id"
                      class="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                      aria-hidden="true"
                      ><Check class="size-3.5"
                    /></span>
                  </button>
                </div>
              </div>

              <div v-if="MORE_OPTIONS.length || local" class="space-y-3 pt-1">
                <div class="flex pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    class="h-8 text-xs text-muted-foreground hover:text-foreground"
                    data-testid="ai-provider-show-more"
                    @click="showMoreProviders = !showMoreProviders"
                  >
                    {{
                      showMoreProviders
                        ? t('setting.agentInstances.showLessProviders')
                        : t('setting.agentInstances.showMoreProviders')
                    }}
                    <ChevronDown
                      class="ml-1 size-3.5 transition-transform duration-200"
                      :class="showMoreProviders ? 'rotate-180' : ''"
                      aria-hidden="true"
                    />
                  </Button>
                </div>

                <div v-if="showMoreProviders" class="space-y-4 pt-2">
                  <div
                    v-if="MORE_OPTIONS.length"
                    role="radiogroup"
                    :aria-label="t('setting.agentInstances.moreProviders')"
                    class="grid grid-cols-1 gap-2.5 sm:grid-cols-2"
                  >
                    <button
                      v-for="option in MORE_OPTIONS"
                      :key="option.id"
                      type="button"
                      role="radio"
                      :aria-checked="driver === option.id"
                      :disabled="isSaving"
                      class="relative flex cursor-pointer items-center gap-3 rounded-lg px-3 py-3 text-left text-muted-foreground outline-none ring-1 ring-black/5 transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                      :class="
                        driver === option.id
                          ? 'bg-primary/8 font-medium text-foreground ring-2 ring-inset ring-primary hover:bg-primary/8'
                          : 'bg-card'
                      "
                      :data-testid="`ai-provider-catalog-${option.id}`"
                      @click="selectDriver(option.id)"
                    >
                      <AgentDriverIcon :driver="option.id" class="size-4 shrink-0" />
                      <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{{
                        option.label
                      }}</span>
                      <span
                        v-if="driver === option.id"
                        class="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                        aria-hidden="true"
                        ><Check class="size-3.5"
                      /></span>
                    </button>
                  </div>

                  <div
                    v-if="local"
                    class="flex items-center gap-3 text-xs text-muted-foreground"
                    aria-hidden="false"
                  >
                    <div class="flex-1 border-t border-border/70" />
                    <span>{{ t('setting.agentInstances.orChooseAcpRegistry') }}</span>
                    <div class="flex-1 border-t border-border/70" />
                  </div>

                  <div
                    v-if="local && isAcpRegistry && isManualAcpConfiguration"
                    class="grid gap-4"
                    data-testid="ai-agent-manual-acp"
                  >
                    <div class="flex items-start justify-between gap-3">
                      <div>
                        <h3 class="text-sm font-medium text-foreground">
                          {{
                            isLocalAcp
                              ? t('setting.agentInstances.localAcpCommand')
                              : t('setting.agentInstances.enterManually')
                          }}
                        </h3>
                        <p class="mt-0.5 text-xs text-muted-foreground">
                          {{
                            isLocalAcp
                              ? t('setting.agentInstances.localAcpHint')
                              : t('setting.agentInstances.manualAcpHint')
                          }}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        class="h-8 shrink-0 text-xs"
                        @click="
                          isManualAcpConfiguration = false;
                          hasAttemptedSubmit = false;
                        "
                      >
                        {{ t('setting.agentInstances.searchRegistry') }}
                      </Button>
                    </div>
                    <ProviderSettingsForm
                      :definition="ACP_DEFINITION"
                      :value="configDraft"
                      id-prefix="add-provider-acpRegistry-manual"
                      variant="settings"
                      :field-test-ids="fieldTestIds"
                      :on-change="setConfigDraft"
                    />
                    <template v-if="isLocalAcp">
                      <SettingsPropertyRow
                        :label="t('setting.agentInstances.acpCredentialEnv')"
                        :description="t('setting.agentInstances.acpCredentialEnvHint')"
                        :html-for="`${uid}-acp-env`"
                        ><Input
                          :id="`${uid}-acp-env`"
                          :model-value="String(configDraft.credentialEnvName ?? '')"
                          data-testid="ai-instance-acp-credential-env"
                          placeholder="MY_AGENT_API_KEY"
                          class="h-8 rounded-lg bg-background text-xs"
                          @update:model-value="setConfigField('credentialEnvName', String($event))"
                      /></SettingsPropertyRow>
                      <SettingsPropertyRow
                        :label="t('setting.agentInstances.acpCredential')"
                        :description="t('setting.agentInstances.acpCredentialHint')"
                        :html-for="`${uid}-acp-secret`"
                        ><Input
                          :id="`${uid}-acp-secret`"
                          v-model="acpCredential"
                          data-testid="ai-instance-acp-credential"
                          type="password"
                          autocomplete="off"
                          :disabled="!String(configDraft.credentialEnvName ?? '').trim()"
                          class="h-8 rounded-lg bg-background text-xs"
                      /></SettingsPropertyRow>
                    </template>
                    <p
                      v-if="isAcpRegistry && hasAttemptedSubmit && acpSelectionError"
                      role="alert"
                      class="text-xs text-destructive"
                    >
                      {{ acpSelectionError }}
                    </p>
                  </div>

                  <template v-else-if="local">
                    <AcpCatalogPicker
                      :disabled="isSaving"
                      :existing-slugs="existingSlugs"
                      @add-live="handleAcpPrepared"
                      @manual="handleManualAcpConfiguration"
                      @local-command="handleLocalAcpConfiguration"
                    />
                    <p
                      v-if="isAcpRegistry && hasAttemptedSubmit && acpSelectionError"
                      role="alert"
                      class="text-xs text-destructive"
                    >
                      {{ acpSelectionError }}
                    </p>
                  </template>
                </div>
              </div>
            </div>

            <!-- Step 1: identity -->
            <div v-else-if="wizardStep === 1" class="space-y-3">
              <div
                v-if="isAcpRegistry && wizardStep === 1 && selectedAcp"
                class="mb-4 flex items-start justify-between gap-3 border-b border-border/70 pb-3"
              >
                <div class="min-w-0">
                  <p class="truncate text-sm font-medium text-foreground">
                    {{ selectedAcp.name }}
                  </p>
                  <p class="mt-0.5 text-xs text-muted-foreground">
                    <template v-if="selectedAcp.version">v{{ selectedAcp.version }} · </template>
                    {{ selectedAcp.description }}
                  </p>
                </div>
                <div class="flex shrink-0 gap-2 text-xs">
                  <a
                    v-if="selectedAcp.repository"
                    class="text-muted-foreground hover:text-foreground"
                    :href="selectedAcp.repository"
                    rel="noreferrer"
                    target="_blank"
                  >
                    {{ t('setting.agentInstances.source') }}
                  </a>
                </div>
              </div>
              <SettingsPropertyRow
                :label="t('setting.ai.displayName')"
                :description="t('setting.agentInstances.nameHint')"
                :html-for="`${uid}-name`"
              >
                <Input
                  :id="`${uid}-name`"
                  :model-value="label"
                  maxlength="120"
                  data-testid="ai-instance-name"
                  class="h-8 w-full rounded-lg bg-background"
                  :disabled="isSaving"
                  @update:model-value="setIdentityDraft({ label: String($event) })"
                  @keydown="handleIdentityKeyDown"
                />
              </SettingsPropertyRow>
              <SettingsPropertyRow
                :label="t('setting.agentInstances.instanceId')"
                :description="t('setting.agentInstances.slugHint')"
                :html-for="`${uid}-slug`"
              >
                <Input
                  :id="`${uid}-slug`"
                  :model-value="instanceId"
                  maxlength="64"
                  data-testid="ai-instance-slug"
                  class="h-8 w-full rounded-lg bg-background"
                  :aria-invalid="
                    (hasAttemptedSubmit || existingSlugs.includes(instanceId.trim())) &&
                    !validIdentity
                  "
                  :aria-describedby="showInstanceIdError ? `${uid}-slug-error` : undefined"
                  :disabled="isSaving"
                  @update:model-value="setIdentityDraft({ instanceIdOverride: String($event) })"
                  @keydown="handleIdentityKeyDown"
                />
              </SettingsPropertyRow>
              <p
                v-if="showInstanceIdError"
                :id="`${uid}-slug-error`"
                role="alert"
                class="text-xs text-destructive"
              >
                {{ instanceIdError }}
              </p>
              <SettingsPropertyRow
                :label="t('setting.agentInstances.accent')"
                :description="t('setting.agentInstances.accentHint')"
                :html-for="`${uid}-accent`"
              >
                <div class="flex items-center gap-2 sm:justify-end">
                  <button
                    v-for="color in palette"
                    :key="color"
                    type="button"
                    class="size-5 rounded-full ring-offset-background outline-none focus-visible:ring-2 focus-visible:ring-primary"
                    :class="accentColor === color ? 'ring-2 ring-primary ring-offset-2' : ''"
                    :style="{ backgroundColor: color }"
                    :aria-label="`${t('setting.agentInstances.accent')}: ${color}`"
                    :aria-pressed="accentColor === color"
                    :disabled="isSaving"
                    @click="setIdentityDraft({ accentColor: color })"
                  />
                  <input
                    :id="`${uid}-accent`"
                    :value="accentColor || '#6469da'"
                    type="color"
                    class="size-7 cursor-pointer rounded-md border-0 bg-transparent p-0"
                    :disabled="isSaving"
                    :aria-label="t('setting.agentInstances.customColor')"
                    @input="
                      setIdentityDraft({ accentColor: ($event.target as HTMLInputElement).value })
                    "
                  />
                </div>
              </SettingsPropertyRow>
              <p
                v-if="hasAttemptedSubmit && !validIdentity && instanceIdError === null"
                role="alert"
                class="text-xs text-destructive"
              >
                {{ t('setting.agentInstances.identityError') }}
              </p>
            </div>

            <!-- Step 2: config -->
            <div v-else class="space-y-4" data-testid="ai-agent-wizard-config">
              <div class="flex items-center gap-3 rounded-xl bg-muted/35 px-4 py-3">
                <AgentDriverIcon :driver="driver" :style="{ color: accentColor || '#6469da' }" />
                <div>
                  <p class="text-sm font-medium">{{ label || currentOption.label }}</p>
                  <p class="mt-0.5 text-xs text-muted-foreground">
                    {{ currentOption.label }} · {{ instanceId }}
                  </p>
                </div>
              </div>
              <AgentWslLaunchField
                v-if="showWsl"
                v-model="wslDistribution"
                :busy="isSaving"
                :distributions="wslDistributions"
              />
              <template v-if="showExplicitPaths">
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
                    :model-value="String(configDraft.binaryPath ?? '')"
                    data-testid="ai-instance-executable"
                    :disabled="isSaving || setupCli?.running"
                    class="h-8 rounded-lg bg-background"
                    @update:model-value="setConfigField('binaryPath', String($event))"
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
                    :model-value="String(configDraft.homePath ?? '')"
                    data-testid="ai-instance-home"
                    :disabled="isSaving"
                    class="h-8 rounded-lg bg-background"
                    @update:model-value="setConfigField('homePath', String($event))"
                /></SettingsPropertyRow>
              </template>
              <template v-else-if="providerDefinition">
                <ProviderSettingsForm
                  :definition="providerDefinition"
                  :value="configDraft"
                  :id-prefix="`add-provider-${driver}`"
                  variant="settings"
                  :field-keys="['binaryPath', 'homePath']"
                  :field-test-ids="fieldTestIds"
                  :on-change="setConfigDraft"
                />
              </template>
              <ManagedProviderCli
                v-if="showManagedCli"
                ref="setupCli"
                :key="driver"
                :driver="managedCliDriver!"
                :disabled="isSaving"
                setup-only
                @choose="chooseManagedPath"
              />
              <AntigravityAcpDownload v-if="showAntigravityDownload" :disabled="isSaving" />
              <p v-if="!nativeInput.success" role="alert" class="text-xs text-destructive">
                {{ t('setting.agentInstances.configInvalid') }}
              </p>
              <p v-if="failure" role="alert" class="text-xs text-destructive">
                {{ failure || t('setting.agentInstances.instanceSaveError') }}
              </p>
            </div>
          </AnimatedHeight>
        </div>

        <footer
          class="flex shrink-0 items-center justify-end gap-2 px-6 py-4"
          data-testid="ai-agent-wizard-footer"
        >
          <Button
            type="button"
            :variant="wizardStep === 0 ? 'ghost' : 'outline'"
            size="sm"
            :disabled="isSaving"
            @click="wizardStep === 0 ? close() : (wizardStep = Math.max(0, wizardStep - 1))"
          >
            {{ wizardStep === 0 ? t('common.cancel') : t('setting.ai.back') }}
          </Button>
          <template v-if="wizardStep === 0 && driver === 'codex'">
            <Button
              type="button"
              variant="outline"
              size="sm"
              :disabled="isSaving"
              data-testid="ai-instance-continue"
              @click="navigateToStep(1)"
            >
              {{ t('setting.agentInstances.configureManually') }}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="ai-codex-sign-in"
              :disabled="isSaving || !validIdentity || !nativeInput.success"
              @click="handleSave({ signIn: true })"
            >
              {{
                isSaving
                  ? t('setting.agentInstances.adding')
                  : t('setting.agentInstances.signInToCodex')
              }}
            </Button>
          </template>
          <Button
            v-else-if="wizardStep < (isAcpRegistry ? 1 : 2)"
            type="button"
            size="sm"
            :disabled="isSaving || (wizardStep === 1 && !validIdentity)"
            data-testid="ai-instance-continue"
            @click="navigateToStep(wizardStep + 1)"
          >
            {{ t('setting.ai.continue') }}
            <ChevronRight class="ml-1 size-3.5" />
          </Button>
          <Button
            v-else
            type="button"
            size="sm"
            :disabled="
              isSaving ||
              Boolean(setupCli?.running) ||
              !validIdentity ||
              !nativeInput.success ||
              (isAcpRegistry && acpSelectionError !== null)
            "
            data-testid="ai-agent-instance-save"
            @click="handleSave()"
          >
            {{
              isSaving
                ? t('setting.agentInstances.adding')
                : isAcpRegistry && !isLocalAcp
                  ? t('setting.agentInstances.continueToSignIn')
                  : t('setting.agentInstances.createInstance')
            }}
          </Button>
        </footer>
      </template>
    </DialogContent>
  </Dialog>
</template>
