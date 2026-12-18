<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderModelsSection.tsx (Vue 3 translation).
// Visibility applies to built-ins. Custom models are managed by their instance editor.
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowDown, ArrowUp, Pencil, Plus, Star, X } from '@lucide/vue';
import { Button, Input, Switch } from '@memoflow/ui-vue-shadcn';
import {
  normalizeCustomModelSlug,
  type CustomModelDefinition,
  type LocalAgentModel,
} from '@memoflow/ai-contracts';
import { isReasoningControl } from '@memoflow/ai-client';
import { sortModelsForProviderInstance } from '@memoflow/ai-client';
import { useNativeModelVisibility } from '../composables/nativeModelVisibility';
import { useModelFavorites } from '../composables/useModelFavorites';

const MAX_CUSTOM_MODEL_LENGTH = 240;

const props = withDefaults(
  defineProps<{
    identity: string;
    instanceId: string;
    connectionId?: string | undefined;
    context?: string | undefined;
    models: readonly LocalAgentModel[];
    disabled: boolean;
    hasCustomModels?: boolean;
    driverKind?: string | undefined;
    customModels?:
      | ReadonlyArray<CustomModelDefinition | { slug: string; name?: string | undefined }>
      | undefined;
    canManageCustomModels?: boolean | undefined;
    onChangeCustomModels?:
      | ((next: ReadonlyArray<CustomModelDefinition>) => Promise<boolean>)
      | undefined;
  }>(),
  {
    connectionId: undefined,
    context: undefined,
    hasCustomModels: false,
    driverKind: undefined,
    customModels: () => [],
    canManageCustomModels: false,
    onChangeCustomModels: undefined,
  },
);

const { t } = useI18n();
const visibility = useNativeModelVisibility(
  () => props.identity,
  () => props.context,
);
const { favoriteSlugs, toggleFavorite } = useModelFavorites(() => props.identity);
const canWritePreferences = computed(() => !props.disabled && visibility.canPersist.value);
const preferences = computed(() => visibility.preferences(props.instanceId));
const hidden = computed(() => new Set(preferences.value.hiddenModels));
const query = ref('');
const failed = ref(false);
// Keep a single toggled row in place until the next bulk toggle or remount.
const placements = ref(new Map<string, boolean>());
watch(
  () => [props.identity, props.instanceId, props.context] as const,
  () => {
    placements.value.clear();
    query.value = '';
    failed.value = false;
  },
);

type ListedModel = Omit<LocalAgentModel, 'isCustom'> & { slug: string; isCustom: boolean };

const customEntries = computed<CustomModelDefinition[]>(() =>
  props.customModels.map((entry) => ({
    slug: entry.slug,
    name: entry.name ?? entry.slug,
    capabilities:
      'capabilities' in entry && entry.capabilities !== undefined ? entry.capabilities : null,
  })),
);

const reportedModels = computed<ListedModel[]>(() => {
  const bySlug = new Map(customEntries.value.map((entry) => [entry.slug, entry] as const));
  const seen = new Set<string>();
  const reported = props.models.map((model) => {
    const custom = bySlug.get(model.id);
    seen.add(model.id);
    return {
      ...model,
      slug: model.id,
      isCustom: Boolean(model.isCustom || custom),
      ...(custom ? { name: custom.name || model.name } : {}),
    };
  });
  for (const custom of customEntries.value) {
    if (seen.has(custom.slug)) continue;
    reported.push({
      id: custom.slug,
      slug: custom.slug,
      name: custom.name || custom.slug,
      isCustom: true,
    });
  }
  return reported;
});

const favoriteKey = (key: string) => ({
  key,
  agentInstanceId: props.instanceId,
  agentKey: 'local:' + (props.connectionId ?? props.instanceId),
});
const favorites = computed(() =>
  visibility.canPersist.value ? favoriteSlugs(favoriteKey('')) : [],
);
const allHidden = computed(() =>
  reportedModels.value.every((model) => model.isCustom || hidden.value.has(model.slug)),
);

