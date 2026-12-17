/*
 * T3 Code handoff digest construction sits on `handoff-budget.ts` (e783df705,
 * MIT); the marker-only digest and the receipt projection are local additions.
 */
import {
  renderHistory,
  selectHistory,
  type OrchestrationV2HistoricalMessage,
} from './handoff-budget';
import { utf8Bytes } from './native-context';
import { createHash } from 'node:crypto';
import { selectableHandoffText, type HandoffSelection } from '@memoflow/ai-contracts';
import type { AssistantRuntimeMessageView, LocalAgentContextHandoff } from '@memoflow/ai-contracts';

export interface HandoffItem {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly content: string;
  readonly createdAt: number;
  readonly toolOutcome?: string;
}

export interface BuiltContextHandoff {
  readonly text: string;
  /** Last covered item; persisted so a later switch never resends it. */
  readonly throughItemId: string | null;
  readonly included: number;
  readonly omitted: number;
}

/** Inputs that stay the same for every assembly attempt of one switch. */
export interface HandoffInput {
  readonly conversationId: string;
  readonly fromDriver: string;
  readonly fromModelId: string;
  readonly toDriver: string;
  readonly toModelId: string;
  readonly items: readonly HandoffItem[];
  readonly recovery?: Map<string, HandoffItem>;
  readonly delta?: boolean;
}

function normalize(input: HandoffInput, recovery: boolean) {
  const items = input.items.filter((item) => item.content.trim().length > 0);
  const coverage = [
    `Provider context handoff. Thread: ${input.conversationId}.`,
    `Previous Agent: ${input.fromDriver} (${input.fromModelId}). Current Agent: ${input.toDriver} (${input.toModelId}).`,
    ...(input.delta ? ['Only history since this native session was last active is included.'] : []),
    ...(recovery
      ? [
          'During this turn use memoflow_handoff_read with itemId to recover omitted chat text. Call without itemId to list available IDs.',
        ]
      : []),
  ].join('\n');
  const messages: OrchestrationV2HistoricalMessage[] = items.map((item) => ({
    threadId: input.conversationId,
    runId: null,
    providerThreadId: null,
    itemId: item.id,
    role: item.role,
    kind: item.role + '_message',
    status: 'completed',
    text: item.toolOutcome
      ? item.content + '\n[Tool outcomes: ' + item.toolOutcome + ']'
      : item.content,
  }));
  return { items, coverage, messages };
}

function build(
  input: HandoffInput,
  maxBytes: number,
  options: { includeNone?: boolean },
): BuiltContextHandoff {
  const recovery = input.recovery !== undefined;
  const { items, coverage, messages } = normalize(input, recovery);
  const selected = selectHistory({
    coverage,
    budget: maxBytes,
    messages,
    ...(options.includeNone ? { includeNone: true } : {}),
  });
  const included = selected.messages.length;
  if (!included && !options.includeNone)
    return { text: '', throughItemId: null, included: 0, omitted: items.length };
  if (input.recovery) {
    input.recovery.clear();
    const omitted = new Set(selected.omittedItemIds);
    for (const item of items) if (omitted.has(item.id)) input.recovery.set(item.id, item);
  }
  return {
    text: renderHistory(selected.messages, selected.context),
    throughItemId: included ? selected.messages[included - 1]!.itemId : null,
    included,
    omitted: selected.omittedItems,
  };
}

export function buildContextHandoff(input: HandoffInput & { readonly maxBytes: number }) {
  return build(input, input.maxBytes, {});
}

/**
 * The digest when none of its content fits: coverage, counters and recovery
 * guidance rendered with every item omitted. Its UTF-8 size is exact, so a
 * shared-budget allocator can charge the payload the bytes it will occupy.
 * `recovery` says whether the recovery guidance is part of the digest, which
 * an allocator knows before it builds anything.
 */
