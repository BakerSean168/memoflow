<script setup lang="ts">
import { computed, inject, ref, useId, watch } from 'vue';
import { Check, ChevronDown, ChevronRight, X } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@memoflow/ui-vue-shadcn';
import {
  AgentInstanceSlugSchema,
  LocalAgentConnectionInputSchema,
  supportsCustomModels,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  isWslAgentDriver,
  type AgentDriverKind,
  type LiveAcpRegistryAgent,
  type LocalAgentConnectionInput,
} from '@memoflow/ai-contracts';
import ManagedProviderCli from './ManagedProviderCli.vue';
import CustomModelEditor from './CustomModelEditor.vue';
import AgentWslLaunchField from './AgentWslLaunchField.vue';
import { settingUiHost } from '../setting-ui-host';

const { SettingsPropertyRow, AgentDriverIcon } = settingUiHost.components;
import AcpCatalogPicker from './AcpCatalogPicker.vue';
import AnimatedHeight from './AnimatedHeight.vue';
import AntigravityAcpDownload from './AntigravityAcpDownload.vue';

// T3's Agent -> Identity -> Config flow, expressed with MemoFlow's Vue primitives.
// Model API vendors and credentials are intentionally not part of instance creation.
const props = defineProps<{
  open: boolean;
  native: boolean;
  existingSlugs: string[];
  busy: boolean;
  error: boolean | string;
}>();
const emit = defineEmits<{
  close: [];
  /** `credential` is write-only: the host vaults it and returns only a handle. */
  saveLocal: [input: LocalAgentConnectionInput, credential?: string];
}>();
const { t } = useI18n();
const local = inject(settingUiHost.AI_LOCAL_AGENT_KEY, null);
const uid = `agent-add-${useId()}`;
const step = ref(0);
const attempted = ref(false);
const customModels = ref<LocalAgentConnectionInput['customModels']>();
const driver = ref<AgentDriverKind>('codex');
const name = ref('Codex');
const slug = ref('codex');
const accent = ref('#6469da');
const executablePath = ref('');
const homePath = ref('');
const wslDistribution = ref<string>();
const wslDistributions = ref<string[]>([]);
let wslDiscoveryToken = 0;
const setupCli = ref<InstanceType<typeof ManagedProviderCli>>();
const managedPath = ref('');
function chooseManagedPath(path: string) {
  if (!props.open || props.busy || wslDistribution.value !== undefined) return;
  managedPath.value = path;
  executablePath.value = path;
}
watch(wslDistribution, async (distribution, previous) => {
  if (distribution !== undefined && managedPath.value && executablePath.value === managedPath.value)
    executablePath.value = '';
  managedPath.value = '';
  if (
    distribution === undefined ||
    !local?.discoverWsl ||
    (driver.value !== 'codex' && driver.value !== 'dsh')
  ) {
    return;
  }
  const shouldTrigger = previous === undefined || (distribution.length > 0 && distribution !== previous);
  if (!shouldTrigger) return;
  const token = ++wslDiscoveryToken;
  try {
    const res = await local.discoverWsl(
      driver.value,
      distribution.trim() || undefined,
    );
    if (token !== wslDiscoveryToken || wslDistribution.value === undefined) return;
    wslDistributions.value = res.distributions;
    if (!wslDistribution.value && res.distribution) {
      wslDistribution.value = res.distribution;
    }
    if (
      res.executablePath &&
      (!executablePath.value.trim() ||
        executablePath.value === LOCAL_AGENT_DEFAULT_EXECUTABLES[driver.value])
    ) {
      executablePath.value = res.executablePath;
    }
    if (res.homePath && !homePath.value.trim()) {
      homePath.value = res.homePath;
    }
  } catch {
    // Fall back to manual input when WSL discovery is unavailable.
  }
});
const showWsl = computed(
  () =>
    props.native &&
    isWslAgentDriver(driver.value) &&
    /Windows/iu.test(globalThis.navigator?.userAgent ?? ''),
);
const acpSource = ref<'registry' | 'local'>('registry');
const acpRegistryId = ref('');
const acpAuthMethodId = ref('');
const acpArgs = ref('');
const acpCredentialEnv = ref('');
const acpCredential = ref('');
const showMoreProviders = ref(false);
const steps = ['agent', 'identity', 'config'] as const;
const palette = ['#6469da', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#ec4899'];
const agents = computed(() =>
  props.native
    ? [
        { id: 'codex' as const, name: 'Codex', featured: true },
        { id: 'claude' as const, name: 'Claude Code', featured: true },
        { id: 'opencode' as const, name: 'OpenCode', featured: true },
        {
          id: 'antigravity' as const,
          name: 'Antigravity (AGY)',
          featured: true,
        },
        { id: 'pi' as const, name: 'Pi', featured: true },
        { id: 'dsh' as const, name: 'DSH', featured: true },
        { id: 'gemini' as const, name: 'Gemini CLI', featured: false },
        { id: 'goose' as const, name: 'Goose', featured: false },
        {
          id: 'custom-acp' as const,
          name: t('setting.agentInstances.customAcp'),
          featured: false,
        },
      ]
    : [],
);
const featuredAgents = computed(() => agents.value.filter((entry) => entry.featured));
const moreAgents = computed(() => agents.value.filter((entry) => !entry.featured));
const selectedAgent = computed(() => agents.value.find((entry) => entry.id === driver.value)!);
const validIdentity = computed(
  () =>
    name.value.trim().length > 0 &&
    name.value.trim().length <= 120 &&
    AgentInstanceSlugSchema.safeParse(slug.value).success &&
    !props.existingSlugs.includes(slug.value.trim()),
);
const isCustomAcp = computed(() => driver.value === 'custom-acp');
const nativeInput = computed(() =>
  LocalAgentConnectionInputSchema.safeParse({
    driver: driver.value,
    name: name.value.trim(),
    instanceSlug: slug.value.trim(),
    accentColor: accent.value,
    executablePath:
      executablePath.value.trim() ||
      (isCustomAcp.value ? '' : LOCAL_AGENT_DEFAULT_EXECUTABLES[driver.value]),
    homePath: homePath.value.trim() || undefined,
    wslDistribution: wslDistribution.value,
    enabled: true,
    ...(customModels.value?.length ? { customModels: customModels.value } : {}),
    writeScopes:
      wslDistribution.value !== undefined
        ? []
        : [
            'goals:write',
            'tasks:write',
            'routines:write',
            'notifications:write',
            'schedules:write',
            'relations:write',
            'knowledge:write',
          ],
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
            // The handle is minted by the host from the write-only value; the
            // wizard never invents one. The form's job is to declare the name.
            ...(acpCredentialEnv.value.trim()
              ? { credentialEnvName: acpCredentialEnv.value.trim() }
              : {}),
          },
        }
      : {}),
  }),
);
function defaultSlug(id: string) {
  const base =
    id
      .toLowerCase()
      .replace(/[^a-z0-9-]+/gu, '-')
      .replace(/^-+|-+$/gu, '') || 'agent';
  let candidate: string = base;
  for (let n = 2; props.existingSlugs.includes(candidate); n++) candidate = `${base}-${n}`;
  return candidate;
}
function clearLaunchDraft() {
  managedPath.value = '';
  wslDistribution.value = undefined;
  acpSource.value = 'registry';
  acpRegistryId.value = '';
  acpAuthMethodId.value = '';
  acpArgs.value = '';
  acpCredentialEnv.value = '';
  acpCredential.value = '';
  customModels.value = undefined;
}
function chooseLiveAcpAgent(agent: LiveAcpRegistryAgent) {
  if (!props.native || props.busy) return;
  choose('custom-acp', true);
  acpSource.value = 'registry';
  acpRegistryId.value = agent.id;
  name.value = agent.name;
  slug.value = defaultSlug(agent.id);
  executablePath.value = agent.command ?? '';
  acpArgs.value = (agent.args ?? []).join(' ');
  step.value = 1;
}
function enterManualAcp(source: 'registry' | 'local') {
  if (!props.native || props.busy) return;
  choose('custom-acp', true);
  acpSource.value = source;
  step.value = 1;
}
function choose(id: AgentDriverKind, reset = false) {
  if (props.busy || (!reset && driver.value === id)) return;
  driver.value = id;
  name.value = agents.value.find((entry) => entry.id === id)!.name;
  slug.value = defaultSlug(id);
  executablePath.value = LOCAL_AGENT_DEFAULT_EXECUTABLES[id];
  homePath.value = '';
  clearLaunchDraft();
  attempted.value = false;
}
function navigate(index: number) {
  if (props.busy) return;
  if (index > 1 && !validIdentity.value) {
    attempted.value = true;
    step.value = 1;
    return;
  }
  step.value = index;
}
function finish() {
  attempted.value = true;
  if (props.busy || setupCli.value?.running || !validIdentity.value) return;
  if (!nativeInput.value.success) return;
  emit(
    'saveLocal',
    nativeInput.value.data,
    isCustomAcp.value && acpCredential.value ? acpCredential.value : undefined,
  );
}
watch(
  () => props.open,
  (open) => {
    clearLaunchDraft();
    if (!open) return;
    step.value = 0;
    attempted.value = false;
    driver.value = 'codex';
    name.value = 'Codex';
    slug.value = defaultSlug('codex');
    accent.value = '#6469da';
    executablePath.value = '';
    homePath.value = '';
  },
  { immediate: true },
);
</script>

