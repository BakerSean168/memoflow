/**
 * Read-only stream reducer for the shell and thread subscriptions (#1690 C-a-2).
 *
 * The pinned client reducers (`applyShellStreamEvent`, `applyThreadStreamItem`)
 * live under `vendor/t3code` and cannot be imported from the web app bundle,
 * so this module implements the read-only subset the mobile channel consumes:
 *
 * - shell: snapshot + sequence-ordered deltas (`thread.updated`,
 *   `thread.patched`, `thread.removed`, `project.updated/removed`, `cursor`,
 *   `synchronized`), stale sequence ignored;
 * - thread: snapshot + sequence-ordered items (including `text-delta` chunks
 *   folded into `projection.turnItems` and `event` items), stale ignored;
 * - generation isolation: every item carries its connection generation and a
 *   late frame from a superseded generation is dropped;
 * - `dispose` releases callbacks and drops late frames.
 *
 * No write path, approval path or command dispatch exists here. The reducer
 * only produces immutable read state for the UI.
 */
import type {
  MobileT3ChannelState,
  MobileT3ShellDeltaLike,
  MobileT3ShellSnapshotLike,
  MobileT3ThreadShellLike,
  MobileT3ThreadSummary,
} from './channel-types';

const MAX_TEXT_DELTA_CHARS = 2_000_000;

export interface MobileT3ShellState {
  readonly snapshot: MobileT3ShellSnapshotLike | null;
  readonly sequence: number;
  readonly threads: ReadonlyArray<MobileT3ThreadSummary>;
  readonly loaded: boolean;
  readonly generation: number;
}

export interface MobileT3ThreadItemLike {
  readonly kind: string;
  readonly sequence?: number;
  readonly projection?: unknown;
  readonly snapshotSequence?: number;
  readonly event?: { readonly type?: string; readonly payload?: unknown } | undefined;
  readonly target?: string;
  readonly id?: unknown;
  readonly mirrorItemId?: unknown;
  readonly offset?: number;
  readonly chunk?: string;
  readonly done?: boolean;
}

export interface MobileT3ThreadState {
  readonly threadId: string | null;
  readonly projection: unknown | null;
  readonly sequence: number;
  readonly status: 'idle' | 'loading' | 'snapshot' | 'live' | 'closed';
  readonly generation: number;
}

export type MobileT3StreamEvent =
  | {
      readonly type: 'shell';
      readonly generation: number;
      readonly item: unknown;
    }
  | {
      readonly type: 'thread';
      readonly generation: number;
      readonly item: MobileT3ThreadItemLike;
    }
  | {
      readonly type: 'connection';
      readonly generation: number;
      readonly state: MobileT3ChannelState;
    };

