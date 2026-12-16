<script setup lang="ts">
import { computed, nextTick, onUpdated, ref, useId, watch } from 'vue';
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  LockKeyhole,
  Search,
  Lock,
  PenLine,
  Plus,
  Sparkles,
  ShieldOff,
  Star,
  Zap,
} from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { Popover, PopoverContent, PopoverTrigger } from '@memoflow/ui-vue-shadcn';
import {
  AIChatPermissionModeSchema,
  HANDOFF_SELECTION_LIMIT,
  resolveCompatibleRuntimeMode,
} from '@memoflow/ai-contracts';
import type {
  AIChatPermissionMode,
  AgentDriverKind,
  LocalAgentModelOptions,
} from '@memoflow/ai-contracts';
import type { ComposerModel, ModelCatalog } from '../composables/useAIModelCatalog';
import { rankModelPickerSearch } from '../t3-parity/model-search';
import { providerModelKey, sortProviderModelItems } from '../t3-parity/model-ordering';
import { modelIdentity, useModelFavorites } from '../composables/useModelFavorites';
import { aiUiHost } from '../ai-ui-host';
import AgentDriverIcon from './AgentDriverIcon.vue';
import ProviderInstanceIcon from './ProviderInstanceIcon.vue';
import { shouldShowInstanceBadge } from '../t3-parity/provider-instance-display';
import AIModelTraitsPanel from './AIModelTraitsPanel.vue';

interface ComposerAgentOption {
  id: string;
  name: string;
  driver: AgentDriverKind;
  enabled: boolean;
  configured: boolean;
  accentColor?: string;
  supportedRuntimeModes?: readonly AIChatPermissionMode[];
  switchBlockedReason?: 'incompatible' | 'busy' | 'loading';
}
const props = defineProps<{
  agents: ComposerAgentOption[];
  canAddProvider?: boolean;
  selectedAgentId: string;
  models: ComposerModel[];
  catalog?: ModelCatalog;
  selectedModelKey: string;
  nativeModelOptions?: LocalAgentModelOptions;
  native: boolean;
  hasConversationHistory?: boolean;
  hasNativeConversation?: boolean;
  permissionMode?: AIChatPermissionMode;
  disabled: boolean;
  loading?: boolean;
}>();
const emit = defineEmits<{
  refresh: [];
  /**
   * Commit a model. `option` carries a level chosen on a *previewed* model: the
   * picker's options column follows the browsed Agent immediately, so a level
   * chosen before its model is committed is applied in the same commit.
   */
  selectModel: [
    modelKey: string,
    agentId: string,
    option?: { kind: keyof LocalAgentModelOptions; value: string },
  ];
  switchWithHistory: [modelKey: string, agentId: string];
  modelOption: [kind: keyof LocalAgentModelOptions, value?: string];
  settings: [];
  addProvider: [];
  permission: [mode: AIChatPermissionMode];
}>();
const { t } = useI18n();
const resolveIdentityScope = aiUiHost.useServerStateIdentityScope();
const { isFavorite, toggleFavorite } = useModelFavorites(resolveIdentityScope);
const openMenu = ref<'models' | null>(null);
const permissionMenuOpen = ref(false);
const search = ref('');
const isSearching = computed(() => search.value.trim().length > 0);
const activeSection = ref('favorites');
const modelListId = useId();
const highlightedModelKey = ref<string | null>(null);
watch([search, activeSection, openMenu], () => {
  highlightedModelKey.value = null;
});
const searchInput = ref<HTMLInputElement | null>(null);
const modelList = ref<HTMLElement | null>(null);
const sidebar = ref<HTMLElement | null>(null);
const traitsPanel = ref<InstanceType<typeof AIModelTraitsPanel> | null>(null);
const indicatorTop = ref<number | null>(null);
const pendingTraitFocus = ref(false);

