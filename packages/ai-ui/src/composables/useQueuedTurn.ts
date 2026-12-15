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
  // This storage is inside Electron's persistent Profile partition, and the
  // key additionally scopes the text to its verified Agent/account and chat.
  // No executable grant, runtime state, environment or native session ID is stored.
  function draftKey() {
    const target = choice.value;
    const identity = owner();
    if (
      !identity ||
      !conversationId.value ||
      options.surface !== 'desktop' ||
      target.runtimeKind !== 'local_agent'
    )
      return;
    const catalog = options.queueCatalog?.();
    if (catalog?.status?.status !== 'ready' || !catalog.status.modelVisibilityContext) return;
    const agent = catalog.connections.find((c) => c.id === target.connectionId && c.enabled);
    if (!agent) return;
    return (
      'ai:held-queued-draft:v1:' +
      JSON.stringify([
        identity,
        conversationId.value,
        target.connectionId,
        target.modelId,
        agent.createdAt,
        agent.revision,
        catalog.status.modelVisibilityContext,
      ])
    );
  }
  type Turn = { id: string; draftKey: string; scope: string; runId?: string; complete: boolean };
  type Slot = { text: string; turn?: Turn };
  const active = shallowRef<Turn>();
  const slots = shallowReactive(new Map<string, Slot>());
  const durable = new Set<string>();
  const item = computed(() => {
    const key = draftKey();
    return key ? slots.get(key) : undefined;
  });
  watch(
    draftKey,
    (key) => {
      if (!key || slots.has(key)) return;
      try {
        const text = localStorage.getItem(key);
        if (text?.trim() && text.length <= 200_000) {
          durable.add(key);
          slots.set(key, { text });
        }
      } catch {
        /* Storage is optional. */
      }
    },
    { immediate: true, flush: 'sync' },
  );
  const canQueue = computed(() =>
    Boolean(
      active.value?.runId && !active.value.complete && !item.value && draft.value.trim() && plain(),
    ),
  );
  function hold(turn = active.value) {
    if (!turn || active.value !== turn) return;
    active.value = undefined;
    const saved = slots.get(turn.draftKey);
    if (saved?.turn === turn) slots.set(turn.draftKey, { text: saved.text });
  }
  function clear() {
    hold();
    slots.clear();
    durable.clear();
  }
  watch(
    owner,
    () => {
      hold();
      const current = draftKey();
      for (const key of slots.keys())
        if (key !== current) {
          slots.delete(key);
          durable.delete(key);
        }
    },
    { flush: 'sync' },
  );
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
    const key = draftKey();
    if (!scope || !options.localAgent || !key) return;
    const turn: Turn = { scope, draftKey: key, id: conversationId.value!, complete: false };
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
    const text = draft.value.trim();
    if (text.length > 200_000) return;
    const key = active.value.draftKey;
    try {
      const existing = localStorage.getItem(key);
      if (existing !== null) {
        if (existing.trim() && existing.length <= 200_000) {
          durable.add(key);
          slots.set(key, { text: existing });
        }
        return;
      }
      localStorage.setItem(key, text);
      durable.add(key);
    } catch {
      /* Keep its original in-memory behavior. */
    }
    slots.set(key, { text, turn: active.value });
    draft.value = '';
  }
  function remove() {
    const key = draftKey();
    if (!key || !slots.has(key)) return false;
    try {
      const saved = localStorage.getItem(key);
      if (
        (durable.has(key) && saved !== slots.get(key)?.text) ||
        (saved !== null && !durable.has(key))
      ) {
        // A second renderer removed or replaced this draft. Never consume its
        // stale copy as a dispatch; reflect the current text as held instead.
        durable.delete(key);
        slots.delete(key);
        if (saved?.trim() && saved.length <= 200_000) {
          durable.add(key);
          slots.set(key, { text: saved });
        }
        return false;
      }
      if (saved !== null) localStorage.removeItem(key);
    } catch {
      // Do not dispatch or move to the composer while a durable copy may remain.
      if (durable.has(key)) return false;
    }
    durable.delete(key);
    slots.delete(key);
    return true;
  }
  function edit() {
    const text = item.value?.text;
    if (!text || draft.value || !plain() || !remove()) return;
    draft.value = text;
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
