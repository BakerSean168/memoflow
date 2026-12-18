// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
/**
 * Provider-local normalization for offline Codex app-server traces.
 *
 * This reducer is intentionally independent of the legacy driver: it reads the
 * recorded protocol fields (turn lifecycle, item records, deltas, completion
 * snapshots) and emits a turn/item semantic sequence. It does not call, wrap or
 * import the legacy driver's mapping functions. Only the JSON shape of the
 * protocol records is shared.
 *
 * Scope of the emitted sequence:
 * - `turn.started` / `turn.completed` preserve the protocol turn status, including
 *   `interrupted`, which the legacy event shape collapses to `cancelled`.
 * - `item.*` mirrors the public item vocabulary (text, reasoning summary, search,
 *   command, file change and generic tools) with stable first-sighting ordinals.
 * - Presentation-only `activity` events and the handshake-derived `session` event
 *   are outside this sequence; they are projections of items/identity, not trace
 *   protocol semantics.
 * - Inbound server requests (approvals, questions) do not occur in the slice-1
 *   corpus, so they are deliberately ignored rather than fabricated here.
 */

export type NormalizedItemKind =
  | 'assistant_text'
  | 'reasoning_summary'
  | 'web_search'
  | 'mcp_tool'
  | 'command'
  | 'file_change'
  | 'tool'
  | 'unknown';
export type NormalizedItemPhase = 'commentary' | 'partial_answer' | 'final_answer' | 'unknown';
export type NormalizedItemStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
export type NormalizedItemDetail =
  | { kind: 'search'; query?: string; resultCount?: number; truncated?: boolean }
  | { kind: 'tool'; name: string; truncated?: boolean }
  | { kind: 'command'; command: string; truncated?: boolean }
  | { kind: 'file'; changeCount?: number; truncated?: boolean };

/** Item as it appears on the public event boundary, with an explicit interrupted status. */
export interface NormalizedItem {
  itemId: string;
  kind: NormalizedItemKind;
  phase: NormalizedItemPhase;
  status: NormalizedItemStatus;
  ordinal: number;
  turnId?: string;
  detail?: NormalizedItemDetail;
  text?: string;
}

export type NormalizedTraceEvent =
  | { type: 'turn.started'; turnId: string }
  | { type: 'turn.completed'; turnId: string; status: 'completed' | 'interrupted' | 'failed' }
  | { type: 'item.started'; item: NormalizedItem }
  | {
      type: 'item.delta';
      itemId: string;
      kind: NormalizedItemKind;
      phase: NormalizedItemPhase;
      ordinal: number;
      delta: string;
      channel: 'text' | 'reasoning';
    }
  | { type: 'item.completed'; item: NormalizedItem };

interface TraceState {
  threadId?: string;
  turnId?: string;
  nextOrdinal: number;
  ordinals: Map<string, number>;
  phases: Map<string, NormalizedItemPhase>;
  texts: Map<string, string>;
  lastDelta: Map<string, string>;
  reasoningParts: Map<string, { turnId: string; nativeItemId: string; index: number }>;
  startedTurns: Set<string>;
}

const ITEM_DETAIL_TEXT_MAX = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function itemKind(type: string): NormalizedItemKind {
  switch (type) {
    case 'agentMessage':
      return 'assistant_text';
    case 'reasoning':
      return 'reasoning_summary';
    case 'webSearch':
      return 'web_search';
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return 'mcp_tool';
    case 'commandExecution':
      return 'command';
    case 'fileChange':
      return 'file_change';
    default:
      return 'unknown';
  }
}

function itemPhase(phase: unknown): NormalizedItemPhase {
  return phase === 'commentary' || phase === 'partial_answer' || phase === 'final_answer'
    ? phase
    : 'unknown';
}

function itemStatus(status: unknown): NormalizedItemStatus {
  if (status === 'failed') return 'failed';
  if (status === 'declined' || status === 'cancelled') return 'cancelled';
  return 'completed';
}