function clearFilter(event: KeyboardEvent) {
  if (!query.value || event.isComposing || event.keyCode === 229) return;
  event.stopPropagation();
  query.value = '';
}
function save(ok: boolean) {
  failed.value = !ok;
}
function setVisible(slug: string, visible: boolean | 'indeterminate') {
  if (!canWritePreferences.value || typeof visible !== 'boolean') return;
  if (!placements.value.has(slug)) placements.value.set(slug, hidden.value.has(slug));
  save(visibility.setVisible(props.instanceId, slug, visible));
}
function nextHiddenModelsForBulkToggle(
  models: ReadonlyArray<Pick<ListedModel, 'slug' | 'isCustom'>>,
  hiddenModels: ReadonlyArray<string>,
): string[] {
  const builtInSlugs = models.filter((model) => !model.isCustom).map((model) => model.slug);
  const builtInSlugSet = new Set(builtInSlugs);
  const allBuiltInModelsHidden = builtInSlugs.every((slug) => hiddenModels.includes(slug));

  if (allBuiltInModelsHidden) {
    return hiddenModels.filter((slug) => !builtInSlugSet.has(slug));
  }

  return [...new Set([...hiddenModels, ...builtInSlugs])];
}
function toggleAll() {
  if (!canWritePreferences.value) return;
  placements.value.clear();
  save(
    visibility.setHiddenModels(
      props.instanceId,
      nextHiddenModelsForBulkToggle(reportedModels.value, preferences.value.hiddenModels),
    ),
  );
}

const FILTER_THRESHOLD = 8;

type ModelWithCapabilities = ListedModel & {
  capabilities?: { optionDescriptors?: ReadonlyArray<{ id: string; type: string }> } | null;
};

function hasReasoningControl(model: ModelWithCapabilities): boolean {
  if (
    model.capabilities?.optionDescriptors?.some((descriptor) =>
      isReasoningControl(descriptor as never),
    )
  )
    return true;
  return (model.reasoningEfforts?.length ?? 0) > 0 || Boolean(model.defaultReasoningEffort);
}

function describeModelCapabilities(
  model: ModelWithCapabilities,
  flagMissingReasoning: boolean,
): string[] {
  const labels: string[] = [];
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const hasFastMode =
    descriptors.some(
      (descriptor) =>
        descriptor.id === 'fastMode' ||
        (descriptor.id === 'serviceTier' &&
          descriptor.type === 'select' &&
          ((descriptor as { options?: Array<{ id?: string; label?: string }> }).options ?? []).some(
            (option) => option.id === 'fast' || option.label === 'Fast',
          )),
    ) || (model.serviceTiers?.length ?? 0) > 0;
  if (hasFastMode) labels.push('Fast mode');
  if (
    flagMissingReasoning &&
    !model.isCustom &&
    !['default', 'auto'].includes(model.slug) &&
    model.capabilities &&
    !hasReasoningControl(model)
  ) {
    labels.push('No reasoning');
  }
  return labels;
}

function groupModelsForDisplay<T extends { readonly slug: string; readonly isCustom: boolean }>(
  models: ReadonlyArray<T>,
  options: {
    readonly favoriteModels: ReadonlySet<string>;
    readonly hiddenModels: ReadonlySet<string>;
    readonly modelOrder: ReadonlyArray<string>;
  },
): T[] {
  const ordered = sortModelsForProviderInstance(models, {
    favoriteModels: options.favoriteModels,
    groupFavorites: true,
    modelOrder: options.modelOrder,
  });
  const isHidden = (model: T) => !model.isCustom && options.hiddenModels.has(model.slug);
  return [
    ...ordered.filter((model) => options.favoriteModels.has(model.slug)),
    ...ordered.filter((model) => !options.favoriteModels.has(model.slug) && !isHidden(model)),
    ...ordered.filter((model) => !options.favoriteModels.has(model.slug) && isHidden(model)),
  ];
}

