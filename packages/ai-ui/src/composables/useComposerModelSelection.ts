import {
  AIChatPermissionModeSchema,
  selectableHandoffText,
  HANDOFF_SELECTION_LIMIT,
  selectHandoffHistory,
  type HandoffSelection,
  type HandoffExpectation,
  type AssistantRuntimeMessageView,
  AGENT_SUPPORTED_RUNTIME_MODES,
  resolveCompatibleRuntimeMode,
} from '@memoflow/ai-contracts';
import { computed, onActivated, ref, watch, type Ref } from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import type {
  AIChatPermissionMode,
  AIProviderConfigClientDTO,
  AssistantRuntimeChoice,
  LocalAgentModelOptions,
} from '@memoflow/ai-contracts';
import type { AgentRegistryClient, LocalAgentClient } from '@memoflow/ai-client';
import { composerAgentKey, type useAIModelCatalog } from './useAIModelCatalog';
import { sortAgentInstances } from '../agent-instance-order';
import { antigravityEffortVariant, presentAntigravityModels } from './antigravityModelPresentation';
import { getAIErrorMessage } from './error';
import {
  nativeOptionsForSelection,
  readNewSessionDefault,
  readStickySelection,
  resolveNewSessionSelection,
  writeStickySelection,
  type ComposerSessionSelection,
  type NewSessionAvailability,
} from './newSessionSelection';
import { useAIModelSelection } from './useAIModelSelection';
import type { useAIChatSession } from './useAIChatSession';
import type { useLocalAssistantChoices } from './useLocalAssistantChoices';
import type { ProviderListItem } from './types';
import { captureVisibleHandoff } from './visibleHandoff';

/**
 * Composer model selection and capability validation extracted from useAIChatView.ts
 * to reduce composable size. Owns the native model options, the Agent/Model catalog
 * projections and the permission mode; call and timing semantics stay owner-identical.
 */
export interface UseComposerModelSelectionOptions {
  providers: Ref<AIProviderConfigClientDTO[]>;
  loadProviders: () => Promise<AIProviderConfigClientDTO[]>;
  resolveIdentity: () => string;
  catalog: ReturnType<typeof useAIModelCatalog>;
  localAgent?: LocalAgentClient;
  readHandoffHistory?: (id: string) => Promise<readonly AssistantRuntimeMessageView[]>;
  agentRegistryClient?: AgentRegistryClient;
  configurationRevision?: Ref<number>;
  chatSession: Pick<
    ReturnType<typeof useAIChatSession>,
    | 'runtimeChoice'
    | 'chatLoading'
    | 'chatConversationId'
    | 'chatTimeline'
    | 'syncConversationSummary'
  >;
  localChoices: ReturnType<typeof useLocalAssistantChoices>;
  /** Late-bound reader; the caller computes the lock after the workflow composables exist. */
  isWorkflowSelectionLocked: () => boolean;
}