export function markerOnlyHandoff(
  input: Omit<HandoffInput, 'recovery'> & { readonly maxBytes: number },
  recovery: boolean,
) {
  const built = build(
    { ...input, ...(recovery ? { recovery: new Map<string, HandoffItem>() } : {}) },
    input.maxBytes,
    { includeNone: true },
  );
  return built.text.length > 0 && utf8Bytes(built.text) <= input.maxBytes ? built : undefined;
}

/** Bind a selection to its exact role and visible body. */
function digest(item: Pick<HandoffItem, 'id' | 'role' | 'content'>): string {
  return createHash('sha256')
    .update(JSON.stringify([item.id, item.role, item.content]))
    .digest('hex');
}

export function handoffReferences(selection: HandoffSelection) {
  return selection.map((item) => ({ id: item.id, digest: digest(item) }));
}

/** Recheck both the exact preview and its original history boundary on every delivery attempt. */
export function selectedHandoffItems(
  messages: readonly AssistantRuntimeMessageView[],
  handoff: Pick<LocalAgentContextHandoff, 'selection' | 'throughItemId' | 'sourceBinding'>,
  conversationId: string,
): HandoffItem[] {
  const { selection, throughItemId } = handoff;
  if (!selection?.length || !throughItemId) return [];
  const boundary = messages.findIndex(
    (message) => message.id === throughItemId && message.conversationId === conversationId,
  );
  if (boundary < 0) return [];
  const allowed = new Map(selection.map((item) => [item.id, item.digest]));
  if (allowed.size !== selection.length) return [];
  const items = handoffItems(
    messages
      .slice(0, boundary + 1)
      .filter(
        (message) =>
          message.conversationId === conversationId &&
          allowed.has(message.id) &&
          allowed.get(message.id) === digest(message),
      ),
    Boolean(handoff.sourceBinding),
  );
  return items.length === selection.length ? items : [];
}

// Native activity labels can contain private paths or command arguments. Only
// expose terminal counts alongside an automatically transferred assistant reply.
function toolOutcome(message: AssistantRuntimeMessageView) {
  if (message.role !== 'assistant' || !message.nativeActivities?.length) return undefined;
  const states = ['completed', 'failed', 'denied'] as const;
  return (
    states
      .flatMap((state) => {
        const count = message.nativeActivities!.filter(
          (activity) => activity.state === state,
        ).length;
        return count ? [`${count} ${state}`] : [];
      })
      .join(', ') || undefined
  );
}
function handoffItems(
  messages: readonly AssistantRuntimeMessageView[],
  automatic: boolean,
): HandoffItem[] {
  return messages.filter(selectableHandoffText).map((message) => ({
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    ...(automatic ? { toolOutcome: toolOutcome(message) } : {}),
  }));
}

/**
 * Whether a saved handoff still applies to the Agent that is about to run.
 *
 * A handoff is consumed by the first turn of the Agent it was written for; a
 * stale handoff from an earlier switch is dropped instead of replayed.
 */
export function handoffAppliesTo(
  handoff: LocalAgentContextHandoff | undefined,
  connectionId: string,
): handoff is LocalAgentContextHandoff {
  return handoff !== undefined && handoff.toConnectionId === connectionId;
}

/** Session-level projection of one switch handoff assembly: counts only, never bodies. */
export interface HandoffReceipt {
  readonly selected: number;
  readonly included: number;
}

/**
 * Reconcile the rendered digest against the payload the allocator kept.
 * The payload must be exactly the digest (never a truncated copy of it); a
 * mismatch refuses the run instead of reporting a receipt that lies.
 */
export function reconcileHandoffReceipt(
  built: BuiltContextHandoff,
  assembledText: string,
  selectedCount: number,
): HandoffReceipt {
  if (built.text !== assembledText)
    throw new RangeError('handoff receipt does not match the assembled payload');
  if (built.included > selectedCount || built.included + built.omitted !== selectedCount)
    throw new RangeError('handoff receipt counts do not reconcile with the selected items');
  return { selected: selectedCount, included: built.included };
}