const list = computed(() => {
  const hiddenModelSet = hidden.value;
  const favoriteModels = favorites.value;
  const favoriteModelSet = new Set(favoriteModels);
  const reportedSlugs = new Set(reportedModels.value.map((model) => model.slug));
  // A favorite the provider no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreportedFavoriteModels = favoriteModels.flatMap((slug): ListedModel[] =>
    reportedSlugs.has(slug) ? [] : [{ id: slug, slug, name: slug, isCustom: false }],
  );
  const listedModels = [...reportedModels.value, ...unreportedFavoriteModels];
  const heldPlacements = placements.value;
  const { modelOrder } = preferences.value;
  const filter = query.value;
  const placedHiddenSet = new Set(
    listedModels
      .filter((model) => heldPlacements.get(model.slug) ?? hiddenModelSet.has(model.slug))
      .map((model) => model.slug),
  );
  const displayModels = groupModelsForDisplay(listedModels, {
    favoriteModels: favoriteModelSet,
    hiddenModels: placedHiddenSet,
    modelOrder,
  });
  const favoriteCount = displayModels.filter((model) => favoriteModelSet.has(model.slug)).length;
  const hiddenCount = displayModels.filter(
    (model) => !model.isCustom && hiddenModelSet.has(model.slug),
  ).length;
  const showFilter = reportedModels.value.length > FILTER_THRESHOLD;
  const normalizedFilter = filter.trim().normalize('NFC').toLowerCase();
  const isFiltering = showFilter && normalizedFilter.length > 0;
  const visibleModels = isFiltering
    ? displayModels.filter(
        (model) =>
          model.name.normalize('NFC').toLowerCase().includes(normalizedFilter) ||
          model.slug.normalize('NFC').toLowerCase().includes(normalizedFilter),
      )
    : displayModels;

  const groupOf = (model: (typeof displayModels)[number]) =>
    favoriteModelSet.has(model.slug)
      ? 'favorite'
      : !model.isCustom && placedHiddenSet.has(model.slug)
        ? 'hidden'
        : 'visible';
  const handleMove = (slug: string, direction: -1 | 1) => {
    if (!canWritePreferences.value || isFiltering) return;
    const index = displayModels.findIndex((model) => model.slug === slug);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= displayModels.length) return;
    if (groupOf(displayModels[index]!) !== groupOf(displayModels[nextIndex]!)) return;
    const next = displayModels.map((model) => model.slug);
    [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
    save(visibility.setModelOrder(props.instanceId, next));
  };

  return {
    showFilter,
    favoriteCount,
    hiddenCount,
    handleMove,
    isFiltering,
    flagMissingReasoning: reportedModels.value.some((model) =>
      hasReasoningControl(model as unknown as ModelWithCapabilities),
    ),
    rows: visibleModels.map((model, index) => {
      const previousModel = visibleModels[index - 1];
      const nextModel = visibleModels[index + 1];
      const group = groupOf(model);
      return {
        model,
        reported: reportedSlugs.has(model.slug),
        group,
        startsGroup: !previousModel || groupOf(previousModel) !== group,
        canMoveUp: !isFiltering && previousModel !== undefined && groupOf(previousModel) === group,
        canMoveDown: !isFiltering && nextModel !== undefined && groupOf(nextModel) === group,
      };
    }),
  };
});

// Custom model management (upstream ProviderModelsSection + CustomModelEditor behavior).
const customInput = ref('');
const isAdding = ref(false);
const isSaving = ref(false);
const customError = ref<string | null>(null);
const editingSlug = ref<string | null>(null);
const editSlug = ref('');
const editName = ref('');
const editSaving = ref(false);
let addAttempt = 0;
let editAttempt = 0;
const listRef = ref<HTMLElement | null>(null);
let scrollToSlug: string | null = null;