export interface MobileT3ThreadStreamOptions {
  /** Called for every accepted state change with the generation that produced it. */
  readonly onShell?: (state: MobileT3ShellState) => void;
  readonly onThread?: (state: MobileT3ThreadState) => void;
  /** Called with a reason when a frame is dropped before state changes. */
  readonly onDropped?: (reason: 'stale-generation' | 'disposed') => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function firstString(...values: readonly unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return '';
}

function toSummary(thread: MobileT3ThreadShellLike): MobileT3ThreadSummary {
  return {
    id: firstString(thread.id),
    projectId: firstString(thread.projectId),
    title: firstString(thread.title),
    status: firstString(thread.status) || 'idle',
    // Contract timestamps decode to DateTime objects; keep a stable read string.
    updatedAt: stringOrNull(thread.updatedAt),
    branch: stringOrNull(thread.branch),
  };
}

function sameSummary(left: MobileT3ThreadSummary, right: MobileT3ThreadSummary): boolean {
  return (
    left.id === right.id &&
    left.projectId === right.projectId &&
    left.title === right.title &&
    left.status === right.status &&
    left.updatedAt === right.updatedAt &&
    left.branch === right.branch
  );
}

/**
 * Apply the read-only subset of a shell delta to a shell snapshot. Mirrors the
 * pinned `applyShellStreamEvent`: deltas with `sequence <= snapshotSequence`
 * are ignored, active/archive locations move rows accordingly.
 */
export function applyShellDelta(
  snapshot: MobileT3ShellSnapshotLike,
  item: MobileT3ShellDeltaLike | Record<string, unknown>,
): MobileT3ShellSnapshotLike {
  const event = asRecord(item);
  if (event === null) return snapshot;
  const kind = typeof event.kind === 'string' ? event.kind : '';
  const sequence = typeof event.sequence === 'number' ? event.sequence : undefined;

  if (kind === 'snapshot') {
    const next = asRecord(event.snapshot);
    if (next !== null && Array.isArray(next.threads)) {
      const threads = next.threads as MobileT3ThreadShellLike[];
      return {
        snapshotSequence: Math.max(0, Number(next.snapshotSequence ?? 0)),
        threads,
      };
    }
    return snapshot;
  }

  if (sequence === undefined || sequence <= snapshot.snapshotSequence) return snapshot;

  const threadsNext = [...snapshot.threads];
  const replaceRow = (id: string, row: MobileT3ThreadShellLike): MobileT3ThreadShellLike[] => {
    const index = threadsNext.findIndex((candidate) => String(candidate.id) === id);
    if (index === -1) threadsNext.push(row);
    else threadsNext[index] = row;
    return threadsNext;
  };
  const removeRow = (id: string): MobileT3ThreadShellLike[] =>
    threadsNext.filter((candidate) => String(candidate.id) !== id);

  switch (kind) {
    case 'cursor':
      return { snapshotSequence: sequence, threads: snapshot.threads };
    case 'thread.updated': {
      const thread = asRecord(event.thread) as unknown as MobileT3ThreadShellLike | null;
      if (thread === null || typeof thread.id !== 'string') return snapshot;
      const rows =
        event.location === 'active' ? replaceRow(thread.id, thread) : removeRow(thread.id);
      return { snapshotSequence: sequence, threads: rows };
    }
    case 'thread.patched': {
      const threadId = typeof event.threadId === 'string' ? event.threadId : null;
      if (threadId === null) return snapshot;
      if (event.location !== 'active') {
        return { snapshotSequence: sequence, threads: removeRow(threadId) };
      }
      const index = threadsNext.findIndex((candidate) => String(candidate.id) === threadId);
      if (index === -1) return { snapshotSequence: sequence, threads: snapshot.threads };
      const patch = asRecord(event.patch);
      threadsNext[index] =
        patch === null
          ? threadsNext[index]!
          : ({ ...threadsNext[index], ...patch } as MobileT3ThreadShellLike);
      return { snapshotSequence: sequence, threads: threadsNext };
    }
    case 'thread.removed': {
      const threadId = typeof event.threadId === 'string' ? event.threadId : null;
      if (threadId === null) return snapshot;
      return { snapshotSequence: sequence, threads: removeRow(threadId) };
    }
    case 'project.updated':
    case 'project.removed':
      // Projects are outside the read-only mobile list scope; advance the
      // sequence and keep the thread rows unchanged.
      return { snapshotSequence: sequence, threads: snapshot.threads };
    default:
      return snapshot;
  }
}

function summarizeThreads(rows: ReadonlyArray<MobileT3ThreadShellLike>): MobileT3ThreadSummary[] {
  return rows.map(toSummary);
}

function appendTextDelta(projection: unknown, item: MobileT3ThreadItemLike): unknown {
  const existing = asRecord(projection);
  if (existing === null) return projection;
  const turnItems = Array.isArray(existing.turnItems) ? [...existing.turnItems] : [];
  const id = item.mirrorItemId ?? item.id;
  if (id === undefined) return projection;
  const index = turnItems.findIndex((candidate) => {
    const record = asRecord(candidate);
    return record !== null && String(record.id) === String(id);
  });
  const chunk = typeof item.chunk === 'string' ? item.chunk : '';
  const isPlan = item.target === 'plan';
  const field = isPlan ? 'text' : 'content';
  if (index === -1) {
    if (chunk.length === 0) return projection;
    turnItems.push({
      id: String(id),
      type: isPlan ? 'plan' : item.target === 'reasoning' ? 'reasoning' : 'agent_message',
      streaming: item.done !== true,
      [field]: chunk,
    });
    return { ...existing, turnItems };
  }
  const current = asRecord(turnItems[index]);
  if (current === null) return projection;
  const prior = typeof current[field] === 'string' ? (current[field] as string) : '';
  if (prior.length + chunk.length > MAX_TEXT_DELTA_CHARS) return projection;
  const atOffset = item.offset === undefined || item.offset <= prior.length;
  turnItems[index] = {
    ...current,
    [field]: atOffset ? prior + chunk : current[field],
    streaming: item.done !== true,
  };
  return { ...existing, turnItems };
}

/**
 * Apply one thread stream item (snapshot / synchronized / event / text-delta)
 * to the read-only thread state. Mirrors the pinned `applyThreadStreamItem`
 * sequence ordering and the text-delta folding the mobile view consumes.
 */
export function applyThreadItem(
  state: MobileT3ThreadState,
  item: MobileT3ThreadItemLike,
): MobileT3ThreadState {
  if (item.kind === 'snapshot') {
    return {
      ...state,
      projection: item.projection ?? null,
      sequence: typeof item.snapshotSequence === 'number' ? item.snapshotSequence : 0,
      status: 'snapshot',
    };
  }
  if (item.kind === 'synchronized') {
    return state.projection !== null && state.status !== 'live'
      ? { ...state, status: 'live' }
      : state;
  }
  const sequence = typeof item.sequence === 'number' ? item.sequence : undefined;
  if (sequence === undefined || sequence <= state.sequence) return state;
  if (item.kind === 'text-delta') {
    const projection = appendTextDelta(state.projection, item);
    if (projection === state.projection) return state;
    return { ...state, projection, sequence, status: 'live' };
  }
  if (item.kind === 'event') {
    const eventType = item.event?.type;
    const payload = asRecord(item.event?.payload);
    if (eventType === 'thread.updated' && payload !== null) {
      const existing = asRecord(state.projection);
      if (existing !== null) {
        return {
          ...state,
          projection: { ...existing, thread: payload.thread ?? existing.thread },
          sequence,
          status: 'live',
        };
      }
    }
    return { ...state, sequence, status: 'live' };
  }
  return { ...state, sequence, status: 'live' };
}

export interface MobileT3ThreadStream {
  getShellState(): MobileT3ShellState;
  getThreadState(): MobileT3ThreadState;
  /** Feed a shell/thread item tagged with the generation that produced it. */
  ingest(event: MobileT3StreamEvent): boolean;
  /** Select a thread; switching resets thread state and keeps shell rows. */
  selectThread(threadId: string | null, generation: number): void;
  /** Advance the accepted generation; older generations' frames are dropped. */
  setGeneration(generation: number): void;
  /** Mark the connection state; a close clears the selected thread view. */
  setConnectionState(state: MobileT3ChannelState): void;
  /** Release callbacks and drop any late frame; idempotent. */
  dispose(): void;
}

/**
 * Create a generation-isolated read-only stream reducer. The stream is a pure
 * state holder: no timers, no window listeners, no upstream subscriptions.
 */
export function createThreadStream(
  options: MobileT3ThreadStreamOptions = {},
): MobileT3ThreadStream {
  let generation = 0;
  let disposed = false;
  let shellState: MobileT3ShellState = {
    snapshot: null,
    sequence: 0,
    threads: [],
    loaded: false,
    generation: 0,
  };
  let threadState: MobileT3ThreadState = {
    threadId: null,
    projection: null,
    sequence: 0,
    status: 'idle',
    generation: 0,
  };

  const shellThreadsChanged = (
    next: MobileT3ShellSnapshotLike | null,
    previous: ReadonlyArray<MobileT3ThreadSummary>,
  ): ReadonlyArray<MobileT3ThreadSummary> => {
    if (next === null) return [];
    const rows = summarizeThreads(next.threads);
    if (
      rows.length === previous.length &&
      rows.every((row, index) => sameSummary(row, previous[index]!))
    ) {
      return previous;
    }
    return rows;
  };

  const emitShell = (next: MobileT3ShellState): void => {
    shellState = next;
    options.onShell?.(next);
  };
  const emitThread = (next: MobileT3ThreadState): void => {
    threadState = next;
    options.onThread?.(next);
  };

  return {
    getShellState: () => shellState,
    getThreadState: () => threadState,

    ingest(event): boolean {
      if (disposed) {
        options.onDropped?.('disposed');
        return false;
      }
      if (event.generation !== generation) {
        options.onDropped?.('stale-generation');
        return false;
      }
      if (event.type === 'shell') {
        const item = asRecord(event.item);
        if (item === null) return false;
        if (item.kind === 'snapshot') {
          const snapshot = asRecord(item.snapshot) as unknown as MobileT3ShellSnapshotLike | null;
          if (snapshot === null || !Array.isArray(snapshot.threads)) return false;
          const sequence = Number(snapshot.snapshotSequence ?? 0);
          emitShell({
            snapshot: { snapshotSequence: sequence, threads: snapshot.threads },
            sequence,
            threads: shellThreadsChanged(snapshot, shellState.threads),
            loaded: true,
            generation,
          });
          return true;
        }
        if (item.kind === 'snapshot-required') {
          emitShell({ ...shellState, loaded: false, snapshot: null, threads: [] });
          return true;
        }
        if (item.kind === 'synchronized') return true;
        const base = shellState.snapshot;
        if (base === null) return false;
        const nextSnapshot = applyShellDelta(base, item);
        if (nextSnapshot === base) return false;
        emitShell({
          snapshot: nextSnapshot,
          sequence: nextSnapshot.snapshotSequence,
          threads: shellThreadsChanged(nextSnapshot, shellState.threads),
          loaded: shellState.loaded,
          generation,
        });
        return true;
      }
      if (event.type === 'thread') {
        if (threadState.threadId === null || threadState.generation !== generation) return false;
        const next = applyThreadItem(threadState, event.item);
        if (next === threadState) return false;
        emitThread(next);
        return true;
      }
      if (event.type === 'connection') {
        if (event.state === 'disconnected' || event.state === 'error') {
          emitThread({ ...threadState, status: 'closed', projection: null, sequence: 0 });
        }
        return true;
      }
      return false;
    },

    selectThread(threadId, nextGeneration): void {
      if (disposed) return;
      if (nextGeneration !== generation) generation = nextGeneration;
      const sameThread = threadId !== null && threadId === threadState.threadId;
      if (sameThread && threadState.generation === generation) return;
      if (threadId === null) {
        emitThread({ threadId: null, projection: null, sequence: 0, status: 'idle', generation });
        return;
      }
      emitThread({ threadId, projection: null, sequence: 0, status: 'loading', generation });
    },

    setGeneration(nextGeneration): void {
      if (disposed) return;
      if (nextGeneration === generation) return;
      generation = nextGeneration;
      if (threadState.threadId !== null) {
        emitThread({
          threadId: threadState.threadId,
          projection: null,
          sequence: 0,
          status: 'loading',
          generation,
        });
      }
      emitShell({ ...shellState, generation, loaded: false });
    },

    setConnectionState(state): void {
      if (disposed) return;
      if (state === 'disconnected' || state === 'error') {
        if (threadState.status !== 'closed') {
          emitThread({ ...threadState, status: 'closed', projection: null, sequence: 0 });
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      // Drop references so late callbacks from a channel cannot observe them.
      shellState = { snapshot: null, sequence: 0, threads: [], loaded: false, generation };
      threadState = { threadId: null, projection: null, sequence: 0, status: 'idle', generation };
    },
  };
}
