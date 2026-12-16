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

const MAX_MESSAGES = 8;
type Entry = { id: string; text: string };
function validEntry(row: Entry) {
  return (
    row &&
    typeof row.id === 'string' &&
    row.id.length > 0 &&
    typeof row.text === 'string' &&
    row.text.trim().length > 0 &&
    row.text.length <= 200_000
  );
}

/** Explicit ordinary text only. Only an uninterrupted in-memory run chain may dispatch. */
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
    const identity = owner();
    const id = conversationId.value;
    if (
      choice.value.runtimeKind === 'local_agent' &&
      identity &&
      id &&
      options.surface === 'desktop'
    )
      return JSON.stringify([identity, id]);
    return undefined;
  }
  function savedChat(scope: string) {
    const tuple: unknown = JSON.parse(scope);
    if (Array.isArray(tuple) && typeof tuple[0] === 'string' && typeof tuple[1] === 'string') {
      return JSON.stringify(tuple.slice(0, 2));
    }
    return undefined;
  }
  type Turn = { id: string; draftKey: string; scope: string; runId?: string; complete: boolean };
  type Slot = { entries: readonly Entry[]; turn?: Turn; token?: string };
  const enqueueBlocked = shallowRef(false);
  const active = shallowRef<Turn>();
  let editing: { turn: Turn; id: string; position: number } | undefined;
  let generation = 0;
  const trackBinding = shallowRef(false);
  watch(
    draft,
    (text) => {
      if (!text) editing = undefined;
    },
    { flush: 'sync' },
  );
  const slots = shallowReactive(new Map<string, Slot>());
  const queue = computed(() => {
    const key = draftKey();
    return key ? slots.get(key) : undefined;
  });
  const entries = computed(() => queue.value?.entries ?? []);
  function read(key: string): (Slot & { scope: string; token: string }) | null {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const x = JSON.parse(raw);
    // Existing one-message drafts used the generation token as their only identity.
    const rows: Entry[] = x.entries === undefined ? [{ id: x.token, text: x.text }] : x.entries;
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > MAX_MESSAGES ||
      !rows.every(validEntry) ||
      new Set(rows.map((row) => row.id)).size !== rows.length ||
      typeof x.scope !== 'string' ||
      typeof x.token !== 'string' ||
      !x.token
    ) {
      throw new Error('Invalid held queue');
    }
    return { entries: rows.map(({ id, text }) => ({ id, text })), scope: x.scope, token: x.token };
  }
  // Replace the complete snapshot, never persist a turn or dispatch permission.
  function replace(scope: string, rows: readonly Entry[], turn?: Turn, key?: string) {
    if (!rows.length) {
      if (key) localStorage.removeItem(key);
      slots.delete(scope);
      return;
    }
    const token = key ? crypto.randomUUID() : undefined;
    if (key) localStorage.setItem(key, JSON.stringify({ scope, entries: rows, token }));
    const slot: Slot = { entries: rows, ...(turn ? { turn } : {}), ...(token ? { token } : {}) };
    slots.set(scope, slot);
    return slot;
  }
  function matches(key: string, scope: string, expected: Slot | undefined) {
    const saved = read(key);
    if (!saved && !expected?.token) return true;
    if (saved && savedChat(saved.scope) === scope && saved.token === expected?.token) return true;
    if (expected?.token) slots.delete(scope);
    if (saved && savedChat(saved.scope) === scope && (!expected || expected.token))
      slots.set(scope, { entries: saved.entries, token: saved.token });
    return false;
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
        if (saved && savedChat(saved.scope) === scope)
          slots.set(scope, { entries: saved.entries, token: saved.token });
      }).catch(() => undefined);
    },
    { immediate: true, flush: 'sync' },
  );
  const canQueue = computed(() =>
    Boolean(
      active.value?.runId &&
      !active.value.complete &&
      (!queue.value || queue.value.turn === active.value) &&
      entries.value.length < MAX_MESSAGES &&
      draft.value.trim() &&
      plain(),
    ),
  );
  function hold(turn = active.value) {
    if (!turn || active.value !== turn) return;
    active.value = undefined;
    editing = undefined;
    const saved = slots.get(turn.draftKey);
    if (saved?.turn === turn)
      slots.set(turn.draftKey, {
        entries: saved.entries,
        ...(saved.token ? { token: saved.token } : {}),
      });
  }
  function clear() {
    generation++;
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
    () => (trackBinding.value ? binding() : undefined),
    (scope) => {
      generation++;
      if (active.value && active.value.scope !== scope) hold();
    },
    { flush: 'sync' },
  );
  onScopeDispose(clear);
  function begin(remaining?: Slot) {
    generation++;
    hold();
    const scope = binding();
    const key = draftKey();
    if (!scope || !options.localAgent || !key) return;
    trackBinding.value = true;
    const turn: Turn = { scope, draftKey: key, id: conversationId.value!, complete: false };
    if (remaining && queue.value === remaining) slots.set(key, { ...remaining, turn });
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
    enqueueBlocked.value = false;
    const turn = active.value;
    const identity = owner();
    const text = draft.value.trim();
    if (!canQueue.value || !turn?.runId || !identity || text.length > 200_000) return;
    const expected = queue.value;
    const rows = [...entries.value];
    const edit = editing?.turn === turn ? editing : undefined;
    rows.splice(edit?.position ?? rows.length, 0, { id: edit?.id ?? crypto.randomUUID(), text });
    const current = () =>
      active.value === turn &&
      !turn.complete &&
      draftKey() === turn.draftKey &&
      draft.value.trim() === text &&
      plain() &&
      queue.value === expected;
    function insert(key?: string) {
      if (!current()) return;
      replace(turn!.draftKey, rows, turn, key);
      draft.value = '';
    }
    if (!navigator.locks) {
      if (!expected?.token) insert();
      return;
    }
    try {
      await lock(identity, async () => {
        const target = choice.value;
        if (!current() || target.runtimeKind !== 'local_agent' || !options.localAgent) return;
        const row = (await options.localAgent.listConversations()).find((x) => x.id === turn.id);
        if (
          !current() ||
          row?.connectionId !== target.connectionId ||
          row.modelId !== target.modelId ||
          row.status === 'Archived'
        )
          return;
        const key = storageKey(identity, turn.id);
        if (!matches(key, turn.draftKey, expected)) {
          enqueueBlocked.value = true;
          return;
        }
        // 24 recoverable chats per Profile, independent of the message limit.
        const memoryOnly = expected
          ? !expected.token
          : Object.keys(localStorage).filter((k) => k.startsWith(prefix(identity))).length >= 24;
        insert(memoryOnly ? undefined : key);
      });
    } catch {
      enqueueBlocked.value = current();
      // Never fork a persisted queue, or turn failed validation into permission.
      if (expected) hold(turn);
    }
  }

  async function mutate(
    expected: Slot,
    rows: readonly Entry[],
    valid = () => true,
    consumed?: (remaining?: Slot) => void,
  ) {
    const scope = draftKey(),
      identity = owner(),
      id = conversationId.value;
    if (!scope || !identity || !id || (expected.token && !navigator.locks)) return false;
    const apply = () => {
      if (!valid() || scope !== draftKey() || queue.value !== expected) return false;
      const key = expected.token ? storageKey(identity, id) : undefined;
      if (key && !matches(key, scope, expected)) return false;
      const remaining = replace(scope, rows, expected.turn, key);
      consumed?.(remaining);
      return true;
    };
    try {
      return navigator.locks ? await lock(identity, apply) : apply();
    } catch {
      if (expected.turn) hold(expected.turn);
      return false;
    }
  }
  function removeEntry(id?: string) {
    const expected = queue.value;
    if (!expected || !expected.entries.some((x) => x.id === id)) return Promise.resolve(false);
    return mutate(
      expected,
      expected.entries.filter((x) => x.id !== id),
    );
  }
  function remove() {
    return removeEntry(entries.value[0]?.id);
  }
  async function move(id: string, delta: -1 | 1) {
    const expected = queue.value;
    if (!expected) return;
    const rows = [...expected.entries];
    const index = rows.findIndex((x) => x.id === id);
    const dest = index + delta;
    if (index < 0 || dest < 0 || dest >= rows.length) return;
    rows.splice(dest, 0, ...rows.splice(index, 1));
    await mutate(expected, rows);
  }
  async function edit(id = entries.value[0]?.id) {
    const expected = queue.value;
    const row = expected?.entries.find((x) => x.id === id);
    if (!expected || !row) return false;
    return mutate(
      expected,
      expected.entries.filter((x) => x.id !== id),
      () => !draft.value && plain(),
      () => {
        if (expected.turn)
          editing = { turn: expected.turn, id: row.id, position: expected.entries.indexOf(row) };
        draft.value = row.text;
      },
    );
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
    const slot = queue.value;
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
        slot !== queue.value ||
        draft.value ||
        !plain() ||
        binding() !== turn.scope
      )
        return;
      const authorized = generation;
      const valid = () => generation === authorized && binding() === turn.scope;
      const [head, ...tail] = slot.entries;
      if (!head) return;
      // hold() strips the run in finally. Only that exact snapshot may continue;
      // matching text or a reloaded token is not an authorization.
      return {
        valid,
        async consume(canDispatch: () => boolean) {
          const held = queue.value;
          if (!held || held.entries !== slot.entries || held.turn) return;
          let continuation: { text: string; valid: () => boolean; remaining?: Slot } | undefined;
          await mutate(held, tail, canDispatch, (remaining) => {
            draft.value = head.text;
            continuation = { text: head.text, valid, ...(remaining ? { remaining } : {}) };
          });
          return continuation;
        },
      };
    } catch {
      return;
    }
  }
  return {
    item: computed(() => {
      const current = queue.value;
      const head = current?.entries[0];
      return current && head ? { ...head, token: current.token, turn: current.turn } : undefined;
    }),
    entries,
    move,
    removeEntry,
    canQueue,
    enqueueBlocked,
    capacity: MAX_MESSAGES,
    enqueue,
    remove,
    edit,
    begin,
    observe,
    release,
    hold,
    deleteChat,
  };
}