const currentAgent = computed(() =>
  props.agents.find((agent) => agent.id === props.selectedAgentId),
);
const selectedModel = computed(() =>
  props.models.find(
    (model) => model.key === props.selectedModelKey && model.agentKey === props.selectedAgentId,
  ),
);
defineExpose({
  openModelPicker() {
    if (!props.disabled) setMenu('models', true);
  },
});
const enabledAgents = computed(() => props.agents.filter((agent) => agent.enabled));
const instanceBadges = computed(() => {
  const entries = props.agents.map((agent) => ({ ...agent, driverKind: agent.driver }));
  return new Map(entries.map((entry) => [entry.id, shouldShowInstanceBadge(entry, entries)]));
});
// With the builtin runtime retired, the composer never surfaces a "provider
// unavailable" prompt beyond the case where no Agent is enabled at all; the
// native model picker owns its own empty/unavailable states.
const providerUnavailable = computed(() => !props.loading && !enabledAgents.value.length);
const unavailableSelection = computed(
  () =>
    !props.loading &&
    props.native &&
    Boolean(props.selectedModelKey && props.selectedAgentId) &&
    (!currentAgent.value?.enabled || !selectedModel.value),
);
const unavailableSelectionLabel = computed(() =>
  t('aiAssistant.composer.selectedModelUnavailable', {
    model: props.selectedModelKey,
    agent: currentAgent.value
      ? instanceName(currentAgent.value)
      : t('aiAssistant.composer.selectedAgent'),
  }),
);
const browsedCatalog = computed(() =>
  Object.values(props.catalog ?? {}).find((entry) => entry.agentKey === activeSection.value),
);
const browseLoading = computed(() =>
  browsedCatalog.value
    ? ['idle', 'loading'].includes(browsedCatalog.value.status)
    : Boolean(props.loading),
);
const emptyMessage = computed(() => {
  if (isSearching.value) return t('aiAssistant.composer.noSearchResults');
  if (browseLoading.value) return t('aiAssistant.composer.loadingModels');
  if (activeSection.value === 'favorites') return t('aiAssistant.composer.noFavorites');
  if (browsedAgent.value?.switchBlockedReason) return blockedMessage(browsedAgent.value);
  const reason = browsedCatalog.value?.reason;
  return reason
    ? t('aiAssistant.composer.catalogReason.' + reason)
    : t('aiAssistant.composer.noAvailableModels');
});
const hasReasoningChoices = computed(
  () => (selectedModel.value?.reasoningEfforts?.length ?? 0) > 1,
);
const hasModelTraits = computed(
  () =>
    !providerUnavailable.value &&
    props.native &&
    Boolean(hasReasoningChoices.value || selectedModel.value?.serviceTiers?.length),
);
const selectedEffort = computed(
  () =>
    props.nativeModelOptions?.reasoningEffort ?? selectedModel.value?.defaultReasoningEffort ?? '',
);
const selectedServiceTier = computed(
  () =>
    props.nativeModelOptions?.serviceTier ?? selectedModel.value?.defaultServiceTier ?? 'default',
);
const traitsLabel = computed(
  () =>
    (hasReasoningChoices.value ? selectedEffort.value : '') ||
    (selectedServiceTier.value !== 'default'
      ? selectedServiceTier.value
      : t('aiAssistant.composer.defaultOptions')),
);
const instanceName = (agent: ComposerAgentOption) => {
  const duplicates = props.agents.filter((item) => item.name === agent.name).length;
  return duplicates > 1 ? agent.name + ' · ' + agent.id.replace(/^(agent|local):/, '') : agent.name;
};
const agentsById = computed(() => new Map(enabledAgents.value.map((agent) => [agent.id, agent])));
const visibleModels = computed(() => {
  const agents = agentsById.value;
  const candidates = props.models.filter((model) => agents.has(model.agentKey));
  if (isSearching.value) {
    return rankModelPickerSearch(candidates, search.value, (model) => {
      const agent = agents.get(model.agentKey)!;
      return {
        name: model.modelName,
        slug: model.modelId,
        subProvider: model.providerName,
        driverKind: agent.driver,
        providerDisplayName: agent.name + ' ' + agent.id,
        isFavorite: isFavorite(model),
      };
    });
  }

  const favoritesSet = new Set<string>();
  const result = candidates.flatMap((model) => {
    const instanceId = model.agentKey;
    const slug = model.key;
    const favorite = isFavorite(model);
    if (activeSection.value === 'favorites' ? !favorite : instanceId !== activeSection.value)
      return [];
    if (favorite) favoritesSet.add(providerModelKey(instanceId, slug));
    return [{ model, instanceId, slug }];
  });
  return sortProviderModelItems(result, {
    favoriteModelKeys: favoritesSet,
    groupFavorites: activeSection.value !== 'favorites',
    instanceOrder: activeSection.value === 'favorites' ? [...agents.keys()] : [],
  }).map((item) => item.model);
});
const browsedAgent = computed(() => props.agents.find((entry) => entry.id === activeSection.value));
/**
 * The model the options column describes. T3-aligned: the column follows the
 * committed selection while browsing, so the current model's levels stay
 * directly adjustable without re-clicking its model row. Only an Agent section
 * without any committed model previews that Agent's default/first model. Favorites and
 * search keep the committed selection because no single Agent owns those rows.
 */
const browsedModel = computed<ComposerModel | undefined>(() => {
  const agent = browsedAgent.value;
  // Favorites and search span Agents, so only the committed model describes them.
  if (!agent || isSearching.value) return selectedModel.value;
  const agentModels = props.models.filter((model) => model.agentKey === agent.id);
  // T3-aligned fixed spec: choosing an Agent drives the model list *and* the
  // options column. The column shows the committed model when it belongs to this
  // Agent, otherwise that Agent's default/first model — never the previous
  // Agent's model, and never an empty column waiting for a model click.
  return (
    agentModels.find(
      (model) => model.key === props.selectedModelKey && model.agentKey === props.selectedAgentId,
    ) ??
    agentModels.find((model) => model.key === props.selectedModelKey) ??
    agentModels[0]
  );
});
const browsedModelCommitted = computed(
  () => Boolean(browsedModel.value) && browsedModel.value === selectedModel.value,
);
const browsedEffort = computed(() => {
  const model = browsedModel.value;
  if (!model) return '';
  if (browsedModelCommitted.value)
    return props.nativeModelOptions?.reasoningEffort ?? model.defaultReasoningEffort ?? '';
  return model.defaultReasoningEffort ?? model.reasoningEfforts?.[0] ?? '';
});
const browsedServiceTier = computed(() => {
  const model = browsedModel.value;
  if (!model) return 'default';
  if (browsedModelCommitted.value)
    return props.nativeModelOptions?.serviceTier ?? model.defaultServiceTier ?? 'default';
  return model.defaultServiceTier ?? 'default';
});
/**
 * The options column is always interactive: a level chosen on a previewed model
 * commits that model with the level in one action (see `chooseTrait`).
 */