function publicText(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return value;
}

const TOOL_IDENTIFIER = /^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$/u;

function safeToolIdentifier(name: string | undefined): string | undefined {
  return name && name.length <= 64 && TOOL_IDENTIFIER.test(name) ? name : undefined;
}

function itemDetail(item: Record<string, unknown>, kind: NormalizedItemKind) {
  if (kind === 'web_search') {
    const action = isRecord(item.action) ? item.action : undefined;
    const results = Array.isArray(item.results) ? item.results : undefined;
    const query = publicText(item.query) ?? publicText(action?.query);
    return {
      kind: 'search' as const,
      ...(query ? { query: query.slice(0, ITEM_DETAIL_TEXT_MAX) } : {}),
      ...(results ? { resultCount: Math.min(results.length, 1_000) } : {}),
      ...((results?.length ?? 0) > 1_000 || (query?.length ?? 0) > ITEM_DETAIL_TEXT_MAX
        ? { truncated: true }
        : {}),
    };
  }
  if (kind === 'mcp_tool')
    return { kind: 'tool' as const, name: safeToolIdentifier(text(item.tool)) ?? 'mcpToolCall' };
  if (kind === 'command') {
    const command = publicText(item.command);
    return command
      ? {
          kind: 'command' as const,
          command: command.slice(0, ITEM_DETAIL_TEXT_MAX),
          ...(command.length > ITEM_DETAIL_TEXT_MAX ? { truncated: true } : {}),
        }
      : { kind: 'tool' as const, name: 'commandExecution' };
  }
  if (kind === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : undefined;
    return {
      kind: 'file' as const,
      ...(changes ? { changeCount: Math.min(changes.length, 1_000) } : {}),
      ...((changes?.length ?? 0) > 1_000 ? { truncated: true } : {}),
    };
  }
  return undefined;
}

function ordinalFor(state: TraceState, itemId: string): number {
  const existing = state.ordinals.get(itemId);
  if (existing !== undefined) return existing;
  const ordinal = state.nextOrdinal++;
  state.ordinals.set(itemId, ordinal);
  return ordinal;
}

function reasoningKey(turnId: string, nativeItemId: string, index: number): string {
  return JSON.stringify([turnId, nativeItemId, 'summary', index]);
}

function emitReasoningStarted(
  events: NormalizedTraceEvent[],
  state: TraceState,
  key: string,
  turnId: string,
) {
  if (state.reasoningParts.has(key)) return;
  events.push({
    type: 'item.started',
    item: {
      itemId: key,
      turnId,
      kind: 'reasoning_summary',
      phase: 'unknown',
      status: 'running',
      ordinal: ordinalFor(state, key),
    },
  });
}

function emitItemDelta(
  events: NormalizedTraceEvent[],
  state: TraceState,
  itemId: string,
  channel: 'text' | 'reasoning',
  delta: string,
) {
  if (!delta) return;
  const dedupeKey = `${channel}:${itemId}`;
  // A repeat of the previous frame is transport duplication, not new text.
  if (channel !== 'reasoning' && state.lastDelta.get(dedupeKey) === delta) return;
  state.lastDelta.set(dedupeKey, delta);
  state.texts.set(itemId, (state.texts.get(itemId) ?? '') + delta);
  events.push({
    type: 'item.delta',
    itemId,
    kind: channel === 'reasoning' ? 'reasoning_summary' : 'assistant_text',
    phase: state.phases.get(itemId) ?? 'unknown',
    ordinal: ordinalFor(state, itemId),
    delta,
    channel,
  });
}

function completeReasoningPart(
  events: NormalizedTraceEvent[],
  state: TraceState,
  key: string,
  turnId: string,
  status: NormalizedItemStatus,
) {
  const body = state.texts.get(key);
  if (!body) return;
  events.push({
    type: 'item.completed',
    item: {
      itemId: key,
      turnId,
      kind: 'reasoning_summary',
      phase: 'unknown',
      status,
      ordinal: ordinalFor(state, key),
      text: body,
    },
  });
}

