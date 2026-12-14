<script setup lang="ts">
/**
 * Provider settings block inside the single Settings dialog (issue #1325 slice 2).
 *
 * Mirrors T3 Code's provider management surface: a list of configured providers
 * with inline actions, and an application-owned dialog form for adding/editing a
 * provider (name, type/protocol, Base URL, API Key, model list). Built-in
 * catalogue entries and user-defined ("custom") providers share the same list.
 *
 * The credential boundary is inherited from the provider onboarding backend: the
 * API Key is only ever handed to `probeProviderConnection` / probe replacement,
 * which exchange it for a short-lived onboarding handle bound to the host secret
 * vault. Settings never receive a plaintext credential, so the list can only show
 * a mask.
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { Check, Plus, RefreshCw, Trash2 } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Label,
  Switch,
  useConfirm,
} from '@memoflow/ui-vue-shadcn';
import type {
  AIProviderCatalogEntryDTO,
  AIProviderCatalogId,
  AIProviderConfigClientDTO,
  AIProviderModelCatalogSnapshot,
  ProbeAIProviderConnectionRes,
  UpdateAIProviderConfigReq,
} from '@memoflow/ai-contracts';
import { settingUiHost } from '../setting-ui-host';

const { t } = useI18n();
const ai = settingUiHost.useAiFacade();
const providers = ai.providers;

const loading = ref(false);
const listError = ref(false);

const catalog = ref<AIProviderCatalogEntryDTO[]>([]);
const catalogError = ref(false);
const catalogLoading = ref(false);

// Compare edits against the dialog's opening values, never a refreshed list.
const editingProvider = ref<Pick<
  AIProviderConfigClientDTO,
  'id' | 'name' | 'isDefault' | 'baseUrl'
> | null>(null);
const dialogOpen = ref(false);
const mode = ref<'create' | 'edit'>('create');
const saving = ref(false);
const verifying = ref(false);
const formError = ref('');

const formName = ref('');
const formCatalogId = ref('');
const formBaseUrl = ref('');
const formApiKey = ref('');
const formIsDefault = ref(false);
const selectedModelId = ref('');
const probe = ref<ProbeAIProviderConnectionRes | null>(null);
const testingModel = ref(false);
const testedModel = ref('');
let connectionRevision = 0;
let modelRevision = 0;

const catalogById = computed(
  () => new Map(catalog.value.map((entry) => [entry.id as string, entry])),
);
const selectedCatalog = computed(() => catalogById.value.get(formCatalogId.value));
const baseUrlEditable = computed(() => selectedCatalog.value?.baseUrlEditable ?? true);
const models = computed(() => probe.value?.models ?? []);
const requiresModelTest = computed(
  () =>
    probe.value !== null &&
    (probe.value.credential.status === 'requires_model_test' || !models.value.length),
);
const modelId = computed(() => selectedModelId.value.trim());
const verified = computed(
  () =>
    probe.value !== null &&
    modelId.value.length > 0 &&
    (!requiresModelTest.value || testedModel.value === modelId.value),
);
const canVerify = computed(
  () =>
    formName.value.trim().length > 0 &&
    formCatalogId.value.length > 0 &&
    formApiKey.value.trim().length > 0 &&
    (!baseUrlEditable.value || isHttpsUrl(formBaseUrl.value)),
);
const baseUrlChanged = computed(
  () =>
    mode.value === 'edit' &&
    baseUrlEditable.value &&
    formBaseUrl.value.trim() !== (editingProvider.value?.baseUrl ?? ''),
);
// A changed Base URL (or a freshly entered API key) only takes effect through
// a probed replacement; saving without one would silently drop the edit.
const connectionChangeUnprobed = computed(
  () =>
    mode.value === 'edit' &&
    !probe.value &&
    (baseUrlChanged.value || formApiKey.value.trim().length > 0),
);
const canSave = computed(
  () =>
    !saving.value &&
    !verifying.value &&
    !testingModel.value &&
    formName.value.trim().length > 0 &&
    (mode.value === 'create' || probe.value ? verified.value : !connectionChangeUnprobed.value),
);

function invalidateModel(): void {
  modelRevision++;
  testingModel.value = false;
  testedModel.value = '';
  formError.value = '';
}

function invalidateConnection(): void {
  connectionRevision++;
  verifying.value = false;
  probe.value = null;
  selectedModelId.value = '';
  invalidateModel();
}

// Invalidate synchronously, including A → B → A edits, without retaining a
// second copy of the secret. Closing/reopening also advances the revision.
watch([formBaseUrl, formApiKey, formCatalogId], invalidateConnection, { flush: 'sync' });
watch(selectedModelId, invalidateModel, { flush: 'sync' });
onUnmounted(invalidateConnection);

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}

function providerTypeLabel(provider: AIProviderConfigClientDTO): string {
  return (
    catalogById.value.get(provider.providerDefinitionId)?.name ?? provider.providerDefinitionId
  );
}

function maskCredential(): string {
  return '••••••••';
}

async function refreshList(): Promise<void> {
  loading.value = true;
  listError.value = false;
  try {
    await ai.loadProviders();
  } catch {
    listError.value = true;
  } finally {
    loading.value = false;
  }
}

let catalogRequest: Promise<void> | null = null;

async function loadCatalog(): Promise<void> {
  catalogLoading.value = true;
  catalogError.value = false;
  try {
    catalog.value = await ai.loadProviderCatalog();
  } catch {
    catalogError.value = true;
  } finally {
    catalogLoading.value = false;
  }
}

async function ensureCatalog(): Promise<void> {
  if (catalog.value.length > 0) return;
  catalogRequest ??= loadCatalog().finally(() => {
    catalogRequest = null;
  });
  await catalogRequest;
}

function resetForm(): void {
  invalidateConnection();
  editingProvider.value = null;
  formName.value = '';
  formCatalogId.value = '';
  formBaseUrl.value = '';
  formApiKey.value = '';
  formIsDefault.value = false;
}

async function openCreate(): Promise<void> {
  if (saving.value) return;
  resetForm();
  mode.value = 'create';
  dialogOpen.value = true;
  const revision = connectionRevision;
  await ensureCatalog();
  if (
    revision !== connectionRevision ||
    !dialogOpen.value ||
    mode.value !== 'create' ||
    formCatalogId.value
  )
    return;
  const first = catalog.value[0];
  if (first) selectCatalog(first);
}

async function openEdit(provider: AIProviderConfigClientDTO): Promise<void> {
  if (saving.value) return;
  resetForm();
  mode.value = 'edit';
  const { id, name, isDefault, baseUrl } = provider;
  editingProvider.value = { id, name, isDefault, baseUrl };
  formName.value = name;
  formCatalogId.value = provider.providerDefinitionId;
  formBaseUrl.value = baseUrl;
  formIsDefault.value = isDefault;
  dialogOpen.value = true;
  await ensureCatalog();
}

function selectCatalog(entry: AIProviderCatalogEntryDTO): void {
  if (entry.id === formCatalogId.value) return;
  formApiKey.value = '';
  formCatalogId.value = entry.id;
  formBaseUrl.value = entry.defaultBaseUrl;
}

async function verify(): Promise<void> {
  if (saving.value || verifying.value || !canVerify.value) return;
  invalidateConnection();
  const revision = connectionRevision;
  const catalogId = formCatalogId.value as AIProviderCatalogId;
  const baseUrl = formBaseUrl.value.trim().replace(/\/+$/, '');
  const target = editingProvider.value?.id;
  verifying.value = true;
  try {
    const request = {
      catalogId,
      ...(baseUrlEditable.value ? { baseUrl } : {}),
      apiKey: formApiKey.value.trim(),
    };
    const result = target
      ? await ai.probeProviderReplacement(target, request)
      : await ai.probeProviderConnection(request);
    if (revision !== connectionRevision) return;
    if (result.catalogId !== catalogId || result.baseUrl !== baseUrl) {
      formError.value = t('setting.ai.providerProbeFailed');
      return;
    }
    probe.value = result;
    selectedModelId.value = result.models[0]?.id ?? '';
  } catch {
    if (revision !== connectionRevision) return;
    formError.value = t('setting.ai.providerProbeFailed');
    toast.error(formError.value);
  } finally {
    if (revision === connectionRevision) verifying.value = false;
  }
}

async function testModel(): Promise<void> {
  const onboardingId = probe.value?.onboardingId;
  const selected = modelId.value;
  if (!onboardingId || !requiresModelTest.value || !selected || testingModel.value || saving.value)
    return;
  invalidateModel();
  const revision = modelRevision;
  testingModel.value = true;
  try {
    const result = await ai.testProviderOnboardingModel({ onboardingId, modelId: selected });
    if (revision !== modelRevision) return;
    // The host normalizes OpenAI-compatible "models/" prefixes.
    if (!result.ok || !result.modelId || result.modelId !== selected.replace(/^models\//, '')) {
      formError.value = t('setting.ai.modelTestFailed');
      return;
    }
    testedModel.value = selected;
  } catch {
    if (revision === modelRevision) formError.value = t('setting.ai.modelTestFailed');
  } finally {
    if (revision === modelRevision) testingModel.value = false;
  }
}

async function save(): Promise<void> {
  if (!canSave.value) return;
  formError.value = '';
  const name = formName.value.trim();
  const isDefault = formIsDefault.value;
  const current = editingProvider.value;
  const connection = probe.value;
  const defaultModelId = modelId.value;
  saving.value = true;
  try {
    if (!current && connection) {
      await ai.commitProviderOnboarding({
        onboardingId: connection.onboardingId,
        name,
        defaultModelId,
        isDefault,
      });
      toast.success(t('setting.ai.providerCreated'));
    } else if (current) {
      const patch: UpdateAIProviderConfigReq = {};
      if (name !== current.name) patch.name = name;
      if (isDefault !== current.isDefault) patch.isDefault = isDefault;
      // A rejected replacement must not leave unrelated metadata behind. Once
      // consumed, do not replay the handle if only the metadata needs a retry.
      if (connection) {
        await ai.commitProviderReplacement(current.id, {
          onboardingId: connection.onboardingId,
          defaultModelId,
        });
        current.baseUrl = connection.baseUrl;
        formBaseUrl.value = connection.baseUrl;
        formApiKey.value = '';
        invalidateConnection();
        toast.success(t('setting.ai.providerConnectionReplaced'));
      }
      if (Object.keys(patch).length > 0) {
        await ai.updateProvider(current.id, patch);
        if (!connection) toast.success(t('setting.ai.providerUpdated'));
      }
    }
    resetForm();
    dialogOpen.value = false;
  } catch {
    toast.error(t('setting.ai.providerActionFailed'));
  } finally {
    saving.value = false;
  }
}

async function toggleActive(provider: AIProviderConfigClientDTO, next: boolean): Promise<void> {
  try {
    await ai.updateProvider(provider.id, { isActive: next });
  } catch {
    toast.error(t('setting.ai.providerActionFailed'));
  }
}

async function setDefault(provider: AIProviderConfigClientDTO): Promise<void> {
  try {
    await ai.setDefaultProvider(provider.id);
    toast.success(t('setting.ai.providerDefaultUpdated'));
  } catch {
    toast.error(t('setting.ai.providerActionFailed'));
  }
}

async function refreshModels(provider: AIProviderConfigClientDTO): Promise<void> {
  try {
    const snapshot: AIProviderModelCatalogSnapshot = await ai.refreshProviderModels(
      provider.id,
      true,
    );
    toast.success(t('setting.ai.providerModelsSummary', { count: snapshot.models.length }));
  } catch {
    toast.error(t('setting.ai.providerModelsRefreshFailed'));
  }
}

async function remove(provider: AIProviderConfigClientDTO): Promise<void> {
  const confirmed = await useConfirm({
    title: t('setting.agentInstances.deleteProviderConfirmTitle'),
    description: t('setting.agentInstances.deleteProviderConfirmDescription', { count: 0 }),
    confirmText: t('setting.ai.deleteProvider'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (!confirmed) return;
  try {
    await ai.deleteProvider(provider.id);
    toast.success(t('setting.ai.providerDeleted'));
  } catch {
    toast.error(t('setting.ai.providerActionFailed'));
  }
}

function closeDialog(): void {
  if (saving.value) return;
  // Drop the one-time secret as soon as the form closes; it was only ever
  // exchanged for a short-lived onboarding handle.
  resetForm();
  dialogOpen.value = false;
}

onMounted(() => {
  void refreshList();
});
</script>

<template>
  <section data-testid="ai-provider-config-section" class="space-y-3 px-1">
    <header class="flex items-center justify-between gap-3">
      <div class="min-w-0">
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('setting.ai.providerSectionTitle') }}
        </h3>
        <p class="mt-0.5 text-xs text-muted-foreground">
          {{ t('setting.ai.providerSectionDescription') }}
        </p>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        class="h-8 shrink-0 gap-1.5 text-xs"
        :disabled="loading"
        data-testid="ai-provider-config-add"
        @click="openCreate"
      >
        <Plus class="size-3.5" aria-hidden="true" />
        {{ t('setting.ai.addProvider') }}
      </Button>
    </header>

    <p v-if="listError" class="text-xs text-destructive" data-testid="ai-provider-config-error">
      {{ t('setting.ai.providerActionFailed') }}
      <Button
        type="button"
        variant="link"
        size="sm"
        class="h-auto px-1 text-xs"
        data-testid="ai-provider-config-retry"
        @click="refreshList"
        >{{ t('common.retry') }}</Button
      >
    </p>

    <div
      v-else-if="!loading && providers.length === 0"
      class="rounded-lg border border-dashed border-[hsl(var(--border-subtle))] px-4 py-6 text-center"
      data-testid="ai-provider-config-empty"
    >
      <p class="text-sm font-medium text-foreground">{{ t('setting.ai.emptyTitle') }}</p>
      <p class="mt-1 text-xs leading-5 text-muted-foreground">
        {{ t('setting.ai.emptyDescription') }}
      </p>
    </div>

    <div v-else class="divide-y divide-border/60" data-testid="ai-provider-config-list">
      <div
        v-for="provider in providers"
        :key="provider.id"
        class="flex flex-wrap items-center gap-3 py-3"
        :data-testid="`ai-provider-config-item-${provider.id}`"
      >
        <div class="min-w-0 flex-1">
          <div class="flex min-w-0 items-center gap-2">
            <span class="truncate text-[13px] font-semibold text-foreground">{{
              provider.name
            }}</span>
            <Badge v-if="provider.isDefault" variant="secondary">{{
              t('setting.ai.defaultProvider')
            }}</Badge>
            <Badge v-if="!provider.isActive" variant="outline">{{
              t('setting.ai.inactiveProvider')
            }}</Badge>
          </div>
          <p
            class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground"
          >
            <span>{{ providerTypeLabel(provider) }}</span>
            <span aria-hidden="true">·</span>
            <span class="truncate">{{ provider.baseUrl }}</span>
            <span aria-hidden="true">·</span>
            <span
              class="font-mono"
              :title="t('setting.ai.credentialConfigured')"
              :data-testid="`ai-provider-config-credential-${provider.id}`"
              >{{ maskCredential() }}</span
            >
          </p>
          <p v-if="provider.defaultModel" class="mt-0.5 truncate text-[11px] text-muted-foreground">
            {{ t('setting.ai.defaultModelLabel') }}:
            <span class="font-mono">{{ provider.defaultModel }}</span>
          </p>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <Button
            v-if="!provider.isDefault"
            type="button"
            variant="ghost"
            size="sm"
            class="h-7 px-2 text-xs"
            :data-testid="`ai-provider-config-default-${provider.id}`"
            @click="setDefault(provider)"
            >{{ t('setting.ai.setDefaultProvider') }}</Button
          >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="size-7 text-muted-foreground"
            :aria-label="t('setting.ai.refreshModels')"
            :data-testid="`ai-provider-config-refresh-${provider.id}`"
            @click="refreshModels(provider)"
            ><RefreshCw class="size-3.5"
          /></Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="h-7 px-2 text-xs"
            :data-testid="`ai-provider-config-edit-${provider.id}`"
            @click="openEdit(provider)"
            >{{ t('setting.ai.loadIntoForm') }}</Button
          >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            class="size-7 text-muted-foreground"
            :aria-label="t('setting.ai.deleteProvider')"
            :data-testid="`ai-provider-config-delete-${provider.id}`"
            @click="remove(provider)"
            ><Trash2 class="size-3.5"
          /></Button>
          <Switch
            :model-value="provider.isActive"
            :aria-label="t('setting.ai.enableProvider', { name: provider.name })"
            :data-testid="`ai-provider-config-toggle-${provider.id}`"
            @update:model-value="toggleActive(provider, $event)"
          />
        </div>
      </div>
    </div>

    <Dialog :open="dialogOpen" @update:open="!$event && closeDialog()">
      <DialogContent
        data-testid="ai-provider-config-dialog"
        class="flex max-h-[min(90dvh,42rem)] w-[calc(100%-2rem)] max-w-lg flex-col gap-0 overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-background p-0"
      >
        <header class="space-y-1 border-b border-[hsl(var(--border-subtle))] px-5 py-4">
          <DialogTitle class="text-base font-semibold">
            {{
              mode === 'create' ? t('setting.ai.pickerTitle') : t('setting.ai.providerFormTitle')
            }}
          </DialogTitle>
          <DialogDescription class="text-xs text-muted-foreground">
            {{ t('setting.ai.providerFormDescription') }}
          </DialogDescription>
        </header>

        <fieldset
          :disabled="saving"
          class="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto px-5 py-4"
        >
          <div v-if="mode === 'create'" class="space-y-2">
            <Label class="text-xs font-medium">{{ t('setting.ai.pickerTitle') }}</Label>
            <p v-if="catalogLoading" class="text-xs text-muted-foreground">
              {{ t('setting.ai.loadingProviderCatalog') }}
            </p>
            <p v-else-if="catalogError" class="text-xs text-destructive">
              {{ t('setting.ai.providerCatalogFailed') }}
            </p>
            <div
              v-else
              class="flex flex-wrap gap-2"
              role="group"
              :aria-label="t('setting.ai.pickerTitle')"
            >
              <Button
                v-for="entry in catalog"
                :key="entry.id"
                type="button"
                variant="outline"
                size="sm"
                class="h-8 text-xs"
                :class="formCatalogId === entry.id ? 'ring-2 ring-inset ring-primary' : ''"
                :aria-pressed="formCatalogId === entry.id"
                :data-testid="`ai-provider-config-catalog-${entry.id}`"
                @click="selectCatalog(entry)"
                >{{ entry.name }}</Button
              >
            </div>
          </div>

          <div class="space-y-1.5">
            <Label for="ai-provider-config-name" class="text-xs font-medium">{{
              t('setting.ai.providerName')
            }}</Label>
            <Input
              id="ai-provider-config-name"
              v-model="formName"
              :placeholder="t('setting.ai.providerNamePlaceholder')"
              data-testid="ai-provider-config-name"
            />
          </div>

          <div class="space-y-1.5">
            <Label for="ai-provider-config-base-url" class="text-xs font-medium">{{
              t('setting.ai.baseUrl')
            }}</Label>
            <Input
              id="ai-provider-config-base-url"
              v-model="formBaseUrl"
              :disabled="!baseUrlEditable"
              :placeholder="t('setting.ai.providerBaseUrlPlaceholder')"
              data-testid="ai-provider-config-base-url"
            />
            <p class="text-[11px] text-muted-foreground">
              {{ t('setting.agentInstances.endpointHint') }}
            </p>
            <p
              v-if="connectionChangeUnprobed"
              class="text-[11px] text-destructive"
              data-testid="ai-provider-config-base-url-needs-probe"
            >
              {{ t('setting.ai.providerBaseUrlNeedsProbe') }}
            </p>
          </div>

          <div class="space-y-1.5">
            <Label for="ai-provider-config-api-key" class="text-xs font-medium">{{
              t('setting.ai.apiKeyOneTimeHint')
            }}</Label>
            <Input
              id="ai-provider-config-api-key"
              v-model="formApiKey"
              type="password"
              autocomplete="off"
              :placeholder="
                mode === 'edit' && probe
                  ? maskCredential()
                  : t('setting.ai.providerApiKeyPlaceholder')
              "
              data-testid="ai-provider-config-api-key"
            />
          </div>

          <div class="flex items-center justify-between gap-3">
            <Label for="ai-provider-config-default" class="text-xs font-medium">{{
              t('setting.ai.markAsDefault')
            }}</Label>
            <Switch
              id="ai-provider-config-default"
              v-model="formIsDefault"
              data-testid="ai-provider-config-default-switch"
            />
          </div>

          <div class="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              class="h-8 text-xs"
              :disabled="verifying || saving || !canVerify"
              data-testid="ai-provider-config-verify"
              @click="verify"
              >{{
                verifying ? t('setting.ai.probing') : t('setting.ai.probeAndLoadModels')
              }}</Button
            >
            <span
              v-if="verified"
              class="text-xs text-muted-foreground"
              data-testid="ai-provider-config-verified"
              >{{ t('setting.ai.connectionVerified') }}</span
            >
          </div>

          <div v-if="probe" class="space-y-2">
            <Label class="text-xs font-medium">{{ t('setting.ai.modelTitle') }}</Label>
            <p class="text-[11px] text-muted-foreground">{{ t('setting.ai.modelDescription') }}</p>
            <div
              v-if="models.length"
              class="max-h-40 space-y-1 overflow-y-auto"
              role="radiogroup"
              :aria-label="t('setting.ai.modelTitle')"
            >
              <Button
                v-for="model in models"
                :key="model.id"
                type="button"
                variant="ghost"
                size="sm"
                class="flex h-8 w-full items-center justify-between gap-2 px-2 text-xs"
                :class="selectedModelId === model.id ? 'bg-muted' : ''"
                role="radio"
                :aria-checked="selectedModelId === model.id"
                :data-testid="`ai-provider-config-model-${model.id}`"
                @click="selectedModelId = model.id"
              >
                <span class="truncate">{{ model.name || model.id }}</span>
                <Check
                  v-if="selectedModelId === model.id"
                  class="size-3.5 shrink-0"
                  aria-hidden="true"
                />
              </Button>
            </div>
            <Input
              v-else
              v-model="selectedModelId"
              :placeholder="t('setting.ai.manualModelPlaceholder')"
              data-testid="ai-provider-config-manual-model"
            />
            <template v-if="requiresModelTest">
              <p class="text-[11px] text-muted-foreground">
                {{ t('setting.ai.modelTestCostHint') }}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                class="h-8 text-xs"
                :disabled="testingModel || saving || !modelId"
                data-testid="ai-provider-config-test-model"
                @click="testModel"
              >
                {{
                  testingModel ? t('setting.ai.testingModel') : t('setting.ai.testSelectedModel')
                }}
              </Button>
              <span v-if="verified" class="text-xs text-muted-foreground" role="status">
                {{ t('setting.ai.modelTestPassed') }}
              </span>
            </template>
          </div>

          <p
            v-if="formError"
            class="text-xs text-destructive"
            data-testid="ai-provider-config-form-error"
          >
            {{ formError }}
          </p>
        </fieldset>

        <footer
          class="flex items-center justify-end gap-2 border-t border-[hsl(var(--border-subtle))] px-5 py-3"
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            class="h-8 text-xs"
            :disabled="saving"
            data-testid="ai-provider-config-cancel"
            @click="closeDialog"
            >{{ t('common.cancel') }}</Button
          >
          <Button
            type="button"
            size="sm"
            class="h-8 text-xs"
            :disabled="!canSave"
            data-testid="ai-provider-config-save"
            @click="save"
            >{{
              saving
                ? t('setting.ai.savingProvider')
                : mode === 'create'
                  ? t('setting.ai.createProvider')
                  : t('setting.ai.updateProvider')
            }}</Button
          >
        </footer>
      </DialogContent>
    </Dialog>
  </section>
</template>