const lockedTraitsHint = computed(() => '');
const speedOptions = computed(() => {
  // Service tiers are discovered model parameters, like reasoning levels.
  const tiers = browsedModel.value?.serviceTiers ?? [];
  return tiers.length
    ? [
        { id: 'default', label: t('aiAssistant.composer.standardMode') },
        ...tiers.map((tier) => ({ id: tier.id, label: tier.name })),
      ]
    : [];
});
const permissionOptions = computed(() => {
  const supported = currentAgent.value?.supportedRuntimeModes;
  return AIChatPermissionModeSchema.options
    .filter((mode) => !supported || supported.includes(mode))
    .map((id) => ({
      id,
      label: t('aiAssistant.composer.runtimeModes.' + id + '.label'),
      hint: t('aiAssistant.composer.runtimeModes.' + id + '.hint'),
      icon: {
        'approval-required': Lock,
        'auto-accept-edits': PenLine,
        auto: Sparkles,
        'full-access': ShieldOff,
      }[id],
    }));
});
const permissionValue = computed(() =>
  resolveCompatibleRuntimeMode(
    props.permissionMode ?? 'approval-required',
    permissionOptions.value.map((option) => option.id),
  ),
);
const permissionLabel = computed(
  () => permissionOptions.value.find((option) => option.id === permissionValue.value)?.label ?? '',
);
const permissionIcon = computed(
  () => permissionOptions.value.find((option) => option.id === permissionValue.value)?.icon ?? Lock,
);
const previewPermission = ref<AIChatPermissionMode | null>(null);
const permissionPreview = computed(
  () =>
    permissionOptions.value.find(
      (option) => option.id === (previewPermission.value ?? permissionValue.value),
    ) ?? permissionOptions.value[0],
);
watch(permissionMenuOpen, () => {
  previewPermission.value = null;
});
const canAdjustBrowsed = computed(() => Boolean(browsedModel.value) && !props.disabled);

function chooseTrait(kind: keyof LocalAgentModelOptions, value?: string) {
  if (!canAdjustBrowsed.value) return;
  const model = browsedModel.value;
  if (!model) return;
  if (!browsedModelCommitted.value) {
    // Previewed model: commit it together with the chosen level so the click is
    // never lost and the Agent switch carries the user's intent.
    if (value) emit('selectModel', model.key, model.agentKey, { kind, value });
    else emit('selectModel', model.key, model.agentKey);
    return;
  }
  emit('modelOption', kind, value);
}
function chooseSpeed(value: string) {
  if (!canAdjustBrowsed.value || value === browsedServiceTier.value) return;
  const model = browsedModel.value;
  if (!model) return;
  if (!browsedModelCommitted.value) {
    emit('selectModel', model.key, model.agentKey, { kind: 'serviceTier', value });
    return;
  }
  emit('modelOption', 'serviceTier', value);
}
function movePermissionFocus(event: KeyboardEvent) {
  if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
  const target = event.currentTarget as HTMLElement;
  const rows = Array.from(
    target.parentElement?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
  );
  const index = rows.indexOf(target as HTMLButtonElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? rows.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : -1) + rows.length) % rows.length;
  event.preventDefault();
  rows[next]?.focus();
}
function selectPermission(mode: AIChatPermissionMode) {
  permissionMenuOpen.value = false;
  if (props.disabled || mode === permissionValue.value) return;
  emit('permission', mode);
}
// T3 keeps cached rows selectable while a catalog refresh or a model commit
// is in flight. Disabling the clicked row drops focus, which closes the
// popover as an outside interaction, so only genuine blocks disable a row.
const readyModels = computed(() =>
  props.catalog
    ? new Map(
        Object.values(props.catalog)
          .filter((entry) => entry.status === 'ready')
          .map((entry) => [entry.agentKey, new Set(entry.models.map((item) => item.key))]),
      )
    : null,
);
function canChooseModel(model: ComposerModel) {
  const agent = agentsById.value.get(model.agentKey);
  return (
    !props.disabled &&
    !!agent &&
    !agent.switchBlockedReason &&
    (!readyModels.value || !!readyModels.value.get(model.agentKey)?.has(model.key))
  );
}