function completePendingReasoning(
  events: NormalizedTraceEvent[],
  state: TraceState,
  turnId: string,
  status: NormalizedItemStatus,
) {
  for (const [key, part] of state.reasoningParts) {
    if (part.turnId !== turnId) continue;
    completeReasoningPart(events, state, key, turnId, status);
    state.reasoningParts.delete(key);
  }
}

function describeItem(
  item: Record<string, unknown>,
  completed: boolean,
  turnId: string,
  state: TraceState,
): NormalizedItem {
  const itemId = String(item.id);
  const kind = itemKind(String(item.type));
  const phase = itemPhase(item.phase);
  state.phases.set(itemId, phase);
  let body: string | undefined;
  if (completed) {
    if (kind === 'assistant_text' && typeof item.text === 'string') body = item.text;
    if (body !== undefined) state.texts.set(itemId, body);
  }
  const detail = itemDetail(item, kind);
  return {
    itemId,
    kind,
    phase,
    status: completed ? itemStatus(item.status) : 'running',
    ordinal: ordinalFor(state, itemId),
    turnId,
    ...(detail ? { detail } : {}),
    ...(body !== undefined ? { text: body } : {}),
  };
}

function handleTurnStarted(
  events: NormalizedTraceEvent[],
  state: TraceState,
  params: Record<string, unknown>,
) {
  const threadId = text(params.threadId);
  const turn = isRecord(params.turn) ? params.turn : undefined;
  const turnId = text(turn?.id);
  if (threadId === undefined || turnId === undefined) return;
  if (state.threadId !== undefined && state.threadId !== threadId) return;
  if (state.turnId !== undefined && state.turnId !== turnId) return;
  state.threadId = threadId;
  state.turnId = turnId;
  if (state.startedTurns.has(turnId)) return;
  state.startedTurns.add(turnId);
  events.push({ type: 'turn.started', turnId });
}

function handleTurnCompleted(
  events: NormalizedTraceEvent[],
  state: TraceState,
  params: Record<string, unknown>,
) {
  const threadId = text(params.threadId);
  const turn = isRecord(params.turn) ? params.turn : undefined;
  const turnId = text(turn?.id);
  if (threadId === undefined || turnId === undefined) return;
  if (state.threadId !== undefined && state.threadId !== threadId) return;
  if (state.turnId !== undefined && state.turnId !== turnId) return;
  const status = text(turn?.status);
  const completed = status === 'completed';
  completePendingReasoning(
    events,
    state,
    turnId,
    completed ? 'completed' : status === 'interrupted' ? 'interrupted' : 'cancelled',
  );
  events.push({
    type: 'turn.completed',
    turnId,
    status: completed ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed',
  });
}

function scopedTurn(
  state: TraceState,
  params: Record<string, unknown>,
): { threadId: string; turnId: string } | undefined {
  const threadId = text(params.threadId);
  const turnId = text(params.turnId);
  if (threadId === undefined || turnId === undefined) return undefined;
  if (state.threadId !== undefined && state.threadId !== threadId) return undefined;
  if (state.turnId !== undefined && state.turnId !== turnId) return undefined;
  return { threadId, turnId };
}

