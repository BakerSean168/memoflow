import {
  computed,
  onScopeDispose,
  shallowReactive,
  shallowRef,
  triggerRef,
  watch,
  type Ref,
} from 'vue';
import type {
  AssistantRuntimeChoice,
  AssistantRuntimeEvent,
  LocalAgentConnection,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import type { UseAIChatSessionOptions } from './useAIChatSession';

export type QueueCatalog = {
  connections: readonly LocalAgentConnection[];
  status: LocalAgentStatus | null;
  revision: number;
};

/** One explicit, text-only next turn. This is not an outbox or a retry engine. */
export function useQueuedTurn(
  options: UseAIChatSessionOptions,
  conversationId: Ref<string | null>,
  choice: Ref<AssistantRuntimeChoice>,
  draft: Ref<string>,
  plain: () => boolean,
) {
  const owner = () => options.queueIdentity?.();
  function binding(catalog = options.queueCatalog?.()) {
    const target = choice.value;
    if (
      !owner() ||
      !conversationId.value ||
      target.runtimeKind !== 'local_agent' ||
      options.surface !== 'desktop' ||
      !catalog
    )
      return;
    const connection = catalog.connections.find((c) => c.id === target.connectionId);
    const status = catalog.status;
    if (
      !connection?.enabled ||
      status?.status !== 'ready' ||
      !status.modelVisibilityContext ||
      !status.models.some((m) => m.id === target.modelId)
    )
      return;
    return JSON.stringify([
      owner(),
      conversationId.value,
      target.connectionId,
      target.modelId,
      catalog.revision,
      connection.createdAt,
      connection.revision,
      connection.nativePermissionMode,
      connection.writeScopes,
      status.modelVisibilityContext,
      options.getPermissionMode?.(),
      options.getNativeModelOptions?.(),
    ]);
  }
  type Turn = { id: string; scope: string; runId?: string; complete: boolean };
  const active = shallowRef<Turn>();
  const slots = shallowReactive(new Map<string, { text: string; turn?: Turn }>());
  const item = computed(() => slots.get(conversationId.value ?? ''));
  const canQueue = computed(() =>
    Boolean(
      active.value?.runId && !active.value.complete && !item.value && draft.value.trim() && plain(),
    ),
  );
  function hold(turn = active.value) {
    if (!turn || active.value !== turn) return;
    active.value = undefined;
    const saved = slots.get(turn.id);
    if (saved?.turn === turn) slots.set(turn.id, { text: saved.text });
  }
  function clear() {
    hold();
    slots.clear();
  }
  watch(owner, clear, { flush: 'sync' });
  watch(
    () => (active.value ? binding() : undefined),
    (scope) => {
      if (active.value && active.value.scope !== scope) hold();
    },
    { flush: 'sync' },
  );
  onScopeDispose(clear);
  function begin() {
    hold();
    const scope = binding();
    if (!scope || !options.localAgent) return;
    const turn: Turn = { scope, id: conversationId.value!, complete: false };
    active.value = turn;
    return turn;
  }
  function observe(turn: Turn | undefined, event: AssistantRuntimeEvent) {
    if (!turn || active.value !== turn) return;
    if (event.conversationId !== turn.id || !event.runId || turn.complete) {
      hold(turn);
      return;
    }
    if (!turn.runId && event.type === 'assistant.run.started') {
      turn.runId = event.runId;
      triggerRef(active);
    } else if (
      event.runId !== turn.runId ||
      event.type === 'assistant.run.started' ||
      event.type.endsWith('.required') ||
      event.type === 'assistant.run.failed' ||
      event.type === 'assistant.run.cancelled'
    ) {
      hold(turn);
      return;
    } else if (event.type === 'assistant.run.completed') {
      turn.complete = true;
      triggerRef(active);
    }
  }
  function enqueue() {
    if (!canQueue.value || item.value || !active.value?.runId || active.value.complete) return;
    slots.set(active.value.id, { text: draft.value.trim(), turn: active.value });
    draft.value = '';
  }
  function remove() {
    if (conversationId.value) slots.delete(conversationId.value);
  }
  function edit() {
    if (!item.value || draft.value || !plain()) return;
    draft.value = item.value.text;
    remove();
  }
  async function release(turn: Turn | undefined) {
    const slot = item.value;
    const client = options.localAgent;
    const target = choice.value;
    if (
      !turn ||
      active.value !== turn ||
      !turn.complete ||
      !slot ||
      slot.turn !== turn ||
      !client ||
      target.runtimeKind !== 'local_agent'
    )
      return;
    // Never infer a successful prior turn from the spinner disappearing.
    try {
      const [connections, status, rows] = await Promise.all([
        client.listConnections(),
        client.cachedCatalogConnection(target.connectionId),
        client.listConversations(),
      ]);
      const fresh = options.queueCatalog?.();
      const row = rows.find((c) => c.id === turn.id);
      if (
        !fresh ||
        row?.connectionId !== target.connectionId ||
        row.modelId !== target.modelId ||
        row.status === 'Archived' ||
        binding({ ...fresh, connections, status }) !== turn.scope
      )
        return;
      if (
        active.value !== turn ||
        slot !== item.value ||
        draft.value ||
        !plain() ||
        binding() !== turn.scope
      )
        return;
      return { text: slot.text, valid: () => binding() === turn.scope };
    } catch {
      return;
    }
  }
  return { item, canQueue, enqueue, remove, edit, begin, observe, release, hold };
}