function blockedMessage(agent?: ComposerAgentOption): string {
  return agent?.switchBlockedReason
    ? t('aiAssistant.composer.switchBlocked.' + agent.switchBlockedReason)
    : '';
}
function focusSearchInput() {
  searchInput.value?.focus({ preventScroll: true });
}
function handleSelectInstance(instanceId: string) {
  activeSection.value = instanceId;
  search.value = '';
  if (window.matchMedia?.('(pointer: coarse)').matches) return;
  void nextTick(focusSearchInput);
}
function browseAgent(agent: ComposerAgentOption) {
  if (!agent.enabled || agent.switchBlockedReason || props.disabled) return;
  handleSelectInstance(agent.id);
}
function setMenu(menu: 'models', opened: boolean) {
  if (opened && props.disabled) return;
  openMenu.value = opened ? menu : null;
  if (!opened) {
    permissionMenuOpen.value = false;
    pendingTraitFocus.value = false;
  }
  if (opened && menu === 'models') {
    search.value = '';
    activeSection.value = enabledAgents.value.some((agent) => agent.id === props.selectedAgentId)
      ? props.selectedAgentId
      : enabledAgents.value[0]?.id || 'favorites';
    emit('refresh');
    void nextTick(focusSearchInput);
  }
}
function addProvider() {
  if (!props.canAddProvider || props.disabled) return;
  setMenu('models', false);
  emit('addProvider');
}
function focusTraits() {
  traitsPanel.value?.focusSelected();
}
function canResumeDriver(model: ComposerModel) {
  const driver = agentsById.value.get(model.agentKey)?.driver;
  return (
    (driver === 'codex' || driver === 'claude') &&
    driver === agentsById.value.get(props.selectedAgentId)?.driver
  );
}
function offersHandoff(model: ComposerModel) {
  return (
    props.native &&
    (props.hasConversationHistory || (props.hasNativeConversation && canResumeDriver(model))) &&
    model.agentKey !== props.selectedAgentId &&
    model.agentKey.startsWith('local:') &&
    props.agents.some((agent) => agent.id === model.agentKey && agent.configured) &&
    props.agents.some((agent) => agent.id === props.selectedAgentId && agent.configured)
  );
}
function chooseRow(model: ComposerModel) {
  if (!offersHandoff(model)) return selectModel(model);
  if (!canChooseModel(model)) return;
  emit('switchWithHistory', model.key, model.agentKey);
  openMenu.value = null;
}
function selectModel(model: ComposerModel) {
  if (!canChooseModel(model)) return;
  const changed = model.key !== props.selectedModelKey || model.agentKey !== props.selectedAgentId;
  emit('selectModel', model.key, model.agentKey);
  // Keep the picker open so the committed model's configuration can be chosen next.
  openMenu.value = 'models';
  // The column renders the new model's levels on commit, then takes focus.
  if (changed) pendingTraitFocus.value = true;
  else void nextTick(focusTraits);
}
function measureIndicator() {
  const active = sidebar.value?.querySelector<HTMLElement>('[data-rail-active="true"]');
  indicatorTop.value = active ? active.offsetTop + active.offsetHeight / 2 - 10 : null;
}
// ModelPickerContent.tsx (T3 e783df705). MemoFlow resolves disabled and
// unavailable instances before passing the Agent directory to this component.
function adjacentModelPickerProvider(input: {
  entries: ReadonlyArray<ComposerAgentOption>;
  selectedInstanceId: string;
  direction: 1 | -1;
}) {
  const providers: Array<string> = [
    'favorites',
    ...input.entries
      .filter((entry) => entry.enabled && !entry.switchBlockedReason)
      .map((entry) => entry.id),
  ];
  const index = providers.indexOf(input.selectedInstanceId);
  return providers[
    index < 0
      ? input.direction === 1
        ? 0
        : providers.length - 1
      : (index + input.direction + providers.length) % providers.length
  ]!;
}

// ModelPickerContent's inline Combobox keeps focus in the search input. Keep
// the key across catalog refreshes, and never promote a highlight to a click.
const selectableModels = computed(() => visibleModels.value.filter(canChooseModel));
const highlightedModel = computed(() => {
  const models = selectableModels.value;
  const key = highlightedModelKey.value;
  if (key) return models.find((model) => modelIdentity(model) === key) ?? models[0];
  if (!isSearching.value && selectedModel.value && models.includes(selectedModel.value))
    return selectedModel.value;
  return models[0];
});
const highlightedIndex = computed(() =>
  highlightedModel.value ? visibleModels.value.indexOf(highlightedModel.value) : -1,
);
function moveHighlight(direction: 1 | -1) {
  const models = selectableModels.value;
  if (!models.length) return;
  const index = highlightedModel.value ? models.indexOf(highlightedModel.value) : -1;
  const next = models[(index + direction + models.length) % models.length]!;
  highlightedModelKey.value = modelIdentity(next);
  const row =
    modelList.value?.querySelectorAll<HTMLElement>('[data-model-picker-row]')[
      highlightedIndex.value
    ];
  row?.scrollIntoView?.({ block: 'nearest' });
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    event.stopPropagation();
    return;
  }
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
  if (!event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
    event.preventDefault();
    event.stopPropagation();
    moveHighlight(event.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (
    sidebar.value &&
    ((event.key === 'ArrowLeft' && !event.shiftKey && search.value.length === 0) ||
      (event.key === 'Tab' && event.shiftKey))
  ) {
    const button =
      sidebar.value.querySelector<HTMLButtonElement>(
        'button[aria-pressed="true"]:not(:disabled):not([aria-disabled="true"])',
      ) ??
      sidebar.value.querySelector<HTMLButtonElement>(
        'button:not(:disabled):not([aria-disabled="true"])',
      );
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      button.focus();
      return;
    }
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    setMenu('models', false);
    return;
  }
  if (
    event.key === 'ArrowRight' &&
    !event.shiftKey &&
    searchInput.value?.selectionStart === search.value.length
  ) {
    event.preventDefault();
    event.stopPropagation();
    const highlighted = highlightedModel.value;
    if (highlighted && highlighted !== selectedModel.value) selectModel(highlighted);
    else focusTraits();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    const highlighted = highlightedModel.value;
    if (highlighted) {
      if (canResumeDriver(highlighted)) chooseRow(highlighted);
      else selectModel(highlighted);
    }
  }
}

