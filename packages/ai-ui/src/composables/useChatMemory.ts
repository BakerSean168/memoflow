import type { MemoryClient } from '@memoflow/ai-client';
import {
  MEMORY_MAX_ITEMS,
  MemoryRefSchema,
  type MemoryBindingSummary,
  type MemoryPreview,
  type MemoryPreviewItem,
  type MemoryResult,
  type MemoryWriteDraft,
  type MemoryWriteResult,
} from '@memoflow/ai-contracts';
import { computed, onScopeDispose, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue';

export type MemorySelectionItem = MemoryPreviewItem &
  Pick<
    MemoryPreview,
    'expiresAt' | 'conversationId' | 'bindingId' | 'bindingVersion' | 'sourceId'
  > & {
    label: string;
  };

export function useMemorySelection() {
  const items = shallowRef<MemorySelectionItem[]>([]);
  let generation = 0;
  function reset() {
    generation++;
    items.value = [];
  }
  function remove(ref: string) {
    items.value = items.value.filter((item) => item.ref !== ref);
  }
  function toggle(
    preview: MemoryPreview,
    label: string,
    item: MemoryPreviewItem,
  ): 'added' | 'removed' | 'full' | 'expired' {
    if (items.value.some((entry) => entry.ref === item.ref)) {
      remove(item.ref);
      return 'removed';
    }
    if (preview.expiresAt <= Date.now()) return 'expired';
    if (items.value.length >= MEMORY_MAX_ITEMS) return 'full';
    const { conversationId, expiresAt, bindingId, bindingVersion, sourceId } = preview;
    items.value = [
      ...items.value,
      { ...item, conversationId, expiresAt, bindingId, bindingVersion, sourceId, label },
    ];
    return 'added';
  }
  // One dispatch only. Recheck after the async composer flush, including A → B → A switches.
  function consume() {
    const current = generation;
    const selected = items.value;
    items.value = [];
    return (id: string) => {
      if (current !== generation) return [];
      const now = Date.now();
      return selected
        .filter(
          (item) =>
            item.conversationId === id &&
            item.expiresAt > now &&
            MemoryRefSchema.safeParse(item.ref).success,
        )
        .map((item) => item.ref);
    };
  }
  return { items, reset, remove, toggle, consume };
}

export function targetOf({ bindingId, bindingVersion }: MemoryBindingSummary) {
  return { bindingId, bindingVersion };
}

export type MemoryPreviewInput = { bindingId: string; bindingVersion: number } & (
  | { operation: 'search'; query: string }
  | { operation: 'get' }
);

export function useChatMemory(input: {
  client: MemoryClient;
  agent: () => string | undefined;
  agentName?: () => string | undefined;
  identity: () => string;
  revision: () => number;
  conversation: Ref<string | null>;
  ensureConversation: (signal: AbortSignal) => Promise<string>;
  selection: ReturnType<typeof useMemorySelection>;
  busy: Ref<boolean>;
}) {
  const { client, selection, conversation, busy } = input;
  const agent = computed(input.agent);
  const agentName = computed(() => input.agentName?.() ?? agent.value);
  const catalog = shallowRef<MemoryResult<'discover'>>();
  const catalogLoading = ref(false);
  const sources = computed(() =>
    catalog.value?.status === 'ok' ? catalog.value.value.sources : [],
  );
  function source(binding: MemoryBindingSummary) {
    return sources.value.find((entry) => entry.sourceId === binding.sourceId);
  }
  const bindings = computed(() =>
    catalog.value?.status === 'ok'
      ? catalog.value.value.bindings.filter(
          (binding) =>
            binding.agentInstanceId === agent.value &&
            binding.state === 'active' &&
            source(binding),
        )
      : [],
  );
  const writable = computed(() =>
    bindings.value.filter(
      (binding) => binding.access === 'read_write' && source(binding)?.capabilities.remember,
    ),
  );
  const defaultWritable = computed(
    () => writable.value.find((binding) => binding.defaultWrite) ?? writable.value[0],
  );
  const epoch = shallowRef(0);
  let request: AbortController | undefined;

  function keepOnlyActiveBindings() {
    selection.items.value = selection.items.value.filter((item) =>
      bindings.value.some(
        (binding) =>
          binding.bindingId === item.bindingId &&
          binding.bindingVersion === item.bindingVersion &&
          binding.sourceId === item.sourceId,
      ),
    );
  }

  function clearCatalog() {
    catalog.value = undefined;
    catalogLoading.value = false;
    selection.items.value = [];
  }

  async function refresh() {
    request?.abort();
    request = undefined;
    const agentInstanceId = agent.value;
    const identity = input.identity();
    if (!agentInstanceId || !identity) {
      clearCatalog();
      return;
    }
    const controller = new AbortController();
    request = controller;
    const { signal } = controller;
    catalogLoading.value = true;
    try {
      const result = await client
        .discover({ agentInstanceId }, signal)
        .catch(() => ({ status: 'unavailable' as const }));
      if (signal.aborted || request !== controller) return;
      if (agent.value !== agentInstanceId || input.identity() !== identity) return;
      catalog.value = result;
      keepOnlyActiveBindings();
    } finally {
      if (request === controller) {
        request = undefined;
        catalogLoading.value = false;
      }
    }
  }

  function findBinding(bindingId: string, bindingVersion: number, agentInstanceId = agent.value) {
    if (!agentInstanceId) return;
    return bindings.value.find(
      (binding) =>
        binding.agentInstanceId === agentInstanceId &&
        binding.bindingId === bindingId &&
        binding.bindingVersion === bindingVersion,
    );
  }

  async function conversationIdFor(signal?: AbortSignal) {
    if (conversation.value) return conversation.value;
    try {
      const id = await input.ensureConversation(signal ?? new AbortController().signal);
      if (!conversation.value && id) conversation.value = id;
      return id || undefined;
    } catch {
      return undefined;
    }
  }

  async function preview(
    requestInput: MemoryPreviewInput,
    signal?: AbortSignal,
  ): Promise<MemoryResult<'preview'>> {
    if (signal?.aborted) return { status: 'cancelled' };
    const agentInstanceId = agent.value;
    const binding = findBinding(requestInput.bindingId, requestInput.bindingVersion);
    if (!agentInstanceId || !binding) return { status: 'unauthorized' };
    const descriptor = source(binding);
    if (!descriptor) return { status: 'unavailable' };
    if (
      (requestInput.operation === 'search' && !descriptor.capabilities.search) ||
      (requestInput.operation === 'get' && !descriptor.capabilities.get)
    )
      return { status: 'failed' };
    const epochAtStart = epoch.value;
    const conversationId = await conversationIdFor(signal);
    if (
      signal?.aborted ||
      epoch.value !== epochAtStart ||
      agent.value !== agentInstanceId ||
      !findBinding(requestInput.bindingId, requestInput.bindingVersion)
    )
      return { status: 'cancelled' };
    if (!conversationId) return { status: 'unavailable' };
    let result: MemoryResult<'preview'>;
    try {
      result =
        requestInput.operation === 'search'
          ? await client.preview(
              {
                agentInstanceId,
                conversationId,
                bindingId: requestInput.bindingId,
                bindingVersion: requestInput.bindingVersion,
                operation: 'search',
                query: requestInput.query,
              },
              signal,
            )
          : await client.preview(
              {
                agentInstanceId,
                conversationId,
                bindingId: requestInput.bindingId,
                bindingVersion: requestInput.bindingVersion,
                operation: 'get',
              },
              signal,
            );
    } catch {
      result = { status: 'unavailable' };
    }
    if (signal?.aborted || epoch.value !== epochAtStart || agent.value !== agentInstanceId)
      return { status: 'cancelled' };
    return result;
  }

  async function prepare(
    prepareInput: { bindingId: string; bindingVersion: number; text: string },
    signal?: AbortSignal,
  ): Promise<MemoryResult<'prepare'>> {
    if (signal?.aborted) return { status: 'cancelled' };
    const agentInstanceId = agent.value;
    const binding = findBinding(prepareInput.bindingId, prepareInput.bindingVersion);
    if (
      !agentInstanceId ||
      !binding ||
      binding.access !== 'read_write' ||
      !source(binding)?.capabilities.remember
    )
      return { status: 'unauthorized' };
    const epochAtStart = epoch.value;
    const conversationId = await conversationIdFor(signal);
    if (
      signal?.aborted ||
      epoch.value !== epochAtStart ||
      agent.value !== agentInstanceId ||
      !findBinding(prepareInput.bindingId, prepareInput.bindingVersion)
    )
      return { status: 'cancelled' };
    if (!conversationId) return { status: 'unavailable' };
    let result: MemoryResult<'prepare'>;
    try {
      result = await client.prepare(
        {
          agentInstanceId,
          conversationId,
          bindingId: prepareInput.bindingId,
          bindingVersion: prepareInput.bindingVersion,
          text: prepareInput.text,
        },
        signal,
      );
    } catch {
      result = { status: 'unavailable' };
    }
    if (signal?.aborted || epoch.value !== epochAtStart || agent.value !== agentInstanceId)
      return { status: 'cancelled' };
    return result;
  }

  async function confirm(
    draft: MemoryWriteDraft,
    signal?: AbortSignal,
  ): Promise<MemoryWriteResult> {
    if (signal?.aborted) return { status: 'cancelled' };
    if (draft.agentInstanceId !== agent.value) return { status: 'unauthorized' };
    if (!conversation.value || conversation.value !== draft.conversationId)
      return { status: 'expired' };
    if (draft.expiresAt <= Date.now()) return { status: 'expired' };
    if (!findBinding(draft.bindingId, draft.bindingVersion)) return { status: 'unauthorized' };
    try {
      return await client.confirm(
        {
          agentInstanceId: draft.agentInstanceId,
          conversationId: draft.conversationId,
          bindingId: draft.bindingId,
          bindingVersion: draft.bindingVersion,
          draftId: draft.draftId,
        },
        signal,
      );
    } catch {
      return signal?.aborted ? { status: 'cancelled' } : { status: 'unavailable' };
    }
  }

  async function cancel(
    draft: MemoryWriteDraft,
    signal?: AbortSignal,
  ): Promise<MemoryResult<'cancel'>> {
    if (draft.agentInstanceId !== agent.value) return { status: 'cancelled' };
    if (conversation.value && conversation.value !== draft.conversationId)
      return { status: 'cancelled' };
    try {
      return await client.cancel(
        {
          agentInstanceId: draft.agentInstanceId,
          conversationId: draft.conversationId,
          bindingId: draft.bindingId,
          bindingVersion: draft.bindingVersion,
          draftId: draft.draftId,
        },
        signal,
      );
    } catch {
      return { status: 'unavailable' };
    }
  }

  function reset() {
    epoch.value++;
    selection.reset();
  }
  watch(
    [agent, input.identity, input.revision],
    () => {
      reset();
      catalog.value = undefined;
      void refresh();
    },
    { immediate: true, flush: 'sync' },
  );
  watch(
    conversation,
    (_, previous) => {
      if (previous) reset();
    },
    { flush: 'sync' },
  );
  onScopeDispose(() => {
    request?.abort();
    reset();
  });

  return {
    client,
    agent,
    agentName,
    catalog,
    catalogLoading,
    bindings,
    writable,
    defaultWritable,
    source,
    selection,
    epoch,
    conversation,
    busy,
    refresh,
    preview,
    prepare,
    confirm,
    cancel,
    ensureConversation: input.ensureConversation,
  };
}

export type ChatMemoryContext = ReturnType<typeof useChatMemory>;
export const ChatMemoryKey: InjectionKey<ChatMemoryContext> = Symbol('ChatMemory');