<template>
  <Dialog :open="open" @update:open="!$event && !busy && emit('close')">
    <DialogContent
      data-testid="ai-agent-wizard"
      class="flex max-h-[min(90dvh,46rem)] w-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-background p-0 outline-none ring-0 transition-[max-width] duration-200 ease-out focus:outline-none focus-visible:outline-none focus-visible:ring-0"
      :class="step === 2 ? 'max-w-2xl' : 'max-w-xl'"
      @escape-key-down="busy && $event.preventDefault()"
    >
      <header class="relative space-y-3 px-6 pb-4 pt-5">
        <div class="pr-8">
          <DialogTitle class="text-lg font-semibold">{{
            t('setting.agentInstances.title')
          }}</DialogTitle>
          <DialogDescription class="mt-1 text-sm text-muted-foreground">{{
            t('setting.agentInstances.description')
          }}</DialogDescription>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          class="absolute right-4 top-3 size-8 text-muted-foreground"
          :disabled="busy"
          :aria-label="t('common.close')"
          @click="emit('close')"
          ><X class="size-4"
        /></Button>
        <ol
          class="grid grid-cols-3 gap-1 rounded-xl bg-muted/40 p-1"
          :aria-label="t('setting.agentInstances.steps')"
          data-testid="ai-agent-wizard-steps"
        >
          <li v-for="(label, index) in steps" :key="label" class="min-w-0">
            <button
              type="button"
              class="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50"
              :class="
                step === index
                  ? 'bg-background font-medium text-foreground ring-1 ring-inset ring-[hsl(var(--border-subtle))]'
                  : 'text-muted-foreground hover:bg-background/60'
              "
              :aria-current="step === index ? 'step' : undefined"
              :disabled="busy"
              @click="navigate(index)"
            >
              <span
                class="grid size-5 shrink-0 place-items-center rounded-full text-xs ring-1"
                :class="
                  index < step
                    ? 'bg-primary text-primary-foreground ring-primary'
                    : index === step
                      ? 'bg-primary/10 text-primary ring-primary/50'
                      : 'bg-muted text-muted-foreground ring-[hsl(var(--border-subtle))]'
                "
                aria-hidden="true"
                ><Check v-if="index < step" class="size-3.5" /><template v-else>{{
                  index + 1
                }}</template></span
              >
              <span class="truncate">{{ t(`setting.agentInstances.${label}`) }}</span>
            </button>
          </li>
        </ol>
      </header>
      <div
        class="min-h-48 min-w-0 flex-1 overflow-y-auto border-y border-[hsl(var(--border-subtle))] bg-muted/10 px-6 py-5"
        data-testid="ai-agent-wizard-body"
      >
        <AnimatedHeight>
          <div v-if="step === 0" class="space-y-4">
            <div class="space-y-2.5">
              <p class="text-xs font-medium text-muted-foreground">
                {{ t('setting.agentInstances.agent') }}
              </p>
              <div
                role="radiogroup"
                :aria-label="t('setting.agentInstances.agent')"
                class="grid gap-2.5 sm:grid-cols-2"
              >
                <button
                  v-for="agent in featuredAgents"
                  :key="agent.id"
                  type="button"
                  role="radio"
                  :aria-checked="driver === agent.id"
                  :disabled="busy"
                  class="flex h-11 items-center gap-3 rounded-lg border px-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary"
                  :class="
                    driver === agent.id
                      ? 'border-primary/70 bg-primary/10 text-foreground'
                      : 'border-[hsl(var(--border-subtle))] bg-card/40 text-muted-foreground hover:bg-muted/40 hover:text-foreground'
                  "
                  :data-testid="`ai-provider-catalog-${agent.id}`"
                  @click="choose(agent.id)"
                >
                  <AgentDriverIcon :driver="agent.id" class="size-4 shrink-0" />
                  <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{{
                    agent.name
                  }}</span>
                  <span
                    v-if="driver === agent.id"
                    class="grid size-4 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                    aria-hidden="true"
                    ><Check class="size-3"
                  /></span>
                </button>
              </div>

              <div v-if="moreAgents.length || native" class="space-y-3 pt-0.5">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  data-testid="ai-provider-show-more"
                  @click="showMoreProviders = !showMoreProviders"
                >
                  <span>{{
                    t(
                      showMoreProviders
                        ? 'setting.agentInstances.showLessProviders'
                        : 'setting.agentInstances.showMoreProviders',
                    )
                  }}</span>
                  <ChevronDown
                    class="size-3.5 transition-transform duration-200"
                    :class="showMoreProviders ? 'rotate-180' : ''"
                    aria-hidden="true"
                  />
                </button>

                <div v-if="showMoreProviders" class="space-y-4">
                  <div v-if="moreAgents.length" class="grid gap-2.5 sm:grid-cols-2">
                    <button
                      v-for="agent in moreAgents"
                      :key="agent.id"
                      type="button"
                      role="radio"
                      :aria-checked="driver === agent.id"
                      :disabled="busy"
                      class="flex h-11 items-center gap-3 rounded-lg border px-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary"
                      :class="
                        driver === agent.id
                          ? 'border-primary/70 bg-primary/10 text-foreground'
                          : 'border-[hsl(var(--border-subtle))] bg-card/40 text-muted-foreground hover:bg-muted/40 hover:text-foreground'
                      "
                      :data-testid="`ai-provider-catalog-${agent.id}`"
                      @click="choose(agent.id)"
                    >
                      <AgentDriverIcon :driver="agent.id" class="size-4 shrink-0" />
                      <span class="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{{
                        agent.name
                      }}</span>
                      <span
                        v-if="driver === agent.id"
                        class="grid size-4 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                        aria-hidden="true"
                        ><Check class="size-3"
                      /></span>
                    </button>
                  </div>

                  <AcpCatalogPicker
                    v-if="native"
                    :disabled="busy"
                    :existing-slugs="existingSlugs"
                    @add-live="chooseLiveAcpAgent"
                    @manual="enterManualAcp('registry')"
                    @local-command="enterManualAcp('local')"
                  />
                </div>
              </div>
            </div>
          </div>
          <div v-else-if="step === 1" class="space-y-3">
            <SettingsPropertyRow
              :label="t('setting.ai.displayName')"
              :description="t('setting.agentInstances.nameHint')"
              :html-for="`${uid}-name`"
            >
              <Input
                :id="`${uid}-name`"
                v-model="name"
                maxlength="120"
                data-testid="ai-instance-name"
                class="h-8 rounded-lg bg-background"
                :disabled="busy"
              />
            </SettingsPropertyRow>
            <SettingsPropertyRow
              :label="t('setting.agentInstances.instanceId')"
              :description="t('setting.agentInstances.slugHint')"
              :html-for="`${uid}-slug`"
            >
              <Input
                :id="`${uid}-slug`"
                v-model="slug"
                maxlength="64"
                data-testid="ai-instance-slug"
                class="h-8 rounded-lg bg-background"
                :aria-invalid="(attempted || existingSlugs.includes(slug.trim())) && !validIdentity"
                :disabled="busy"
              />
            </SettingsPropertyRow>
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
                  :class="accent === color ? 'ring-2 ring-primary ring-offset-2' : ''"
                  :style="{ backgroundColor: color }"
                  :aria-label="`${t('setting.agentInstances.accent')}: ${color}`"
                  :aria-pressed="accent === color"
                  :disabled="busy"
                  @click="accent = color"
                />
                <input
                  :id="`${uid}-accent`"
                  v-model="accent"
                  type="color"
                  class="size-7 cursor-pointer rounded-md border-0 bg-transparent p-0"
                  :disabled="busy"
                  :aria-label="t('setting.agentInstances.customColor')"
                />
              </div>
            </SettingsPropertyRow>
            <p
              v-if="(attempted || existingSlugs.includes(slug.trim())) && !validIdentity"
              role="alert"
              class="text-xs text-destructive"
            >
              {{ t('setting.agentInstances.identityError') }}
            </p>
          </div>
          <div v-else class="space-y-4" data-testid="ai-agent-wizard-config">
            <div class="flex items-center gap-3 rounded-xl bg-muted/35 px-4 py-3">
              <AgentDriverIcon :driver="driver" :style="{ color: accent }" />
              <div>
                <p class="text-sm font-medium">{{ name }}</p>
                <p class="mt-0.5 text-xs text-muted-foreground">
                  {{ selectedAgent.name }} · {{ slug }}
                </p>
              </div>
            </div>
            <div>
              <AgentWslLaunchField
                v-if="showWsl"
                v-model="wslDistribution"
                :busy="busy"
                :distributions="wslDistributions"
              />
              <SettingsPropertyRow
                v-if="isCustomAcp"
                :label="t('setting.agentInstances.acpSource')"
              >
                <Select v-model="acpSource" :disabled="busy">
                  <SelectTrigger
                    class="h-8 rounded-lg bg-background text-xs"
                    data-testid="ai-instance-acp-source"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="registry">
                      {{ t('setting.agentInstances.acpSourceRegistry') }}
                    </SelectItem>
                    <SelectItem value="local">
                      {{ t('setting.agentInstances.acpSourceLocal') }}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </SettingsPropertyRow>
              <template v-if="isCustomAcp && acpSource === 'registry'">
                <SettingsPropertyRow
                  :label="t('setting.agentInstances.registryAgentId')"
                  :description="t('setting.agentInstances.registryAgentIdHint')"
                  :html-for="`${uid}-acp-registry-id`"
                >
                  <Input
                    :id="`${uid}-acp-registry-id`"
                    v-model="acpRegistryId"
                    placeholder="devin"
                    class="h-8 rounded-lg bg-background font-mono text-xs"
                    data-testid="ai-instance-acp-registry-id"
                    :disabled="busy"
                  />
                </SettingsPropertyRow>
                <SettingsPropertyRow
                  :label="t('setting.agentInstances.executableOverride')"
                  :description="t('setting.agentInstances.executableOverrideHint')"
                  :html-for="`${uid}-binary`"
                >
                  <Input
                    :id="`${uid}-binary`"
                    v-model="executablePath"
                    data-testid="ai-instance-executable"
                    :placeholder="t('setting.agentInstances.executableOverridePlaceholder')"
                    class="h-8 rounded-lg bg-background"
                    :disabled="busy || setupCli?.running"
                  />
                </SettingsPropertyRow>
                <SettingsPropertyRow
                  :label="t('setting.agentInstances.authMethodId')"
                  :description="t('setting.agentInstances.authMethodIdHint')"
                  :html-for="`${uid}-acp-auth-method`"
                >
                  <Input
                    :id="`${uid}-acp-auth-method`"
                    v-model="acpAuthMethodId"
                    :placeholder="t('setting.agentInstances.authMethodIdPlaceholder')"
                    class="h-8 rounded-lg bg-background font-mono text-xs"
                    data-testid="ai-instance-acp-auth-method"
                    :disabled="busy"
                  />
                </SettingsPropertyRow>
              </template>
              <SettingsPropertyRow
                v-else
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
                :html-for="`${uid}-binary`"
                ><Input
                  :id="`${uid}-binary`"
                  v-model="executablePath"
                  data-testid="ai-instance-executable"
                  :placeholder="LOCAL_AGENT_DEFAULT_EXECUTABLES[driver]"
                  class="h-8 rounded-lg bg-background"
                  :disabled="busy || setupCli?.running"
              /></SettingsPropertyRow>
              <ManagedProviderCli
                ref="setupCli"
                v-if="
                  native &&
                  wslDistribution === undefined &&
                  (driver === 'codex' || driver === 'opencode')
                "
                :key="driver"
                :driver="driver"
                :disabled="busy"
                setup-only
                @choose="chooseManagedPath"
              />
              <AntigravityAcpDownload v-if="driver === 'antigravity'" :disabled="busy" />
              <template v-if="isCustomAcp && acpSource === 'local'">
                <SettingsPropertyRow
                  :label="t('setting.agentInstances.acpArgs')"
                  :description="t('setting.agentInstances.acpArgsHint')"
                  :html-for="`${uid}-acp-args`"
                  ><Input
                    :id="`${uid}-acp-args`"
                    v-model="acpArgs"
                    data-testid="ai-instance-acp-args"
                    :placeholder="t('setting.agentInstances.acpArgsPlaceholder')"
                    class="h-8 rounded-lg bg-background"
                    :disabled="busy"
                /></SettingsPropertyRow>
                <SettingsPropertyRow
                  :label="t('setting.agentInstances.acpCredentialEnv')"
                  :description="t('setting.agentInstances.acpCredentialEnvHint')"
                  :html-for="`${uid}-acp-env`"
                  ><Input
                    :id="`${uid}-acp-env`"
                    v-model="acpCredentialEnv"
                    data-testid="ai-instance-acp-credential-env"
                    placeholder="MY_AGENT_API_KEY"
                    class="h-8 rounded-lg bg-background"
                    :disabled="busy"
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
                    class="h-8 rounded-lg bg-background"
                    :disabled="busy || !acpCredentialEnv.trim()"
                /></SettingsPropertyRow>
              </template>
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
                  v-model="homePath"
                  data-testid="ai-instance-home"
                  class="h-8 rounded-lg bg-background"
                  :disabled="busy"
              /></SettingsPropertyRow>
            </div>
            <CustomModelEditor
              v-if="supportsCustomModels(driver)"
              v-model="customModels"
              :disabled="busy"
            />
            <p v-if="!nativeInput.success" role="alert" class="text-xs text-destructive">
              {{ t('setting.agentInstances.configInvalid') }}
            </p>
            <p v-if="error" role="alert" class="text-xs text-destructive">
              {{
                typeof error === 'string' ? error : t('setting.agentInstances.instanceSaveError')
              }}
            </p>
          </div>
        </AnimatedHeight>
      </div>
      <footer
        class="flex shrink-0 items-center justify-end gap-2 px-6 py-4"
        data-testid="ai-agent-wizard-footer"
      >
        <Button
          v-if="step > 0"
          type="button"
          variant="ghost"
          size="sm"
          :disabled="busy"
          @click="navigate(step - 1)"
          >{{ t('setting.ai.back') }}</Button
        >
        <Button
          v-if="step < 2"
          type="button"
          size="sm"
          :disabled="busy || (step === 1 && !validIdentity)"
          data-testid="ai-instance-continue"
          @click="navigate(step + 1)"
          >{{ t('setting.ai.continue') }}<ChevronRight class="ml-1 size-3.5"
        /></Button>
        <Button
          v-else
          type="button"
          size="sm"
          :disabled="busy || setupCli?.running || !validIdentity || !nativeInput.success"
          data-testid="ai-agent-instance-save"
          @click="finish"
          >{{
            busy ? t('setting.ai.savingProvider') : t('setting.agentInstances.createInstance')
          }}</Button
        >
      </footer>
    </DialogContent>
  </Dialog>
</template>