function handleItemStartedOrCompleted(
  events: NormalizedTraceEvent[],
  state: TraceState,
  completed: boolean,
  params: Record<string, unknown>,
) {
  const scope = scopedTurn(state, params);
  const item = isRecord(params.item) ? params.item : undefined;
  if (!scope || !item || typeof item.id !== 'string' || typeof item.type !== 'string') return;
  if (item.type === 'userMessage') return;
  if (item.type === 'reasoning') {
    // Only the completion snapshot is public; raw thought/parts are not surfaced.
    if (!completed) return;
    const summaries = Array.isArray(item.summary) ? item.summary : [];
    summaries.forEach((entry, index) => {
      const key = reasoningKey(scope.turnId, item.id as string, index);
      const summaryText = typeof entry === 'string' && entry ? entry : undefined;
      if (summaryText !== undefined) state.texts.set(key, summaryText);
      if (state.reasoningParts.has(key)) {
        completeReasoningPart(events, state, key, scope.turnId, itemStatus(item.status));
        state.reasoningParts.delete(key);
      } else if (summaryText !== undefined) {
        // Completion-only summary: report the authoritative snapshot without
        // inventing a start/delta that never occurred on the wire.
        events.push({
          type: 'item.completed',
          item: {
            itemId: key,
            turnId: scope.turnId,
            kind: 'reasoning_summary',
            phase: 'unknown',
            status: itemStatus(item.status),
            ordinal: ordinalFor(state, key),
            text: summaryText,
          },
        });
      }
    });
    for (const [key, part] of state.reasoningParts) {
      if (part.turnId !== scope.turnId || part.nativeItemId !== item.id) continue;
      completeReasoningPart(events, state, key, scope.turnId, itemStatus(item.status));
      state.reasoningParts.delete(key);
    }
    return;
  }
  const descriptor = describeItem(item, completed, scope.turnId, state);
  events.push(
    completed
      ? { type: 'item.completed', item: descriptor }
      : { type: 'item.started', item: descriptor },
  );
}

function handleDelta(
  events: NormalizedTraceEvent[],
  state: TraceState,
  channel: 'text' | 'reasoning',
  params: Record<string, unknown>,
) {
  const scope = scopedTurn(state, params);
  const itemId = text(params.itemId);
  const delta = text(params.delta);
  if (!scope || itemId === undefined || delta === undefined) return;
  if (channel === 'text') {
    emitItemDelta(events, state, itemId, 'text', delta);
    return;
  }
  const index = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0;
  if (!Number.isInteger(index) || index < 0) return;
  const key = reasoningKey(scope.turnId, itemId, index);
  emitReasoningStarted(events, state, key, scope.turnId);
  state.reasoningParts.set(key, { turnId: scope.turnId, nativeItemId: itemId, index });
  emitItemDelta(events, state, key, 'reasoning', delta);
}

/**
 * Normalize one sanitized NDJSON trace into a deterministic turn/item sequence.
 * Non-protocol lines (`transcript_start`, `expect_outbound`, handshake replies,
 * `runtime_exit`) are ignored; they carry no semantic event of their own.
 */
export function normalizeCodexTrace(trace: string): NormalizedTraceEvent[] {
  const state: TraceState = {
    nextOrdinal: 0,
    ordinals: new Map(),
    phases: new Map(),
    texts: new Map(),
    lastDelta: new Map(),
    reasoningParts: new Map(),
    startedTurns: new Set(),
  };
  const events: NormalizedTraceEvent[] = [];
  for (const line of trace.split('\n')) {
    if (line.trim() === '') continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(entry) || entry.type !== 'emit_inbound' || !isRecord(entry.frame)) continue;
    const frame = entry.frame;
    const method = text(frame.method);
    if (method === undefined) continue;
    // `id` marks a response to an outbound request or an inbound server request.
    // The slice-1 corpus contains none of the latter; do not invent requests.
    if (frame.id !== undefined) continue;
    const params = isRecord(frame.params) ? frame.params : {};
    switch (method) {
      case 'turn/started':
        handleTurnStarted(events, state, params);
        break;
      case 'turn/completed':
        handleTurnCompleted(events, state, params);
        break;
      case 'item/agentMessage/delta':
        handleDelta(events, state, 'text', params);
        break;
      case 'item/reasoning/summaryTextDelta':
        handleDelta(events, state, 'reasoning', params);
        break;
      case 'item/started':
        handleItemStartedOrCompleted(events, state, false, params);
        break;
      case 'item/completed':
        handleItemStartedOrCompleted(events, state, true, params);
        break;
      default:
        // Unknown notifications and auxiliary thread/account/usage frames are
        // intentionally not reinterpreted as content.
        break;
    }
  }
  return events;
}
