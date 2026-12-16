<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { Check, ChevronRight, X } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Textarea,
} from '@memoflow/ui-vue-shadcn';
import {
  AgentInstanceSlugSchema,
  LocalAgentConnectionInputSchema,
  supportsCustomModels,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  isWslAgentDriver,
  type AgentDriverKind,
  type LocalAgentConnectionInput,
} from '@memoflow/ai-contracts';
import ManagedProviderCli from './ManagedProviderCli.vue';
import CustomModelEditor from './CustomModelEditor.vue';
import AgentWslLaunchField from './AgentWslLaunchField.vue';
import { parseAgentImport } from './import-agent-instance';
import { settingUiHost } from '../setting-ui-host';

const { SettingsPropertyRow, AgentDriverIcon } = settingUiHost.components;
import AcpCatalogPicker from './AcpCatalogPicker.vue';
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
const uid = `agent-add-${useId()}`;
const step = ref(0);
const attempted = ref(false);
const importText = ref('');
const importError = ref('');
const imported = ref(false);
const customModels = ref<LocalAgentConnectionInput['customModels']>();
const pendingImport = computed(() => Boolean(importText.value.trim() || importError.value));
function onImportToggle(event: Event) {
  if (event.target instanceof HTMLDetailsElement && !event.target.open) {
    importText.value = '';
    importError.value = '';
  }
}
const example = '{"driver":"codex","displayName":"Codex Work","config":{"binaryPath":"codex"}}';
const driver = ref<AgentDriverKind>('codex');
const name = ref('Codex');
const slug = ref('codex');
const accent = ref('#6469da');
const executablePath = ref('');
const homePath = ref('');
const wslDistribution = ref<string>();
const setupCli = ref<InstanceType<typeof ManagedProviderCli>>();
const managedPath = ref('');
function chooseManagedPath(path: string) {
  if (!props.open || props.busy || imported.value || wslDistribution.value !== undefined) return;
  managedPath.value = path;
  executablePath.value = path;
}
watch(wslDistribution, (distribution) => {
  if (distribution !== undefined && managedPath.value && executablePath.value === managedPath.value)
    executablePath.value = '';
  managedPath.value = '';
});
const showWsl = computed(
  () =>
    props.native &&
    isWslAgentDriver(driver.value) &&
    /Windows/iu.test(globalThis.navigator?.userAgent ?? ''),
);
const acpArgs = ref('');
const acpCredentialEnv = ref('');
const acpCredential = ref('');
const steps = ['agent', 'identity', 'config'] as const;
const palette = ['#6469da', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#ec4899'];
const agents = computed(() =>
  props.native
    ? [
        { id: 'codex' as const, name: 'Codex' },
        { id: 'claude' as const, name: 'Claude Code' },
        { id: 'pi' as const, name: 'Pi' },
        { id: 'dsh' as const, name: 'DSH' },
        { id: 'antigravity' as const, name: 'Antigravity (AGY)' },
        { id: 'gemini' as const, name: 'Gemini CLI' },
        { id: 'opencode' as const, name: 'OpenCode' },
        { id: 'goose' as const, name: 'Goose' },
        // T3 `acpRegistry`: a user-added Agent is one driver kind whose command,
        // ACP entry arguments and credential variable are configured per instance.
        { id: 'custom-acp' as const, name: t('setting.agentInstances.customAcp') },
      ]
    : [],
);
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
    executablePath: executablePath.value.trim() || LOCAL_AGENT_DEFAULT_EXECUTABLES[driver.value],
    homePath: homePath.value.trim() || undefined,
    wslDistribution: wslDistribution.value,
    enabled: !imported.value,
    ...(customModels.value?.length ? { customModels: customModels.value } : {}),
    writeScopes:
      imported.value || wslDistribution.value !== undefined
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
function defaultSlug(id: AgentDriverKind) {
  let candidate: string = id;
  for (let n = 2; props.existingSlugs.includes(candidate); n++) candidate = `${id}-${n}`;
  return candidate;
}
function clearLaunchDraft() {
  managedPath.value = '';
  wslDistribution.value = undefined;
  acpArgs.value = '';
  acpCredentialEnv.value = '';
  acpCredential.value = '';
  importText.value = '';
  importError.value = '';
  imported.value = false;
  customModels.value = undefined;
}
function reviewCatalog(id: 'gemini' | 'opencode' | 'goose') {
  if (!props.native || props.busy || pendingImport.value) return;
  choose(id, true);
  imported.value = true;
  step.value = 1;
}
function reviewImport() {
  if (!props.native || props.busy) return;
  const draft = parseAgentImport(importText.value);
  importText.value = '';
  if (typeof draft === 'string') {
    importError.value = t('setting.agentInstances.' + draft);
    return;
  }
  clearLaunchDraft();
  imported.value = true;
  driver.value = draft.driver;
  customModels.value = draft.customModels;
  name.value = draft.name;
  slug.value = defaultSlug(draft.driver);
  accent.value = draft.accentColor ?? palette[0]!;
  executablePath.value = draft.executablePath;
  homePath.value = draft.homePath ?? '';
  attempted.value = false;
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
  if (step.value === 0 && index > 0 && pendingImport.value) return;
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
      class="flex max-h-[min(90dvh,46rem)] w-[calc(100%-2rem)] max-w-3xl flex-col gap-0 overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-background p-0 outline-none ring-0 focus:outline-none focus-visible:outline-none focus-visible:ring-0"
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
              :disabled="busy || pendingImport"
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
        class="min-h-[16rem] min-w-0 flex-1 overflow-y-auto border-y border-[hsl(var(--border-subtle))] bg-muted/10 px-6 py-6"
        data-testid="ai-agent-wizard-body"
      >
        <p
          v-if="imported"
          class="mb-3 text-sm text-muted-foreground"
          data-testid="ai-import-notice"
        >
          {{ t('setting.agentInstances.importNotice') }}
        </p>
        <div v-if="step === 0" class="space-y-3">
          <AcpCatalogPicker
            v-if="native"
            :disabled="busy || pendingImport"
            @choose="reviewCatalog"
          />
          <details
            @toggle="onImportToggle"
            v-if="native"
            class="space-y-2 rounded-lg border p-3 text-sm"
          >
            <summary class="cursor-pointer font-medium" data-testid="ai-import-toggle">
              {{ t('setting.agentInstances.importTitle') }}
            </summary>
            <label :for="uid + '-import'" class="block text-xs text-muted-foreground">{{
              t('setting.agentInstances.importHint')
            }}</label>
            <Textarea
              :id="uid + '-import'"
              v-model="importText"
              data-testid="ai-import-text"
              :placeholder="example"
              autocomplete="off"
              spellcheck="false"
              :disabled="busy"
              class="font-mono text-xs"
            />
            <p v-if="importError" role="alert" class="text-xs text-destructive">
              {{ importError }}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="ai-import-review"
              :disabled="busy || !importText.trim()"
              @click="reviewImport"
              >{{ t('setting.agentInstances.importReview') }}</Button
            >
          </details>
          <p class="text-sm font-medium">{{ t('setting.agentInstances.agent') }}</p>
          <div
            role="radiogroup"
            :aria-label="t('setting.agentInstances.agent')"
            class="grid gap-3 sm:grid-cols-2"
          >
            <button
              v-for="agent in agents"
              :key="agent.id"
              type="button"
              role="radio"
              :aria-checked="driver === agent.id"
              :disabled="busy"
              class="flex min-h-16 items-center gap-3 rounded-xl border px-4 py-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-primary"
              :class="
                driver === agent.id
                  ? 'border-primary/70 bg-primary/10'
                  : 'border-[hsl(var(--border-subtle))] bg-muted/20 hover:bg-muted/40'
              "
              :data-testid="`ai-provider-catalog-${agent.id}`"
              @click="choose(agent.id)"
            >
              <AgentDriverIcon :driver="agent.id" class="size-5" />
              <span class="min-w-0 flex-1"
                ><span class="block text-sm font-medium">{{ agent.name }}</span
                ><span class="mt-0.5 block text-xs leading-5 text-muted-foreground">{{
                  t('setting.agentInstances.nativeHint')
                }}</span></span
              >
              <span
                v-if="driver === agent.id"
                class="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                aria-hidden="true"
                ><Check class="size-3.5"
              /></span>
            </button>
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
            <AgentWslLaunchField v-if="showWsl" v-model="wslDistribution" :busy="busy" />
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
                !imported &&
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
            <template v-if="isCustomAcp">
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
            {{ typeof error === 'string' ? error : t('setting.agentInstances.instanceSaveError') }}
          </p>
        </div>
      </div>
      <footer
        class="flex shrink-0 items-center justify-between gap-3 px-6 py-4"
        data-testid="ai-agent-wizard-footer"
      >
        <Button
          v-if="step > 0"
          type="button"
          variant="outline"
          size="sm"
          :disabled="busy"
          @click="navigate(step - 1)"
          >{{ t('setting.ai.back') }}</Button
        ><span v-else />
        <div class="flex gap-2">
          <Button type="button" variant="ghost" size="sm" :disabled="busy" @click="emit('close')">{{
            t('setting.ai.cancel')
          }}</Button>
          <Button
            v-if="step < 2"
            type="button"
            size="sm"
            :disabled="busy || pendingImport || (step === 1 && !validIdentity)"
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
              busy
                ? t('setting.ai.savingProvider')
                : imported
                  ? t('setting.agentInstances.importSave')
                  : t('setting.agentInstances.createInstance')
            }}</Button
          >
        </div>
      </footer>
    </DialogContent>
  </Dialog>
</template>