function onSidebarKeydown(event: KeyboardEvent) {
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return;
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    event.stopPropagation();
    focusSearchInput();
    return;
  }
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(
    sidebar.value?.querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled):not([aria-disabled="true"])',
    ) ?? [],
  );
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  event.preventDefault();
  event.stopPropagation();
  buttons[next]?.focus();
}

function keyboardNavigation(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat) return;
  if (
    event.key === 'ArrowLeft' &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    (event.target as Element)?.closest?.('[data-model-picker-effort]')
  ) {
    event.preventDefault();
    event.stopPropagation();
    focusSearchInput();
    return;
  }
  if (
    openMenu.value === 'models' &&
    event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey &&
    /^[1-9]$/.test(event.key)
  ) {
    event.preventDefault();
    event.stopPropagation();
    const model = visibleModels.value[Number(event.key) - 1];
    if (model) {
      if (canResumeDriver(model)) chooseRow(model);
      else selectModel(model);
    }
    return;
  }
  if (
    openMenu.value === 'models' &&
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    (event.key === 'ArrowUp' || event.key === 'ArrowDown')
  ) {
    event.preventDefault();
    event.stopPropagation();
    handleSelectInstance(
      adjacentModelPickerProvider({
        entries: enabledAgents.value,
        selectedInstanceId: activeSection.value,
        direction: event.key === 'ArrowDown' ? 1 : -1,
      }),
    );
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const rows = Array.from(
    modelList.value?.querySelectorAll<HTMLButtonElement>(
      '[data-model-picker-row]:not(:disabled)',
    ) ?? [],
  );
  if (!rows.length) return;
  const current = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === 'ArrowDown'
      ? (current + 1) % rows.length
      : (current < 0 ? rows.length - 1 : current + rows.length - 1) % rows.length;
  event.preventDefault();
  rows[next]?.focus();
}
watch(enabledAgents, (agents) => {
  if (
    activeSection.value !== 'favorites' &&
    !agents.some((agent) => agent.id === activeSection.value)
  )
    activeSection.value = 'favorites';
});
watch(
  () => [props.disabled, providerUnavailable.value] as const,
  ([disabled, unavailable]) => {
    if (disabled || unavailable) {
      openMenu.value = null;
      permissionMenuOpen.value = false;
    }
  },
);
watch(
  () => [props.selectedModelKey, props.selectedAgentId] as const,
  () => {
    if (!pendingTraitFocus.value) return;
    pendingTraitFocus.value = false;
    void nextTick(focusTraits);
  },
  { flush: 'post' },
);
// The rail indicator follows the browsed item's measured offset, so it slides
// instead of blinking between items.
onUpdated(measureIndicator);
watch([activeSection, search, () => enabledAgents.value.length], () => {
  void nextTick(measureIndicator);
});
</script>