const canManageCustom = computed(
  () =>
    props.canManageCustomModels &&
    props.driverKind !== 'antigravity' &&
    typeof props.onChangeCustomModels === 'function',
);

async function saveCustomModels(next: ReadonlyArray<CustomModelDefinition>): Promise<boolean> {
  if (!props.onChangeCustomModels) return false;
  try {
    return await props.onChangeCustomModels(next);
  } catch {
    return false;
  }
}

async function handleAddCustomModel() {
  if (!canManageCustom.value || isSaving.value) return;
  const normalized = normalizeCustomModelSlug(customInput.value);
  if (!normalized) {
    customError.value = 'Enter a model slug.';
    return;
  }
  if (reportedModels.value.some((model) => !model.isCustom && model.slug === normalized)) {
    customError.value = 'That model is already built in.';
    return;
  }
  if (normalized.length > MAX_CUSTOM_MODEL_LENGTH) {
    customError.value = `Model slugs must be ${MAX_CUSTOM_MODEL_LENGTH} characters or less.`;
    return;
  }
  if (customEntries.value.some((entry) => entry.slug === normalized)) {
    customError.value = 'That custom model is already saved.';
    return;
  }
  const attempt = ++addAttempt;
  isSaving.value = true;
  const saved = await saveCustomModels([
    ...customEntries.value,
    { slug: normalized, name: normalized, capabilities: null },
  ]);
  isSaving.value = false;
  if (!saved || attempt !== addAttempt) return;
  scrollToSlug = normalized;
  query.value = '';
  customInput.value = '';
  customError.value = null;
  isAdding.value = false;
}

function cancelAddCustomModel() {
  addAttempt += 1;
  customInput.value = '';
  customError.value = null;
  isAdding.value = false;
}

function removeCustomModel(slug: string) {
  if (!canManageCustom.value) return;
  if (editingSlug.value === slug) {
    editAttempt += 1;
    editingSlug.value = null;
  }
  const next = customEntries.value.filter((entry) => entry.slug !== slug);
  void saveCustomModels(next);
  if (favoriteSlugs(favoriteKey('')).includes(slug)) toggleFavorite(favoriteKey(slug));
  const order = preferences.value.modelOrder.filter((model) => model !== slug);
  if (order.length) visibility.setModelOrder(props.instanceId, order);
  customError.value = null;
}

function startEditCustomModel(slug: string) {
  if (!canManageCustom.value) return;
  editAttempt += 1;
  const entry = customEntries.value.find((candidate) => candidate.slug === slug);
  if (!entry) return;
  editSlug.value = entry.slug;
  editName.value = entry.name;
  editingSlug.value = slug;
}

async function handleSaveEdit() {
  if (!canManageCustom.value || !editingSlug.value) return;
  const current = customEntries.value.find((entry) => entry.slug === editingSlug.value);
  if (!current) return;
  const normalizedSlug = normalizeCustomModelSlug(editSlug.value);
  if (!normalizedSlug) {
    customError.value = 'Enter a model slug.';
    return;
  }
  if (
    normalizedSlug !== current.slug &&
    reportedModels.value.some((model) => !model.isCustom && model.slug === normalizedSlug)
  ) {
    customError.value = 'That model is already built in.';
    return;
  }
  if (
    normalizedSlug !== current.slug &&
    customEntries.value.some((entry) => entry.slug === normalizedSlug)
  ) {
    customError.value = 'That custom model is already saved.';
    return;
  }
  const attempt = ++editAttempt;
  editSaving.value = true;
  const saved = await saveCustomModels(
    customEntries.value.map((entry) =>
      entry.slug === current.slug
        ? {
            slug: normalizedSlug,
            name: editName.value.trim() || normalizedSlug,
            capabilities: entry.capabilities,
          }
        : entry,
    ),
  );
  editSaving.value = false;
  if (saved && attempt === editAttempt) editingSlug.value = null;
}

