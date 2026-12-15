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
  const prefix = (identity: string) => 'ai:held-queued-draft:v2:' + JSON.stringify(identity) + ':';
  const storageKey = (identity: string, id: string) => prefix(identity) + JSON.stringify(id);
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
    return JSON.stringify([
      identity,
      conversationId.value,
      target.connectionId,
      target.modelId,
      agent.createdAt,
      agent.revision,
      catalog.status.modelVisibilityContext,
    ]);
  }
  type Turn = { id: string; draftKey: string; scope: string; runId?: string; complete: boolean };
  type Slot = { text: string; turn?: Turn; token?: string };
  type Saved = { text: string; scope: string; token: string };
  const active = shallowRef<Turn>();
  const slots = shallowReactive(new Map<string, Slot>());
  const item = computed(() => {
    const key = draftKey();
    return key ? slots.get(key) : undefined;
  });
  function read(key: string): Saved | null {
    const raw = localStorage.getItem(key);
    const x = raw ? JSON.parse(raw) : null;
    return x &&
      typeof x.text === 'string' &&
      x.text.trim() &&
      x.text.length <= 200_000 &&
      typeof x.scope === 'string' &&
      typeof x.token === 'string'
      ? x
      : null;
  }
  // Cooperative serialization, not an assertion that localStorage itself is atomic.
  function lock<T>(identity: string, action: () => T | Promise<T>): Promise<T> {
    return navigator.locks.request(prefix(identity), () => Promise.resolve(action()));
  }
  watch(
    draftKey,
    (scope) => {
      const identity = owner(),
        id = conversationId.value;
      if (!scope || !identity || !id || slots.has(scope) || !navigator.locks) return;
      void lock(identity, () => {
        if (draftKey() !== scope || slots.has(scope)) return;
        const saved = read(storageKey(identity, id));
        if (saved?.scope === scope) slots.set(scope, { text: saved.text, token: saved.token });
      }).catch(() => undefined);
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
    if (saved?.turn === turn)
      slots.set(turn.draftKey, {
        text: saved.text,
        ...(saved.token ? { token: saved.token } : {}),
      });
  }
  function clear() {
    hold();
    slots.clear();
  }
  watch(
    owner,
    () => {
      hold();
      const current = draftKey();
      for (const key of slots.keys())
        if (key !== current) {
          slots.delete(key);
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
  async function enqueue() {
    const turn = active.value;
    const identity = owner();
    const text = draft.value.trim();
    if (!canQueue.value || !turn?.runId || !identity || text.length > 200_000) return;
    function stillCurrent() {
      return (
        active.value === turn &&
        !turn!.complete &&
        draftKey() === turn!.draftKey &&
        draft.value.trim() === text &&
        plain() &&
        !item.value
      );
    }
    function insert(token?: string) {
      if (!stillCurrent()) return;
      slots.set(turn!.draftKey, { text, turn, ...(token ? { token } : {}) });
      draft.value = '';
    }
    if (!navigator.locks) {
      insert();
      return;
    }
    try {
      await lock(identity, async () => {
        const target = choice.value;
        if (!stillCurrent() || target.runtimeKind !== 'local_agent' || !options.localAgent) return;
        // Check existence under the same lock used by chat deletion, so a
        // detached renderer cannot write after a local delete.
        const row = (await options.localAgent.listConversations()).find((x) => x.id === turn!.id);
        if (
          !stillCurrent() ||
          row?.connectionId !== target.connectionId ||
          row.modelId !== target.modelId ||
          row.status === 'Archived'
        )
          return;
        const key = storageKey(identity, turn!.id);
        const old = read(key);
        if (old?.scope === turn!.draftKey) {
          slots.set(turn!.draftKey, { text: old.text, token: old.token });
          return;
        }
        // One version per conversation, up to 24 recoverable chats per Profile.
        // Never silently evict other drafts. Overflow remains in this window.
        const count = Object.keys(localStorage).filter((k) =>
          k.startsWith(prefix(identity)),
        ).length;
        if (!old && count >= 24) {
          insert();
          return;
        }
        const token = crypto.randomUUID();
        localStorage.setItem(key, JSON.stringify({ scope: turn!.draftKey, text, token }));
        insert(token);
      });
    } catch {
      insert();
    }
  }
  async function remove(expected = item.value, valid = () => true, onConsumed?: () => void) {
    const scope = draftKey(),
      identity = owner(),
      id = conversationId.value;
    if (!scope || !identity || !id || !expected) return false;
    const consume = () => {
      if (!valid() || scope !== draftKey() || item.value !== expected) return false;
      if (navigator.locks) {
        const key = storageKey(identity, id);
        const saved = read(key);
        if (expected.token !== saved?.token && (expected.token || saved?.scope === scope)) {
          slots.delete(scope);
          if (saved?.scope === scope) slots.set(scope, { text: saved.text, token: saved.token });
          return false;
        }
        if (expected.token) localStorage.removeItem(key);
      }
      slots.delete(scope);
      onConsumed?.();
      return true;
    };
    try {
      return navigator.locks ? await lock(identity, consume) : consume();
    } catch {
      if (!expected.token && valid() && item.value === expected) {
        slots.delete(scope);
        onConsumed?.();
        return true;
      }
      return false;
    }
  }
  async function edit() {
    const expected = item.value;
    const scope = draftKey();
    const valid = () => !draft.value && plain() && scope === draftKey();
    if (!expected || !valid()) return;
    // Transfer in the same lock turn as consumption. Otherwise typing between
    // lock settlement and the assignment can silently drop the held text.
    await remove(expected, valid, () => {
      draft.value = expected.text;
    });
  }
  async function deleteChat(id: string, action: () => Promise<boolean>) {
    const identity = owner();
    if (!identity || options.surface !== 'desktop') return action();
    const key = storageKey(identity, id);
    const cleanup = async () => {
      if (owner() !== identity) return false;
      let backup: string | null;
      try {
        backup = localStorage.getItem(key);
        if (backup !== null) localStorage.removeItem(key);
      } catch {
        return false;
      }
      const result = await action();
      if (!result) {
        if (backup !== null) localStorage.setItem(key, backup);
        return false;
      }
      for (const scope of slots.keys()) {
        const [profile, chat] = JSON.parse(scope) as string[];
        if (profile === identity && chat === id) slots.delete(scope);
      }
      return true;
    };
    try {
      return navigator.locks ? await lock(identity, cleanup) : await cleanup();
    } catch {
      return false;
    }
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
  return { item, canQueue, enqueue, remove, edit, begin, observe, release, hold, deleteChat };
}