<template>
  <div
    class="flex min-w-0 max-w-full items-center gap-0.5"
    data-testid="ai-composer-agent-controls"
  >
    <button
      v-if="providerUnavailable"
      type="button"
      class="flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      data-testid="ai-composer-provider-unavailable"
      @click="emit('settings')"
    >
      <CircleAlert class="size-3.5 shrink-0" />{{
        unavailableSelection
          ? unavailableSelectionLabel
          : t('aiAssistant.composer.openProviderSettings')
      }}
    </button>
    <button
      v-if="providerUnavailable && canAddProvider"
      type="button"
      class="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      data-testid="ai-model-picker-add-provider"
      :title="t('setting.ai.addProvider')"
      :aria-label="t('setting.ai.addProvider')"
      :disabled="disabled"
      @click="addProvider"
    >
      <Plus class="size-4" aria-hidden="true" />
    </button>
    <!-- T3: one provider-instance + model picker, not two unrelated selects. -->
    <Popover
      v-if="!providerUnavailable"
      :open="openMenu === 'models'"
      @update:open="setMenu('models', $event)"
    >
      <PopoverTrigger as-child>
        <button
          type="button"
          class="flex h-7 min-w-0 max-w-[clamp(7rem,42cqw,15rem)] items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-45"
          :disabled="disabled"
          :title="
            (unavailableSelection && unavailableSelectionLabel) ||
            blockedMessage(currentAgent) ||
            (selectedModel
              ? [
                  selectedModel.modelName,
                  currentAgent && instanceName(currentAgent),
                  selectedModel.providerName,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : t('aiAssistant.composer.chooseModel'))
          "
          :aria-label="
            unavailableSelection ? unavailableSelectionLabel : t('aiAssistant.composer.model')
          "
          data-testid="ai-chat-model-selector"
        >
          <AgentDriverIcon :driver="currentAgent?.driver ?? 'codex'" class="size-3.5 shrink-0" />
          <span class="min-w-0 truncate font-medium">
            {{
              unavailableSelection
                ? unavailableSelectionLabel
                : (selectedModel?.modelName ?? t('aiAssistant.composer.chooseModel'))
            }}
          </span>
          <span
            v-if="hasModelTraits"
            class="max-w-12 shrink-0 truncate text-[10px] font-normal opacity-70"
            data-testid="ai-chat-model-effort-label"
            >{{ traitsLabel }}</span
          >
          <ChevronDown class="size-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        :side-offset="7"
        :collision-padding="12"
        class="w-[min(37.25rem,calc(100vw-1.5rem))] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-xl p-0 transition-[width,height,scale,opacity] duration-150 data-[state=open]:zoom-in-[0.98]! data-[state=closed]:zoom-out-[0.98]! data-[side=top]:slide-in-from-bottom-0!"
        data-testid="ai-model-picker"
        @open-auto-focus.prevent="focusSearchInput"
      >
        <div
          class="flex h-[min(346px,calc(100dvh-80px))] flex-col"
          data-testid="ai-model-picker-frame"
          @keydown="keyboardNavigation"
        >
          <div
            v-if="unavailableSelection"
            role="status"
            class="flex flex-wrap items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
          >
            {{ unavailableSelectionLabel }}
            <button type="button" class="underline" @click="emit('refresh')">
              {{ t('aiAssistant.composer.recheckModels') }}
            </button>
            <button
              type="button"
              class="underline"
              @click="
                openMenu = null;
                emit('settings');
              "
            >
              {{ t('aiAssistant.composer.openAgentSetup') }}
            </button>
          </div>
          <div class="flex min-h-0 flex-1" data-testid="ai-model-picker-body">
            <nav
              v-if="!isSearching"
              ref="sidebar"
              @keydown="onSidebarKeydown"
              class="composer-agent-sidebar relative flex h-full min-h-0 w-11 shrink-0 flex-col gap-1 overflow-y-auto border-r border-border/60 bg-muted/25 p-1"
              :aria-label="t('aiAssistant.composer.agents')"
              data-testid="ai-model-picker-sidebar"
            >
              <span
                v-if="indicatorTop !== null"
                aria-hidden="true"
                class="pointer-events-none absolute right-0 top-0 z-10 h-5 w-[3px] rounded-l-full bg-primary transition-[top] duration-200 ease-out motion-reduce:transition-none"
                :style="{ top: indicatorTop + 'px' }"
                data-testid="ai-model-picker-active-indicator"
              />
              <button
                type="button"
                class="relative grid aspect-square w-full shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                :class="activeSection === 'favorites' ? 'bg-foreground/10 text-foreground' : ''"
                :aria-label="t('aiAssistant.composer.favorites')"
                :aria-pressed="activeSection === 'favorites'"
                :data-rail-active="activeSection === 'favorites' ? 'true' : undefined"
                data-testid="ai-model-picker-favorites"
                @click="handleSelectInstance('favorites')"
              >
                <Star class="size-4 fill-current" />
              </button>
              <div class="border-b border-border/70" aria-hidden="true" />
              <button
                v-for="agent in enabledAgents"
                :key="agent.id"
                type="button"
                class="relative grid aspect-square w-full shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-35 disabled:hover:bg-transparent"
                :class="
                  agent.switchBlockedReason
                    ? 'opacity-35 hover:bg-transparent hover:text-muted-foreground'
                    : activeSection === agent.id
                      ? 'bg-foreground/10 text-foreground'
                      : ''
                "
                :disabled="!agent.enabled"
                :title="blockedMessage(agent) || instanceName(agent)"
                :aria-label="
                  blockedMessage(agent)
                    ? instanceName(agent) + ' · ' + blockedMessage(agent)
                    : instanceName(agent)
                "
                :aria-disabled="Boolean(agent.switchBlockedReason) || !agent.enabled"
                :aria-pressed="activeSection === agent.id"
                :data-rail-active="activeSection === agent.id ? 'true' : undefined"
                :data-testid="'ai-model-picker-agent-' + agent.id"
                @click="browseAgent(agent)"
              >
                <ProviderInstanceIcon
                  :driver-kind="agent.driver"
                  :display-name="agent.name"
                  :accent-color="agent.accentColor"
                  :show-badge="instanceBadges.get(agent.id) === true"
                />
                <LockKeyhole
                  v-if="agent.switchBlockedReason === 'incompatible'"
                  class="absolute top-0 right-0 z-40 size-2.5"
                  aria-hidden="true"
                />
              </button>
              <button
                v-if="canAddProvider"
                class="sticky bottom-0 mt-auto grid aspect-square w-full shrink-0 place-items-center rounded-lg bg-popover text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                type="button"
                :aria-label="t('setting.ai.addProvider')"
                :title="t('setting.ai.addProvider')"
                data-testid="ai-model-picker-add-provider"
                @click="addProvider"
              >
                <Plus class="size-5 shrink-0" aria-hidden="true" />
              </button>
            </nav>
            <div class="flex min-h-0 min-w-0 flex-1 flex-col" :class="{ 'max-w-90': !isSearching }">
              <label class="flex h-11 shrink-0 items-center gap-2 border-b border-border/65 px-3">
                <Search class="size-3.5 shrink-0 text-muted-foreground" />
                <input
                  ref="searchInput"
                  v-model="search"
                  @keydown="onSearchKeydown"
                  type="search"
                  role="combobox"
                  aria-autocomplete="list"
                  aria-haspopup="grid"
                  :aria-expanded="openMenu === 'models' && !!visibleModels.length"
                  :aria-controls="modelListId"
                  :aria-activedescendant="
                    highlightedIndex >= 0 ? modelListId + '-' + highlightedIndex : undefined
                  "
                  class="h-full min-w-0 flex-1 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
                  :placeholder="t('aiAssistant.composer.searchModels')"
                  :aria-label="t('aiAssistant.composer.searchModels')"
                  data-testid="ai-model-picker-search"
                />
              </label>
              <div
                :id="modelListId"
                ref="modelList"
                :role="visibleModels.length ? 'grid' : undefined"
                :aria-label="t('aiAssistant.composer.model')"
                class="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5"
                data-testid="ai-model-picker-results"
              >
                <template v-if="visibleModels.length">
                  <div
                    v-for="(model, index) in visibleModels"
                    :key="modelIdentity(model)"
                    role="row"
                  >
                    <div
                      role="gridcell"
                      :id="modelListId + '-' + index"
                      :aria-selected="
                        selectedAgentId === model.agentKey && selectedModelKey === model.key
                      "
                      :data-highlighted="index === highlightedIndex ? '' : undefined"
                      class="group flex min-w-0 items-center gap-0.5 rounded-lg"
                      :class="index === highlightedIndex ? 'bg-muted/60' : ''"
                      @pointermove="
                        canChooseModel(model) && (highlightedModelKey = modelIdentity(model))
                      "
                      :title="blockedMessage(agentsById.get(model.agentKey))"
                      :tabindex="
                        agentsById.get(model.agentKey)?.switchBlockedReason ? 0 : undefined
                      "
                      :aria-label="
                        agentsById.get(model.agentKey)?.switchBlockedReason
                          ? model.modelName + ' · ' + blockedMessage(agentsById.get(model.agentKey))
                          : undefined
                      "
                    >
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-45"
                        :disabled="!canChooseModel(model)"
                        :aria-pressed="
                          selectedAgentId === model.agentKey && selectedModelKey === model.key
                        "
                        data-model-picker-row
                        data-testid="ai-model-picker-option"
                        :data-model-key="model.key"
                        :title="
                          blockedMessage(agentsById.get(model.agentKey)) ||
                          model.modelName + ' · ' + model.providerName
                        "
                        @click="chooseRow(model)"
                      >
                        <ProviderInstanceIcon
                          :driver-kind="agentsById.get(model.agentKey)!.driver"
                          :display-name="agentsById.get(model.agentKey)!.name"
                          :accent-color="agentsById.get(model.agentKey)?.accentColor"
                          :show-badge="instanceBadges.get(model.agentKey) === true"
                          size="compact"
                        />
                        <span class="min-w-0 flex-1" data-testid="ai-model-picker-model-main">
                          <span class="flex min-w-0 items-center gap-1.5">
                            <span class="min-w-0 truncate text-xs font-medium text-foreground">{{
                              model.modelName
                            }}</span>
                            <Check
                              v-if="
                                selectedAgentId === model.agentKey && selectedModelKey === model.key
                              "
                              class="size-3.5 shrink-0 text-primary"
                              aria-hidden="true"
                              data-testid="ai-model-picker-check"
                            />
                          </span>
                          <span class="mt-0.5 block truncate text-[10px] text-muted-foreground">
                            {{ instanceName(agentsById.get(model.agentKey)!) }}
                            ·
                            {{ model.providerName }}
                          </span>
                          <span v-if="offersHandoff(model)" class="mt-1 block text-xs text-primary">
                            {{
                              t(
                                canResumeDriver(model)
                                  ? props.hasConversationHistory
                                    ? 'aiAssistant.composer.handoffAuto'
                                    : 'aiAssistant.composer.handoffResumeOnly'
                                  : 'aiAssistant.composer.handoffDirect',
                                {
                                  limit: HANDOFF_SELECTION_LIMIT,
                                },
                              )
                            }}
                          </span>
                        </span>
                        <kbd
                          v-if="index < 9 && (!offersHandoff(model) || canResumeDriver(model))"
                          class="mt-0.5 shrink-0 text-[9px] text-muted-foreground"
                          data-testid="ai-model-picker-shortcut"
                          >Ctrl+{{ index + 1 }}</kbd
                        >
                      </button>
                      <button
                        v-if="offersHandoff(model)"
                        type="button"
                        class="shrink-0 rounded-md p-1 text-xs hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary"
                        data-testid="ai-model-picker-review"
                        :aria-label="
                          model.modelName + ' · ' + t('aiAssistant.composer.handoffReview')
                        "
                        :disabled="!canChooseModel(model)"
                        @click="selectModel(model)"
                      >
                        {{ t('aiAssistant.composer.handoffReview') }}
                        <kbd
                          v-if="index < 9 && !canResumeDriver(model)"
                          class="block text-[9px] text-muted-foreground"
                          data-testid="ai-model-picker-shortcut"
                          >Ctrl+{{ index + 1 }}</kbd
                        >
                      </button>
                      <LockKeyhole
                        v-if="
                          agentsById.get(model.agentKey)?.switchBlockedReason === 'incompatible'
                        "
                        class="size-3 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <button
                        type="button"
                        class="grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                        :aria-label="
                          isFavorite(model)
                            ? t('aiAssistant.composer.unfavorite')
                            : t('aiAssistant.composer.favorite')
                        "
                        :aria-pressed="isFavorite(model)"
                        data-testid="ai-model-picker-toggle-favorite"
                        @click.stop="toggleFavorite(model)"
                      >
                        <Star
                          class="size-3.5"
                          :class="isFavorite(model) ? 'fill-current text-primary' : ''"
                        />
                      </button>
                    </div>
                  </div>
                </template>
                <div
                  v-else
                  class="px-2 py-3 text-left text-xs leading-relaxed"
                  data-testid="ai-model-picker-empty"
                  role="status"
                >
                  <p class="text-muted-foreground">
                    {{ emptyMessage }}
                  </p>
                  <template v-if="browsedAgent && !isSearching && !browseLoading">
                    <button
                      type="button"
                      class="mt-1.5 block text-left font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      data-testid="ai-model-picker-empty-settings"
                      @click="
                        openMenu = null;
                        emit('settings');
                      "
                    >
                      {{ t('aiAssistant.composer.openAgentSetup') }}
                    </button>
                    <button
                      type="button"
                      class="mt-2 block text-left text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      data-testid="ai-model-picker-recheck"
                      @click="emit('refresh')"
                    >
                      {{ t('aiAssistant.composer.recheckModels') }}
                    </button>
                  </template>
                </div>
              </div>
            </div>
            <AIModelTraitsPanel
              ref="traitsPanel"
              data-model-picker-effort
              :model="browsedModel"
              :reasoning-efforts="browsedModel?.reasoningEfforts"
              :selected-effort="browsedEffort"
              :disabled="disabled"
              :locked-hint="lockedTraitsHint"
              @model-option="chooseTrait"
            />
          </div>
          <div
            class="flex shrink-0 flex-wrap items-center gap-2 border-t border-border/65 bg-muted/40 px-3 py-2"
            data-testid="ai-model-picker-footer"
          >
            <div
              v-if="speedOptions.length"
              role="radiogroup"
              :aria-label="t('aiAssistant.composer.serviceTier')"
              class="flex rounded-lg bg-input/40 p-0.5"
              data-testid="ai-model-picker-speed"
            >
              <button
                v-for="option in speedOptions"
                :key="option.id"
                type="button"
                role="radio"
                class="flex h-6 items-center justify-center gap-1 rounded-md px-2 text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-45"
                :class="
                  browsedServiceTier === option.id
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground'
                "
                :aria-checked="browsedServiceTier === option.id"
                :disabled="!canAdjustBrowsed"
                :data-testid="'ai-model-picker-speed-' + option.id"
                @click="chooseSpeed(option.id)"
              >
                <Zap v-if="option.id !== 'default'" class="size-3 shrink-0" aria-hidden="true" />{{
                  option.label
                }}
              </button>
            </div>
            <Popover
              v-if="permissionOptions.length"
              :open="permissionMenuOpen"
              @update:open="permissionMenuOpen = $event"
            >
              <PopoverTrigger as-child>
                <button
                  type="button"
                  class="ms-auto flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  :aria-label="t('aiAssistant.composer.permissions') + ': ' + permissionLabel"
                  data-testid="ai-model-picker-permissions"
                >
                  <component :is="permissionIcon" class="size-3.5 shrink-0" aria-hidden="true" />
                  {{ permissionLabel }}
                  <ChevronUp class="size-3 shrink-0" aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="end"
                :side-offset="6"
                class="w-72 p-1.5"
                data-testid="ai-model-picker-permissions-menu"
              >
                <p class="px-2 pb-1 pt-0.5 text-[10px] font-medium text-muted-foreground">
                  {{ t('aiAssistant.composer.permissions') }}
                </p>
                <div
                  role="radiogroup"
                  :aria-label="t('aiAssistant.composer.permissions')"
                  class="flex gap-1 rounded-md bg-muted p-1"
                >
                  <button
                    v-for="option in permissionOptions"
                    :key="option.id"
                    type="button"
                    role="radio"
                    class="flex h-6 flex-1 items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-45"
                    :class="
                      permissionValue === option.id ? 'bg-background text-foreground shadow-sm' : ''
                    "
                    :aria-checked="permissionValue === option.id"
                    :aria-label="option.label"
                    :disabled="disabled"
                    :data-testid="'ai-model-picker-permission-' + option.id"
                    @mouseenter="previewPermission = option.id"
                    @mouseleave="previewPermission = null"
                    @focus="previewPermission = option.id"
                    @blur="previewPermission = null"
                    @keydown="movePermissionFocus"
                    @click="selectPermission(option.id)"
                  >
                    <component :is="option.icon" class="size-3.5" aria-hidden="true" />
                  </button>
                </div>
                <div class="px-2 pb-1 pt-2" aria-live="polite" data-testid="ai-permission-preview">
                  <p class="text-xs font-medium">
                    {{ permissionPreview?.label }}
                  </p>
                  <p class="mt-1 min-h-[2.75em] text-xs leading-snug text-muted-foreground">
                    {{ permissionPreview?.hint }}
                  </p>
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  </div>
</template>

<style scoped>
.composer-agent-sidebar {
  overflow-x: hidden;
  scrollbar-width: none;
}

.composer-agent-sidebar::-webkit-scrollbar {
  display: none;
}
</style>
