// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type { NativeAgentEvent, NativeAgentItem } from '../native-events';

/**
 * Port of T3 `provider-acp/src/server/runtimeModel.ts` reduced to tool state.
 *
 * T3 keeps a full turn model (messages, plans, tool content). MemoFlow's public
 * driver boundary already normalizes text and reasoning through
 * `NativeItemStream`, so only the tool lifecycle needs a reducer here: a
 * tool_call/tool_call_update pair must become one stable item with a running →
 * terminal transition, without retaining provider arguments or result bodies.
 */

const MAX_LABEL = 64;
const TOOL_IDENTIFIER = /^[a-z][a-z0-9]*(?:[_.:-][a-z0-9]+)*$/u;

/** ACP titles can carry raw shell arguments; only a bare identifier is safe to show. */
export function safeToolLabel(value: string | null | undefined): string | undefined {
  return value && value.length <= MAX_LABEL && TOOL_IDENTIFIER.test(value) ? value : undefined;
}

export interface AcpToolUpdate {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: string | null;
  status?: string | null;
}

interface ToolState {
  item: NativeAgentItem;
  label: string;
  terminal: boolean;
}

const TERMINAL = new Set(['completed', 'failed', 'denied']);

function activityState(
  status: string | null | undefined,
): 'running' | 'completed' | 'failed' | 'denied' {
  return status === 'failed'
    ? 'failed'
    : status === 'completed'
      ? 'completed'
      : status === 'denied'
        ? 'denied'
        : 'running';
}

/**
 * Merge tool updates into stable items. The returned events mirror the legacy
 * ACP path exactly (activity plus item start/completion) so timeline behavior
 * does not depend on which driver produced them.
 */
export class AcpToolModel {
  private readonly tools = new Map<string, ToolState>();
  private readonly nextOrdinal: () => number;
  private readonly turnId: string;
  constructor(nextOrdinal: () => number, turnId: string) {
    this.nextOrdinal = nextOrdinal;
    this.turnId = turnId;
  }

  apply(update: AcpToolUpdate): NativeAgentEvent[] {
    const existing = this.tools.get(update.toolCallId);
    if (existing?.terminal) return [];
    const label =
      update.kind ??
      safeToolLabel(update.title) ??
      safeToolLabel(update.name) ??
      existing?.label ??
      'ACP tool';
    const events: NativeAgentEvent[] = [];
    let state = existing;
    if (!state) {
      const item: NativeAgentItem = {
        itemId: `acp-tool:${update.toolCallId}`,
        kind: 'tool',
        detail: { kind: 'tool', name: label },
        phase: 'unknown',
        status: 'running',
        ordinal: this.nextOrdinal(),
        turnId: this.turnId,
      };
      state = { item, label, terminal: false };
      this.tools.set(update.toolCallId, state);
      events.push({ type: 'item.started', item: { ...item } });
    }
    const activity = activityState(update.status);
    events.push({
      type: 'activity',
      toolCallId: update.toolCallId,
      label: state.label,
      state: activity,
      kind: state.item.kind,
      phase: state.item.phase,
      ordinal: state.item.ordinal,
    });
    if (TERMINAL.has(update.status ?? '')) {
      state.terminal = true;
      state.item.status =
        update.status === 'failed'
          ? 'failed'
          : update.status === 'denied'
            ? 'cancelled'
            : 'completed';
      events.push({ type: 'item.completed', item: { ...state.item } });
    }
    return events;
  }

  /**
   * Settle every running tool when the turn ends, exactly once. A normally
   * completed turn marks an unfinished tool `failed`, matching the legacy
   * `NativeItemStream`; cancellation marks it `cancelled`.
   */
  finish(status: 'completed' | 'cancelled'): NativeAgentEvent[] {
    const events: NativeAgentEvent[] = [];
    for (const state of this.tools.values()) {
      if (state.terminal || state.item.status !== 'running') continue;
      state.terminal = true;
      state.item.status = status === 'cancelled' ? 'cancelled' : 'failed';
      events.push({ type: 'item.completed', item: { ...state.item } });
    }
    return events;
  }
}
