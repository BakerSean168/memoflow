<script setup lang="ts">
// T3 Code e783df705, apps/web/src/components/settings/ProviderModelsSection.tsx.
// Visibility applies to built-ins. Custom models are managed by their instance editor.
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowDown, ArrowUp, Star } from '@lucide/vue';
import { Button, Input, Switch } from '@memoflow/ui-vue-shadcn';
import type { LocalAgentModel } from '@memoflow/ai-contracts';
import { sortModelsForProviderInstance } from '../t3-parity/model-ordering';
import { useNativeModelVisibility } from '../composables/nativeModelVisibility';
import { useModelFavorites } from '../composables/useModelFavorites';

const props = defineProps<{
  identity: string;
  instanceId: string;
  connectionId?: string | undefined;
  context?: string | undefined;
  models: readonly LocalAgentModel[];
  disabled: boolean;
  hasCustomModels?: boolean;
}>();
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
const models = computed<ListedModel[]>(() =>
  props.models.map((model) => ({ ...model, slug: model.id, isCustom: Boolean(model.isCustom) })),
);
const favoriteKey = (key: string) => ({
  key,
  agentInstanceId: props.instanceId,
  agentKey: 'local:' + (props.connectionId ?? props.instanceId),
});
const favorites = computed(() =>
  visibility.canPersist.value ? favoriteSlugs(favoriteKey('')) : [],
);
const allHidden = computed(() =>
  models.value.every((model) => model.isCustom || hidden.value.has(model.slug)),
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
function toggleAll() {
  if (!canWritePreferences.value) return;
  placements.value.clear();
  save(
    visibility.setHiddenModels(
      props.instanceId,
      nextHiddenModelsForBulkToggle(models.value, preferences.value.hiddenModels),
    ),
  );
}

const FILTER_THRESHOLD = 8;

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

const list = computed(() => {
  const hiddenModelSet = hidden.value;
  const favoriteModels = favorites.value;
  const favoriteModelSet = new Set(favoriteModels);
  const reportedSlugs = new Set(models.value.map((model) => model.slug));
  // A favorite the provider no longer reports (disabled, signed out, model removed)
  // still needs a row, or its star could never be cleared.
  const unreportedFavoriteModels = favoriteModels.flatMap((slug): ListedModel[] =>
    reportedSlugs.has(slug) ? [] : [{ id: slug, slug, name: slug, isCustom: false }],
  );
  const listedModels = [...models.value, ...unreportedFavoriteModels];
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
  const showFilter = models.value.length > FILTER_THRESHOLD;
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
</script>

<template>
  <div class="min-w-0 border-t border-border pt-3">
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
        v-if="models.some((model) => !model.isCustom)"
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
        >{{ t('setting.ai.modelCount', { count: models.length })
        }}<template v-if="list.favoriteCount">
          · {{ t('setting.ai.favoriteCount', { count: list.favoriteCount }) }}</template
        ><template v-if="list.hiddenCount">
          · {{ t('setting.ai.hiddenCount', { count: list.hiddenCount }) }}</template
        ></span
      >
      <div class="ml-auto flex shrink-0 items-center gap-1">
        <slot name="toolbar-actions" />
      </div>
    </div>
    <p
      v-if="!models.length && !favorites.length && !hasCustomModels"
      class="mt-2 text-xs leading-5 text-muted-foreground"
    >
      {{ t('setting.ai.modelInventoryHint') }}
    </p>
    <template v-else-if="models.length || favorites.length">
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
      <div class="mt-2 space-y-0.5">
        <template
          v-for="{ model, reported, group, startsGroup, canMoveUp, canMoveDown } in list.rows"
          :key="model.id"
        >
          <p
            v-if="startsGroup && (group !== 'visible' || list.favoriteCount)"
            class="px-2 pb-1 pt-3 text-[11px] font-medium text-muted-foreground first:pt-1"
          >
            {{
              t(
                group === 'favorite'
                  ? 'setting.ai.favoriteModels'
                  : group === 'hidden'
                    ? 'setting.ai.hiddenModels'
                    : 'setting.ai.otherModels',
              )
            }}
          </p>
          <div
            class="grid min-h-8 grid-cols-[1.5rem_minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md px-2 py-1 text-xs transition-colors hover:bg-muted/30"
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
            </div>
            <div class="flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                class="size-6 shrink-0"
                :aria-label="t('setting.ai.moveModelUp', { name: model.name })"
                :data-testid="'ai-native-model-up:' + model.id"
                :disabled="!canWritePreferences || !canMoveUp"
                @click="list.handleMove(model.slug, -1)"
                ><ArrowUp class="size-3.5"
              /></Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                class="size-6 shrink-0"
                :aria-label="t('setting.ai.moveModelDown', { name: model.name })"
                :data-testid="'ai-native-model-down:' + model.id"
                :disabled="!canWritePreferences || !canMoveDown"
                @click="list.handleMove(model.slug, 1)"
                ><ArrowDown class="size-3.5"
              /></Button>
            </div>
            <span
              v-if="!reported"
              class="shrink-0 text-[11px] text-muted-foreground"
              >{{ t('setting.ai.unreportedFavorite') }}</span
            >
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
        </template>
      </div>
    </template>
    <slot name="custom-models" />
  </div>
</template>