function cancelEdit() {
  editAttempt += 1;
  editingSlug.value = null;
  customError.value = null;
}

watch(
  () => list.value.rows.map((row) => row.model.slug).join('\u0000'),
  async () => {
    if (scrollToSlug === null) return;
    await nextTick();
    const row = listRef.value?.querySelector<HTMLElement>(
      `[data-model-slug="${CSS.escape(scrollToSlug)}"]`,
    );
    if (!row) return;
    scrollToSlug = null;
    row.scrollIntoView?.({ block: 'nearest' });
  },
);
</script>

<template>
  <div class="min-w-0 border-t border-border pt-3 lg:flex lg:h-full lg:min-h-0 lg:flex-col">
    <div class="flex flex-wrap items-center gap-2">
      <Input
        v-if="list.showFilter"
        v-model="query"
        type="search"
        :placeholder="t('setting.ai.filterModels')"
        :aria-label="t('setting.ai.filterModels')"
        data-testid="ai-native-model-filter"
        class="h-8 w-44 max-w-full text-xs"
        @keydown.esc="clearFilter"
      />
      <Button
        v-if="reportedModels.some((model) => !model.isCustom)"
        type="button"
        variant="ghost"
        size="sm"
        class="h-7 px-2 text-xs text-muted-foreground"
        data-testid="ai-native-model-bulk"
        :disabled="!canWritePreferences"
        @click="toggleAll"
      >
        {{ t(allHidden ? 'setting.ai.enableAllModels' : 'setting.ai.disableAllModels') }}
      </Button>
      <span class="text-xs text-muted-foreground"
        >{{ t('setting.ai.modelCount', { count: reportedModels.length })
        }}<template v-if="list.favoriteCount">
          · {{ t('setting.ai.favoriteCount', { count: list.favoriteCount }) }}</template
        ><template v-if="list.hiddenCount">
          · {{ t('setting.ai.hiddenCount', { count: list.hiddenCount }) }}</template
        ></span
      >
      <Button
        v-if="canManageCustom && !isAdding"
        type="button"
        size="sm"
        variant="ghost"
        class="ml-auto h-7 px-2 text-xs text-muted-foreground"
        data-testid="ai-custom-model-add"
        :disabled="disabled || customEntries.length >= 100"
        @click="
          customError = null;
          isAdding = true;
        "
      >
        <Plus class="size-3" />
        {{ t('setting.agentInstances.addCustomModel') }}
      </Button>
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <slot name="toolbar-actions" />
      </div>
    </div>
    <p
      v-if="!reportedModels.length && !favorites.length && !hasCustomModels"
      class="mt-2 text-xs leading-5 text-muted-foreground"
    >
      {{ t('setting.ai.modelInventoryHint') }}
    </p>
    <template v-else-if="reportedModels.length || favorites.length">
      <p
        v-if="!visibility.canPersist.value"
        data-testid="ai-native-model-visibility-unavailable"
        class="mt-2 text-xs leading-5 text-muted-foreground"
      >
        {{ t('setting.ai.modelVisibilityContextUnavailable') }}
      </p>
      <p v-if="failed" role="alert" class="mt-2 text-xs text-destructive">
        {{ t('setting.ai.modelPreferenceError') }}
      </p>
      <p v-if="!list.rows.length" class="py-3 text-xs text-muted-foreground">
        {{ t('setting.ai.noModelsMatch') }}
      </p>
      <div
        ref="listRef"
        class="mt-2 -mx-2 max-h-64 space-y-0.5 overflow-y-auto lg:max-h-none lg:min-h-0 lg:flex-1"
      >
        <template
          v-for="{ model, reported, group, startsGroup, canMoveUp, canMoveDown } in list.rows"
          :key="model.id"
        >
          <p
            v-if="startsGroup && (group !== 'visible' || list.favoriteCount)"
            class="px-2 pb-1 pt-3 text-[11px] font-medium text-muted-foreground first:pt-1"
          >
            {{
              group === 'favorite'
                ? t('setting.ai.favoriteModels')
                : group === 'hidden'
                  ? t('setting.ai.hiddenModels')
                  : t('setting.ai.otherModels')
            }}
          </p>
          <div
            :data-model-slug="model.slug"
            class="grid h-8 min-h-8 grid-cols-[1.5rem_minmax(0,1fr)_auto_minmax(5.5rem,auto)_auto] items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/30"
            :class="{ 'opacity-50': group === 'hidden' }"
            data-testid="ai-native-model"
          >
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="size-6 shrink-0"
              :aria-label="
                t(
                  group === 'favorite'
                    ? 'aiAssistant.composer.unfavorite'
                    : 'aiAssistant.composer.favorite',
                ) +
                ' ' +
                model.name
              "
              :aria-pressed="group === 'favorite'"
              :data-testid="'ai-native-model-favorite:' + model.id"
              :disabled="!canWritePreferences"
              @click="toggleFavorite(favoriteKey(model.slug))"
            >
              <Star
                class="size-3.5"
                :class="{ 'fill-current text-primary': group === 'favorite' }"
              />
            </Button>
            <div class="flex min-w-0 items-baseline gap-2 overflow-hidden">
              <span class="max-w-full shrink-0 truncate font-medium" :title="model.name">
                {{ model.name }}
              </span>
              <span
                v-if="model.name !== model.id"
                class="min-w-0 truncate font-mono text-[11px] text-muted-foreground/70"
                :title="model.id"
                data-testid="ai-native-model-id"
              >
                {{ model.id }}
              </span>
              <span v-else class="sr-only" data-testid="ai-native-model-id">
                {{ model.id }}
              </span>
              <span v-if="model.isCustom" class="shrink-0 text-[11px] text-muted-foreground/70">
                {{ t('setting.agentInstances.customModel') }}
              </span>
            </div>
            <div class="hidden items-center gap-1.5 text-[11px] text-muted-foreground/70 sm:flex">
              <span
                v-if="model.reasoningEfforts?.length"
                :title="model.reasoningEfforts.join(', ')"
                data-testid="ai-native-model-reasoning"
                >{{ t('setting.ai.modelReasoning') }}</span
              >
              <span
                v-if="model.serviceTiers?.length"
                :title="model.serviceTiers.map((tier) => tier.name).join(', ')"
                data-testid="ai-native-model-service-tier"
                >{{ t('setting.ai.modelServiceTiers') }}</span
              >
              <span
                v-for="label in describeModelCapabilities(
                  model as unknown as ModelWithCapabilities,
                  list.flagMissingReasoning,
                )"
                :key="label"
                class="hidden sm:inline"
                >{{ label }}</span
              >
            </div>
            <div class="flex shrink-0 items-center justify-end gap-0.5">
              <template v-if="group !== 'hidden'">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="size-6 shrink-0"
                  :aria-label="t('setting.ai.moveModelUp', { name: model.name })"
                  :data-testid="'ai-native-model-up:' + model.id"
                  :disabled="!canWritePreferences || !canMoveUp || list.isFiltering"
                  @click="list.handleMove(model.slug, -1)"
                >
                  <ArrowUp class="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="size-6 shrink-0"
                  :aria-label="t('setting.ai.moveModelDown', { name: model.name })"
                  :data-testid="'ai-native-model-down:' + model.id"
                  :disabled="!canWritePreferences || !canMoveDown || list.isFiltering"
                  @click="list.handleMove(model.slug, 1)"
                >
                  <ArrowDown class="size-3.5" />
                </Button>
              </template>
              <template v-if="model.isCustom">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="size-6 shrink-0"
                  :aria-label="`Edit ${model.slug}`"
                  :disabled="!canManageCustom"
                  :data-testid="'ai-native-model-edit:' + model.id"
                  @click="startEditCustomModel(model.slug)"
                >
                  <Pencil class="size-3.5" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  class="size-6 shrink-0"
                  :aria-label="`Remove ${model.slug}`"
                  :disabled="!canManageCustom"
                  :data-testid="'ai-native-model-remove:' + model.id"
                  @click="removeCustomModel(model.slug)"
                >
                  <X class="size-3.5" />
                </Button>
              </template>
            </div>
            <span v-if="!reported" class="shrink-0 text-[11px] text-muted-foreground">{{
              t('setting.ai.unreportedFavorite')
            }}</span>
            <Switch
              v-else-if="!model.isCustom"
              class="shrink-0 scale-90"
              :model-value="!hidden.has(model.id)"
              :disabled="!canWritePreferences"
              :aria-label="t('setting.ai.showModelNamed', { name: model.name })"
              :data-testid="'ai-native-model-visible:' + model.id"
              @update:model-value="setVisible(model.id, $event)"
            />
            <Switch
              v-else
              class="shrink-0 scale-90 opacity-60"
              :model-value="true"
              :disabled="true"
              :aria-label="t('setting.ai.showModelNamed', { name: model.name })"
            />
          </div>
          <div
            v-if="editingSlug === model.slug"
            class="mx-2 my-1 grid gap-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs"
            :data-testid="'ai-native-model-editor:' + model.id"
          >
            <label class="grid gap-1">
              <span class="text-muted-foreground">{{ t('setting.agentInstances.modelSlug') }}</span>
              <Input
                v-model="editSlug"
                aria-label="Model ID"
                :maxlength="240"
                class="h-8 min-w-0 font-mono text-xs"
                data-testid="ai-custom-model-edit-slug"
              />
            </label>
            <label class="grid gap-1">
              <span class="text-muted-foreground">{{
                t('setting.agentInstances.customModelName')
              }}</span>
              <Input
                v-model="editName"
                aria-label="Display name"
                :maxlength="240"
                class="h-8 min-w-0 text-xs"
                data-testid="ai-custom-model-edit-name"
              />
            </label>
            <div class="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                class="h-8"
                :disabled="editSaving"
                data-testid="ai-custom-model-edit-save"
                @click="handleSaveEdit"
              >
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" class="h-8" @click="cancelEdit">
                Cancel
              </Button>
            </div>
          </div>
        </template>
      </div>
    </template>

    <div v-if="canManageCustom && isAdding" class="mt-3 flex flex-col gap-2 sm:flex-row">
      <Input
        v-model="customInput"
        :aria-label="'Model ID'"
        :aria-invalid="customError !== null || undefined"
        :aria-describedby="customError ? 'ai-custom-model-error' : undefined"
        :readonly="isSaving"
        :placeholder="driverKind ? 'model-slug' : 'model-slug'"
        spellcheck="false"
        class="h-8 min-w-0 flex-1 font-mono text-xs"
        data-testid="ai-custom-model-input"
        @update:model-value="
          () => {
            if (customError) customError = null;
          }
        "
        @keydown.esc.prevent.stop="cancelAddCustomModel"
        @keydown.enter.prevent="handleAddCustomModel"
      />
      <div class="flex shrink-0 gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          class="h-8"
          :disabled="isSaving"
          data-testid="ai-custom-model-submit"
          @click="handleAddCustomModel"
        >
          Add
        </Button>
        <Button type="button" size="sm" variant="ghost" class="h-8" @click="cancelAddCustomModel">
          Cancel
        </Button>
      </div>
    </div>
    <p
      v-if="customError"
      id="ai-custom-model-error"
      role="alert"
      class="mt-2 text-xs text-destructive"
    >
      {{ customError }}
    </p>
    <slot name="custom-models" />
  </div>
</template>