export function useComposerModelSelection(options: UseComposerModelSelectionOptions) {
  const { t } = useI18n();
  const route = useRoute();
  const {
    providers,
    loadProviders,
    resolveIdentity,
    catalog,
    localAgent,
    agentRegistryClient,
    configurationRevision,
    chatSession,
    localChoices,
    isWorkflowSelectionLocked,
  } = options;
  const agentRegistrySnapshot = catalog.snapshot;
  const modelCatalog = catalog.entries;
  const modelCatalogLoading = catalog.loading;
  const loadAgentRegistry = () => catalog.refresh();
  const permissionMode = ref<AIChatPermissionMode>('approval-required');
  let explicitPermission = false;
  const nativeModelSelections = ref<Record<string, LocalAgentModelOptions>>({});
  const composerInitializing = ref(true);
  const nativeSelectionPending = ref(false);
  let explicitRuntimeSelection = 0;
  let newThreadSelectionEpoch = 0;
  let disposed = false;
  // Last explicit composer choice for this identity. Reused for new conversations
  // only; an open conversation never has its selection rewritten by this memory.
  let stickySelection = readStickySelection(resolveIdentity());
  let autoSessionApply: { choice: string; explicit: boolean; selection: number } | null = null;
  let fallbackNotifiedIdentity = '';
  const composerLoading = computed(
    () =>
      nativeSelectionPending.value ||
      composerInitializing.value ||
      (!agentRegistrySnapshot.value && modelCatalogLoading.value),
  );
  const providerList = computed<ProviderListItem[]>(() =>
    providers.value.filter((provider) => provider.isActive),
  );
  const selectedNativeModel = computed(() => {
    const choice = chatSession.runtimeChoice.value;
    return choice.runtimeKind === 'local_agent'
      ? localChoices.models.value.find((model) => model.id === choice.modelId)
      : undefined;
  });
  const currentNativeModelOptions = computed<LocalAgentModelOptions | undefined>(() => {
    const choice = chatSession.runtimeChoice.value;
    const model = selectedNativeModel.value;
    if (choice.runtimeKind !== 'local_agent' || !model) return undefined;
    const saved = nativeModelSelections.value[`${choice.connectionId}::${model.id}`];
    if (!saved) return undefined;
    const selected: LocalAgentModelOptions = {};
    if (saved.reasoningEffort && model.reasoningEfforts?.includes(saved.reasoningEffort))
      selected.reasoningEffort = saved.reasoningEffort;
    if (
      saved.serviceTier &&
      (saved.serviceTier === 'default' ||
        model.serviceTiers?.some((tier) => tier.id === saved.serviceTier))
    )
      selected.serviceTier = saved.serviceTier;
    return Object.keys(selected).length ? selected : undefined;
  });
  function selectNativeModelOption(kind: keyof LocalAgentModelOptions, value?: string) {
    if (chatSession.chatLoading.value) return;
    const choice = chatSession.runtimeChoice.value;
    const model = selectedNativeModel.value;
    if (choice.runtimeKind !== 'local_agent' || !model) return;
    // AGY's thinking levels are native model IDs, not a modelOptions field.
    // Switch to a verified exact slug rather than sending unsupported RPC params.
    if (kind === 'reasoningEffort' && value) {
      const variant = antigravityEffortVariant(model.id);
      const target =
        variant &&
        Object.values(catalog.entries.value)
          .flatMap((entry) => entry.models)
          .find(
            (item) =>
              item.providerId === choice.connectionId &&
              item.modelId === variant.family + '-' + value,
          );
      const instance = agentRegistrySnapshot.value?.instances.find(
        (item) => item.legacyConnectionId === choice.connectionId && item.driver === 'antigravity',
      );
      if (target && instance && ['high', 'medium', 'low'].includes(value)) {
        void selectComposerModel(target.key, target.agentKey);
        return;
      }
    }
    const allowed =
      kind === 'reasoningEffort'
        ? value === undefined || Boolean(model.reasoningEfforts?.includes(value))
        : value === undefined ||
          value === 'default' ||
          Boolean(model.serviceTiers?.some((tier) => tier.id === value));
    if (!allowed) return;
    const identity = `${choice.connectionId}::${model.id}`;
    const next = { ...nativeModelSelections.value[identity] };
    if (value) next[kind] = value;
    else delete next[kind];
    nativeModelSelections.value = {
      ...nativeModelSelections.value,
      [identity]: next,
    };
    rememberSelection();
  }

  const modelSelection = useAIModelSelection({
    providers: providerList,
    agentRegistrySnapshot,
    modelCatalog,
    resolveIdentity,
    getDefaultModelKey: () => {
      const choice = localChoices.defaultChoice.value;
      if (choice.runtimeKind !== 'local_agent') return undefined;
      return Object.values(modelCatalog.value)
        .flatMap((entry) => entry.models)
        .find(
          (model) => model.providerId === choice.connectionId && model.modelId === choice.modelId,
        )?.key;
    },
    chatConversationId: chatSession.chatConversationId,
    ...(agentRegistryClient?.conversationSelection
      ? {
          readConversationSelection: (id: string) => agentRegistryClient.conversationSelection!(id),
        }
      : {}),
  });

  const composerAgents = computed(() => {
    const entries = sortAgentInstances(
      agentRegistrySnapshot.value?.instances.filter((instance) => instance.enabled) ?? [],
    );
    return entries.map((instance) => ({
      id: composerAgentKey(instance),
      name: instance.name,
      driver: instance.driver,
      enabled: instance.enabled,
      accentColor: instance.accentColor,
      supportedRuntimeModes: AGENT_SUPPORTED_RUNTIME_MODES[instance.driver],
      switchBlockedReason: composerSwitchBlockedReason(composerAgentKey(instance)),
      configured: Boolean(instance.legacyConnectionId),
    }));
  });
  const selectedComposerAgent = computed(() => {
    const choice = chatSession.runtimeChoice.value;
    if (choice.runtimeKind === 'local_agent') return `local:${choice.connectionId}`;
    const id =
      modelSelection.selectedAgentId.value || modelSelection.selectedModel.value?.agentInstanceId;
    if (!id) return '';
    const instance = agentRegistrySnapshot.value?.instances.find(
      (entry) => entry.instanceId === id,
    );
    return instance ? composerAgentKey(instance) : '';
  });
  const composerCatalog = catalog.entries;
  const composerModels = computed(() => {
    const choice = chatSession.runtimeChoice.value;
    return presentAntigravityModels(
      Object.values(composerCatalog.value)
        .flatMap((entry) => entry.models)
        .map((model) => ({
          ...model,
          providerName:
            providerList.value.find((provider) => provider.id === model.providerId)?.name ??
            model.providerName,
        })),
      composerAgents.value,
      choice.runtimeKind === 'local_agent' ? choice.modelId : '',
      selectedComposerAgent.value,
    );
  });
  const composerModelKey = computed(() =>
    chatSession.runtimeChoice.value.runtimeKind === 'local_agent'
      ? chatSession.runtimeChoice.value.modelId
      : modelSelection.selectedModelKey.value,
  );
  async function refreshConfiguration() {
    await Promise.allSettled([loadProviders(), loadAgentRegistry(), localChoices.refresh()]);
  }
  watch(
    resolveIdentity,
    () => {
      ++explicitRuntimeSelection;
      nativeSelectionPending.value = false;
      nativeModelSelections.value = {};
      stickySelection = readStickySelection(resolveIdentity());
      autoSessionApply = null;
      fallbackNotifiedIdentity = '';
      void refreshConfiguration();
    },
    { flush: 'sync' },
  );
  watch(
    [() => modelSelection.selectedModel.value?.key, () => modelCatalog.value, resolveIdentity],
    () => {
      const selectionEpoch = newThreadSelectionEpoch;
      const identity = resolveIdentity();
      const selected = modelSelection.selectedModel.value;
      if (
        disposed ||
        chatSession.chatConversationId.value ||
        chatSession.chatTimeline.value.length ||
        explicitRuntimeSelection ||
        !selected?.agentInstanceId
      )
        return;
      const instance = agentRegistrySnapshot.value?.instances.find(
        (entry) => entry.instanceId === selected.agentInstanceId,
      );
      if (
        !instance ||
        !instance.enabled ||
        !instance.legacyConnectionId ||
        chatSession.runtimeChoice.value.runtimeKind !== 'builtin'
      )
        return;
      if (
        selectionEpoch !== newThreadSelectionEpoch ||
        identity !== resolveIdentity() ||
        chatSession.chatConversationId.value ||
        chatSession.chatTimeline.value.length ||
        explicitRuntimeSelection
      )
        return;
      chatSession.runtimeChoice.value = {
        runtimeKind: 'local_agent',
        connectionId: instance.legacyConnectionId,
        modelId: selected.modelId,
      };
    },
    { flush: 'sync' },
  );
  if (configurationRevision) {
    watch(configurationRevision, () => {
      void Promise.allSettled([loadAgentRegistry(), localChoices.refresh()]);
    });
  }
  watch(
    () => route.path,
    (path, previous) => {
      if (previous?.startsWith('/settings') && !path.startsWith('/settings'))
        void refreshConfiguration();
    },
  );
  onActivated(() => {
    void refreshConfiguration();
  });
  const selectedRuntimeInstance = computed(() => {
    const choice = chatSession.runtimeChoice.value;
    return agentRegistrySnapshot.value?.instances.find((entry) =>
      choice.runtimeKind === 'local_agent'
        ? entry.legacyConnectionId === choice.connectionId
        : composerAgentKey(entry) === selectedComposerAgent.value,
    );
  });
  const supportedRuntimeModes = computed<readonly AIChatPermissionMode[]>(() => {
    const instance = selectedRuntimeInstance.value;
    return instance ? AGENT_SUPPORTED_RUNTIME_MODES[instance.driver] : [];
  });
  const seededPermissionMode = computed<AIChatPermissionMode>(() =>
    selectedRuntimeInstance.value?.nativeConfig?.nativePermissionMode === 'auto-approve'
      ? 'full-access'
      : 'approval-required',
  );
  const permissionStorageKey = () => {
    const owner = resolveIdentity();
    const id = chatSession.chatConversationId.value;
    return owner && id
      ? `ai:composer:runtime-mode:v1:${encodeURIComponent(owner)}:${encodeURIComponent(id)}`
      : '';
  };
  watch(
    [resolveIdentity, chatSession.chatConversationId],
    ([owner, id], previous) => {
      let saved: unknown;
      try {
        const key = permissionStorageKey();
        saved = key ? JSON.parse(localStorage.getItem(key) ?? 'null') : null;
      } catch {
        /* Storage restrictions do not prevent a supervised session. */
      }
      const parsed = AIChatPermissionModeSchema.safeParse(saved);
      // Creating the first thread preserves its draft choice; opening another thread restores its own choice.
      const preserveDraft = Boolean(previous && previous[0] === owner && !previous[1] && id);
      explicitPermission = parsed.success || (preserveDraft && explicitPermission);
      const mode = parsed.success
        ? parsed.data
        : previous && previous[0] === owner && !previous[1] && id
          ? permissionMode.value
          : seededPermissionMode.value;
      permissionMode.value = resolveCompatibleRuntimeMode(mode, supportedRuntimeModes.value);
      savePermission();
    },
    { flush: 'sync', immediate: true },
  );
  function savePermission() {
    try {
      const key = permissionStorageKey();
      if (key && explicitPermission)
        localStorage.setItem(key, JSON.stringify(permissionMode.value));
    } catch {
      /* In-memory selection still applies to subsequent turns. */
    }
  }
  watch(permissionMode, savePermission, { flush: 'sync' });
  watch(
    [supportedRuntimeModes, seededPermissionMode],
    ([supported, seed]) => {
      permissionMode.value = resolveCompatibleRuntimeMode(
        explicitPermission ? permissionMode.value : seed,
        supported,
      );
    },
    { flush: 'sync' },
  );
  /**
   * Why an Agent cannot be selected right now.
   *
   * T3 switches providers inside one thread (a `provider.switch` command that
   * keeps the thread and hands the new provider the prior history), so another
   * local Agent is selectable while a conversation is open. Only a busy turn, a
   * pending selection or a host that cannot switch blocks it.
   */
  function composerSwitchBlockedReason(
    key: string,
  ): 'incompatible' | 'busy' | 'loading' | undefined {
    if (chatSession.chatLoading.value || isWorkflowSelectionLocked()) return 'busy';
    if (modelSelection.selectionLoading.value || nativeSelectionPending.value) return 'loading';
    if (!chatSession.chatConversationId.value) return undefined;
    const choice = chatSession.runtimeChoice.value;
    // The builtin model-service binding is retired; only local Agents execute.
    if (key.startsWith('agent:')) return 'incompatible';
    if (!key.startsWith('local:')) return 'incompatible';
    // Switching to another Agent needs the Desktop host operation, which records
    // the handoff; a model change on the current Agent does not.
    if (
      !localAgent &&
      (choice.runtimeKind !== 'local_agent' || key !== `local:${choice.connectionId}`)
    )
      return 'incompatible';
    return undefined;
  }
  const handoffPrompt = ref<{
    target: string;
    messages: HandoffSelection;
    recommendedIds: string[];
    allowResume: boolean;
  } | null>(null);
  type ReviewResult = HandoffSelection | 'resume' | null;
  let resolveHandoff: ((selection: ReviewResult) => void) | undefined;
  function finishHandoff(ids: readonly string[] | 'resume' | null) {
    const selection =
      ids === 'resume'
        ? 'resume'
        : ids && handoffPrompt.value?.messages.filter((message) => ids.includes(message.id));
    handoffPrompt.value = null;
    resolveHandoff?.(selection ?? null);
    resolveHandoff = undefined;
  }
  watch(
    [resolveIdentity, chatSession.chatConversationId, chatSession.chatLoading],
    () => finishHandoff(null),
    { flush: 'sync' },
  );
  // Snapshotted before any async catalog refresh. Never read future or hidden rows into
  // a one-click grant. Host projections and exact digests must still match this copy.
  function captureHandoff(agentKey: string, modelId: string) {
    const owner = resolveIdentity();
    const conversationId = chatSession.chatConversationId.value;
    const current = chatSession.runtimeChoice.value;
    if (
      !owner ||
      !conversationId ||
      current.runtimeKind !== 'local_agent' ||
      !options.readHandoffHistory
    )
      return;
    const instances = agentRegistrySnapshot.value?.instances;
    const source = instances?.find(
      (item) => item.enabled && item.legacyConnectionId === current.connectionId,
    );
    const target = instances?.find((item) => item.enabled && composerAgentKey(item) === agentKey);
    if (
      !source ||
      !target?.legacyConnectionId ||
      target.legacyConnectionId === current.connectionId
    )
      return;
    const expected: HandoffExpectation = {
      owner,
      conversationId,
      source: {
        id: current.connectionId,
        modelId: current.modelId,
        revision: source.revision,
        createdAt: source.createdAt,
      },
      target: {
        id: target.legacyConnectionId,
        modelId,
        revision: target.revision,
        createdAt: target.createdAt,
      },
    };
    const visible = captureVisibleHandoff(chatSession.chatTimeline.value);
    return {
      expected,
      visible,
      sameNativeDriver:
        source.driver === target.driver &&
        (target.driver === 'codex' || target.driver === 'claude'),
      sourceInstance: source.instanceId,
      targetInstance: target.instanceId,
    };
  }
  type Gesture = NonNullable<ReturnType<typeof captureHandoff>>;
  function matchesGesture(gesture: Gesture) {
    const { expected, sourceInstance, targetInstance } = gesture;
    const current = chatSession.runtimeChoice.value;
    return (
      expected.owner === resolveIdentity() &&
      expected.conversationId === chatSession.chatConversationId.value &&
      current.runtimeKind === 'local_agent' &&
      current.connectionId === expected.source.id &&
      current.modelId === expected.source.modelId &&
      (
        [
          ['source', sourceInstance],
          ['target', targetInstance],
        ] as const
      ).every(([key, instanceId]) =>
        agentRegistrySnapshot.value?.instances.some(
          (item) =>
            item.instanceId === instanceId &&
            item.enabled &&
            item.legacyConnectionId === expected[key].id &&
            item.createdAt === expected[key].createdAt &&
            item.revision === expected[key].revision,
        ),
      )
    );
  }
  async function switchNativeConversation(
    conversationId: string,
    connectionId: string,
    modelId: string,
    gesture?: Gesture,
  ) {
    if (!localAgent) return false;
    const identity = resolveIdentity();
    const request = explicitRuntimeSelection;
    const source = chatSession.runtimeChoice.value;
    const stillCurrent = () =>
      !disposed &&
      identity === resolveIdentity() &&
      request === explicitRuntimeSelection &&
      conversationId === chatSession.chatConversationId.value &&
      !chatSession.chatLoading.value &&
      !isWorkflowSelectionLocked();
    let selection: HandoffSelection = [];
    let resume: HandoffExpectation | undefined;
    if (
      options.readHandoffHistory &&
      source.runtimeKind === 'local_agent' &&
      source.connectionId !== connectionId
    ) {
      const history = await options.readHandoffHistory(conversationId);
      if (!stillCurrent()) return false;
      const messages: HandoffSelection = [];
      for (const message of history) {
        if (
          message.conversationId !== conversationId ||
          message.role === 'system' ||
          !selectableHandoffText(message)
        )
          continue;
        messages.push({ id: message.id, role: message.role, content: message.content });
      }
      if (gesture) {
        const eligible = messages.filter(gesture.visible(history));
        selection = selectHandoffHistory(eligible, HANDOFF_SELECTION_LIMIT, () => 1).map(
          (index) => eligible[index]!,
        );
      } else if (messages.length) {
        const instance = agentRegistrySnapshot.value?.instances.find(
          (item) => item.legacyConnectionId === connectionId,
        );
        const review = captureHandoff('local:' + connectionId, modelId);
        const choice = await new Promise<ReviewResult>((resolve) => {
          resolveHandoff = resolve;
          handoffPrompt.value = {
            allowResume: Boolean(review?.sameNativeDriver),
            target: (instance?.name ?? connectionId) + ' / ' + modelId,
            messages,
            recommendedIds: selectHandoffHistory(messages, HANDOFF_SELECTION_LIMIT, () => 1).map(
              (index) => messages[index]!.id,
            ),
          };
        });
        if (!choice || !stillCurrent()) return false;
        if (choice === 'resume') {
          if (!review?.sameNativeDriver || !matchesGesture(review)) return false;
          resume = { ...review.expected, resumeNative: true };
        } else selection = choice;
        const latest = agentRegistrySnapshot.value?.instances.find(
          (item) => item.legacyConnectionId === connectionId,
        );
        if (
          instance &&
          (!latest?.enabled ||
            latest.instanceId !== instance.instanceId ||
            latest.revision !== instance.revision)
        )
          return false;
      }
    }
    if (gesture && (!matchesGesture(gesture) || !selection.length)) {
      toast.error(t('aiAssistant.composer.handoffChanged'));
      return false;
    }
    const expected = resume ?? gesture?.expected;
    const switched = expected
      ? await localAgent.switchConversation(
          conversationId,
          connectionId,
          modelId,
          selection,
          expected,
        )
      : selection.length
        ? await localAgent.switchConversation(conversationId, connectionId, modelId, selection)
        : await localAgent.switchConversation(conversationId, connectionId, modelId);
    if (disposed || identity !== resolveIdentity() || request !== explicitRuntimeSelection)
      return false;
    // Reopening a conversation reads the sidebar summary. Commit the host's
    // result to its row even if the user navigated away while the IPC was in flight.
    chatSession.syncConversationSummary(switched);
    if (conversationId !== chatSession.chatConversationId.value) return false;
    chatSession.runtimeChoice.value = {
      runtimeKind: 'local_agent',
      connectionId: switched.connectionId,
      modelId: switched.modelId,
    };
    return true;
  }

  async function selectRuntimeChoice(choice: AssistantRuntimeChoice) {
    const key =
      choice.runtimeKind === 'local_agent'
        ? `local:${choice.connectionId}`
        : 'agent:' + modelSelection.selectedAgentId.value;
    if (composerSwitchBlockedReason(key)) return;
    const conversationId = chatSession.chatConversationId.value;
    const request = ++explicitRuntimeSelection;
    if (choice.runtimeKind !== 'local_agent' || !conversationId || !localAgent) {
      chatSession.runtimeChoice.value = choice;
      rememberSelection();
      return;
    }
    nativeSelectionPending.value = true;
    try {
      if (await switchNativeConversation(conversationId, choice.connectionId, choice.modelId))
        rememberSelection();
    } catch (error) {
      if (!disposed && request === explicitRuntimeSelection)
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.local.actionFailed'));
    } finally {
      if (request === explicitRuntimeSelection) nativeSelectionPending.value = false;
    }
  }

  // Only the explicitly labelled switch action supplies this flag. Model options,
  // keyboard shortcuts and automatic catalog resolution keep the review path.
  function switchWithHistory(key: string, agentKey: string) {
    return selectComposerModel(key, agentKey, undefined, true);
  }
  async function selectComposerModel(
    key: string,
    agentKey: string,
    option?: { kind: keyof LocalAgentModelOptions; value: string },
    carryHistory = false,
  ) {
    if (composerSwitchBlockedReason(agentKey)) return;
    const instance = agentRegistrySnapshot.value?.instances.find(
      (entry) => entry.enabled && composerAgentKey(entry) === agentKey,
    );
    const entry = instance && composerCatalog.value[instance.instanceId];
    const model =
      entry?.status === 'ready' ? entry.models.find((item) => item.key === key) : undefined;
    if (!instance || !model) return;
    const gesture = carryHistory ? captureHandoff(agentKey, model.modelId) : undefined;
    if (carryHistory && !gesture) {
      toast.error(t('aiAssistant.composer.handoffChanged'));
      return;
    }
    const request = ++explicitRuntimeSelection;
    ++newThreadSelectionEpoch;
    const identity = resolveIdentity();
    const conversationId = chatSession.chatConversationId.value;
    if (!localAgent || !agentRegistryClient) return;
    nativeSelectionPending.value = true;
    try {
      let id = instance.legacyConnectionId;
      if (!id) {
        if (instance.instanceId !== instance.driver)
          throw new Error('Native instance has no connection');
        const beforeMaterialization = (await agentRegistryClient.list()).instances.find(
          (item) => item.instanceId === instance.instanceId,
        );
        if (
          !beforeMaterialization ||
          !beforeMaterialization.enabled ||
          beforeMaterialization.driver !== instance.driver ||
          beforeMaterialization.revision !== instance.revision ||
          beforeMaterialization.legacyConnectionId
        )
          throw new Error('Native Agent changed before connection materialization');
        try {
          const updated = await agentRegistryClient.execute({
            action: 'update',
            instanceId: instance.instanceId,
            expectedRevision: instance.revision,
            patch: {},
          });
          if (
            !updated ||
            !('instanceId' in updated) ||
            updated.instanceId !== instance.instanceId ||
            !('legacyConnectionId' in updated)
          )
            throw new Error('Native Agent connection could not be resolved');
          id = updated.legacyConnectionId;
        } catch (error) {
          // Resolve a concurrent idempotent materialization from fresh authority.
          const latest = (await agentRegistryClient.list()).instances.find(
            (item) => item.instanceId === instance.instanceId,
          );
          if (!latest?.enabled || !latest.legacyConnectionId) throw error;
          id = latest.legacyConnectionId;
        }
      }
      if (disposed || identity !== resolveIdentity() || request !== explicitRuntimeSelection)
        return;
      const [connections, latest] = await Promise.all([
        localAgent.listConnections(),
        agentRegistryClient.list(),
      ]);
      if (
        disposed ||
        identity !== resolveIdentity() ||
        request !== explicitRuntimeSelection ||
        conversationId !== chatSession.chatConversationId.value
      )
        return;
      const active = latest.instances.find(
        (item) =>
          item.instanceId === instance.instanceId &&
          item.enabled &&
          item.legacyConnectionId === id &&
          item.driver === instance.driver,
      );
      if (
        !id ||
        !active ||
        !connections.some(
          (item) => item.id === id && item.enabled && item.driver === instance.driver,
        )
      )
        throw new Error('Native Agent connection is no longer available');
      // Explicit selection needs an identity-bound membership check. This is a
      // snapshot read only: a missing, stale or unavailable observation never
      // starts a native process. Sending still performs the real native check.
      const [verified, beforeCommitSnapshot] = await Promise.all([
        localAgent.cachedCatalogConnection?.(id) ?? null,
        agentRegistryClient.list(),
      ]);
      if (
        disposed ||
        identity !== resolveIdentity() ||
        request !== explicitRuntimeSelection ||
        conversationId !== chatSession.chatConversationId.value
      )
        return;
      if (verified) {
        if (verified.status === 'login_required' || verified.status === 'not_installed')
          throw new Error('Native model is no longer available; check the instance again');
        if (
          verified.status === 'ready' &&
          !verified.models.some((item) => item.id === model.modelId)
        )
          throw new Error('Native model is no longer available; check the instance again');
      }
      const beforeCommit = beforeCommitSnapshot.instances.find(
        (item) => item.instanceId === instance.instanceId,
      );
      if (
        !beforeCommit ||
        !beforeCommit.enabled ||
        beforeCommit.driver !== instance.driver ||
        beforeCommit.legacyConnectionId !== id
      )
        throw new Error('Native Agent changed before model selection was committed');
      // Do not commit a partial empty-model selection. All failures preserve draft and prior route.
      if (chatSession.chatLoading.value || isWorkflowSelectionLocked()) return;
      // An open conversation moves to the new Agent in place (T3 provider.switch):
      // same conversation id and history, new Agent session with a handoff.
      if (conversationId) {
        if (!(await switchNativeConversation(conversationId, id, model.modelId, gesture))) return;
      } else {
        chatSession.runtimeChoice.value = {
          runtimeKind: 'local_agent',
          connectionId: id,
          modelId: model.modelId,
        };
      }

      if (option) {
        // A level chosen on the previewed model is committed with it.
        const identityKey = `${id}::${model.modelId}`;
        nativeModelSelections.value = {
          ...nativeModelSelections.value,
          [identityKey]: {
            ...nativeModelSelections.value[identityKey],
            [option.kind]: option.value,
          },
        };
      }
      if (!instance.legacyConnectionId) void loadAgentRegistry();
      await localChoices.refresh();
      if (
        request === explicitRuntimeSelection &&
        conversationId === chatSession.chatConversationId.value
      )
        rememberSelection();
    } catch (error) {
      if (!disposed && identity === resolveIdentity() && request === explicitRuntimeSelection)
        toast.error(getAIErrorMessage(error, t, 'aiAssistant.local.actionFailed'));
    } finally {
      if (request === explicitRuntimeSelection) nativeSelectionPending.value = false;
    }
  }
  function selectPermission(mode: AIChatPermissionMode) {
    if (chatSession.chatLoading.value) return;
    explicitPermission = true;
    permissionMode.value = resolveCompatibleRuntimeMode(mode, supportedRuntimeModes.value);
    savePermission();
    rememberSelection();
  }

  /** Whether a remembered selection can still be applied to a new conversation. */
  function availabilityOf(selection: ComposerSessionSelection): NewSessionAvailability {
    const snapshot = agentRegistrySnapshot.value;
    // Cold start: the registry has not answered yet. Apply the remembered choice
    // and let the existing snapshot semantics (unavailable/loading) present it.
    if (!snapshot) return 'pending';
    const instance =
      selection.runtimeKind === 'local_agent'
        ? snapshot.instances.find(
            (entry) => composerAgentKey(entry) === `local:${selection.connectionId}`,
          )
        : snapshot.instances.find((entry) => entry.instanceId === selection.agentInstanceId);
    if (!instance || !instance.enabled) return 'unavailable';
    const entry = composerCatalog.value[instance.instanceId];
    if (!entry || entry.status === 'loading') return 'pending';
    if (entry.status !== 'ready') return 'unavailable';
    if (selection.runtimeKind === 'local_agent')
      return entry.models.some((model) => model.modelId === selection.modelId)
        ? 'ready'
        : 'unavailable';
    if (!selection.modelKey) return 'ready';
    return entry.models.some((model) => model.key === selection.modelKey) ? 'ready' : 'unavailable';
  }

  /** Write the current explicit choice back as this identity's sticky memory. */
  function rememberSelection() {
    if (disposed) return;
    const choice = chatSession.runtimeChoice.value;
    const next: ComposerSessionSelection =
      choice.runtimeKind === 'local_agent'
        ? { runtimeKind: 'local_agent', connectionId: choice.connectionId, modelId: choice.modelId }
        : {
            runtimeKind: 'builtin',
            ...(modelSelection.selectedAgentId.value
              ? { agentInstanceId: modelSelection.selectedAgentId.value }
              : {}),
            ...(modelSelection.selectedModelKey.value
              ? { modelKey: modelSelection.selectedModelKey.value }
              : {}),
          };
    if (Object.keys(nativeModelSelections.value).length)
      next.nativeOptions = { ...nativeModelSelections.value };
    if (explicitPermission) next.permissionMode = permissionMode.value;
    else if (stickySelection?.permissionMode) next.permissionMode = stickySelection.permissionMode;
    stickySelection = writeStickySelection(next, resolveIdentity());
  }

  function applySelection(selection: ComposerSessionSelection) {
    if (selection.runtimeKind === 'local_agent' && selection.connectionId && selection.modelId) {
      // Restore every remembered per-model option first, then make sure the
      // applied model has its own entry even when only flat fields were saved.
      if (selection.nativeOptions)
        nativeModelSelections.value = {
          ...selection.nativeOptions,
          ...nativeModelSelections.value,
        };
      const seeded = nativeOptionsForSelection(selection);
      if (seeded)
        nativeModelSelections.value = {
          ...nativeModelSelections.value,
          [seeded.key]: { ...nativeModelSelections.value[seeded.key], ...seeded.options },
        };
      chatSession.runtimeChoice.value = {
        runtimeKind: 'local_agent',
        connectionId: selection.connectionId,
        modelId: selection.modelId,
      };
    } else {
      const restored =
        selection.modelKey && modelSelection.selectModel(selection.modelKey) === 'selected';
      // A catalogue that has not loaded yet still restores the Agent; its model
      // is restored by the normal persisted-preference sync once it arrives.
      if (!restored && selection.agentInstanceId)
        modelSelection.selectAgent(selection.agentInstanceId);
      chatSession.runtimeChoice.value = { runtimeKind: 'builtin' };
    }
    if (!selection.permissionMode) return;
    // Sticky/default permissions stay subject to the Agent's supported modes.
    explicitPermission = true;
    permissionMode.value = resolveCompatibleRuntimeMode(
      selection.permissionMode,
      supportedRuntimeModes.value,
    );
  }

  /** The Agent/model part of a selection, ignoring tunables that never reset a session. */
  function choiceSignature(selection: ComposerSessionSelection): string {
    return JSON.stringify({
      runtimeKind: selection.runtimeKind,
      connectionId: selection.connectionId,
      modelId: selection.modelId,
      agentInstanceId: selection.agentInstanceId,
      modelKey: selection.modelKey,
    });
  }
  function currentSelection(): ComposerSessionSelection {
    const choice = chatSession.runtimeChoice.value;
    if (choice.runtimeKind === 'local_agent')
      return {
        runtimeKind: 'local_agent',
        connectionId: choice.connectionId,
        modelId: choice.modelId,
      };
    const agentInstanceId = modelSelection.selectedAgentId.value;
    const modelKey = modelSelection.selectedModelKey.value;
    return {
      runtimeKind: 'builtin',
      ...(agentInstanceId ? { agentInstanceId } : {}),
      ...(modelKey ? { modelKey } : {}),
    };
  }

  /**
   * Initialise an empty, unconversationed composer from the explicit new-session
   * default, then sticky memory. Re-entrant: as the Agent directory arrives this
   * re-evaluates the explicit default and falls back exactly once.
   */
  function applyNewSessionSelection(): 'applied' | 'fallback' | 'none' {
    if (disposed) return 'none';
    if (chatSession.chatConversationId.value || chatSession.chatTimeline.value.length) {
      autoSessionApply = null;
      return 'none';
    }
    if (autoSessionApply && autoSessionApply.selection !== explicitRuntimeSelection) {
      // The user chose after the automatic apply; never overwrite that choice.
      autoSessionApply = null;
      return 'none';
    }
    const resolution = resolveNewSessionSelection({
      explicit: readNewSessionDefault(resolveIdentity()),
      sticky: stickySelection,
      availability: availabilityOf,
    });
    if (!resolution.selection) return 'none';
    const choice = choiceSignature(resolution.selection);
    // A reset (new conversation) can restore a runtime default after the first
    // apply, so compare the live choice rather than only remembering the last one.
    if (autoSessionApply?.choice === choice && choiceSignature(currentSelection()) === choice)
      return 'none';
    applySelection(resolution.selection);
    autoSessionApply = {
      choice,
      explicit: resolution.source === 'explicit',
      selection: explicitRuntimeSelection,
    };
    if (!resolution.explicitDefaultFallback) return 'applied';
    const identity = resolveIdentity();
    if (fallbackNotifiedIdentity !== identity) {
      fallbackNotifiedIdentity = identity;
      toast.warning(t('aiAssistant.composer.newSessionDefaultUnavailable'));
    }
    return 'fallback';
  }
  watch(
    [agentRegistrySnapshot, composerCatalog],
    () => {
      if (autoSessionApply?.explicit) applyNewSessionSelection();
    },
    { flush: 'sync' },
  );

  return {
    permissionMode,
    composerInitializing,
    composerLoading,
    modelCatalogLoading,
    loadAgentRegistry,
    currentNativeModelOptions,
    selectNativeModelOption,
    modelSelection,
    composerAgents,
    selectedComposerAgent,
    composerCatalog,
    composerModels,
    composerModelKey,
    composerSwitchBlockedReason,
    selectComposerModel,
    switchWithHistory,
    selectPermission,
    applyNewSessionSelection,
    selectRuntimeChoice,
    readExplicitRuntimeSelection: () => explicitRuntimeSelection,
    bumpNewThreadSelectionEpoch: () => ++newThreadSelectionEpoch,
    readNewThreadSelectionEpoch: () => newThreadSelectionEpoch,
    handoffPrompt,
    finishHandoff,
    markDisposed: () => {
      finishHandoff(null);
      disposed = true;
    },
    isDisposed: () => disposed,
  };
}
