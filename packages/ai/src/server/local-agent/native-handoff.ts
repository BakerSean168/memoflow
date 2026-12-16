import { renderHistory, selectHistory } from './handoff-budget';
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

export function buildContextHandoff(input: {
  conversationId: string;
  fromDriver: string;
  fromModelId: string;
  toDriver: string;
  toModelId: string;
  items: readonly HandoffItem[];
  /** Remaining shared context budget; the digest never exceeds it. */
  maxBytes: number;
  recovery?: Map<string, HandoffItem>;
  delta?: boolean;
}): BuiltContextHandoff {
  const items = input.items.filter((item) => item.content.trim().length > 0);
  const coverage = [
    `Provider context handoff. Thread: ${input.conversationId}.`,
    `Previous Agent: ${input.fromDriver} (${input.fromModelId}). Current Agent: ${input.toDriver} (${input.toModelId}).`,
    ...(input.delta ? ['Only history since this native session was last active is included.'] : []),
    ...(input.recovery
      ? [
          'During this turn use memoflow_handoff_read with itemId to recover omitted chat text. Call without itemId to list available IDs.',
        ]
      : []),
  ].join('\n');
  const selected = selectHistory({
    coverage,
    budget: input.maxBytes,
    messages: items.map((item) => ({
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
    })),
  });
  const included = selected.messages.length;
  if (!included) return { text: '', throughItemId: null, included: 0, omitted: items.length };
  if (input.recovery) {
    const omitted = new Set(selected.omittedItemIds);
    for (const item of items) if (omitted.has(item.id)) input.recovery.set(item.id, item);
  }
  return {
    text: renderHistory(selected.messages, selected.context),
    throughItemId: selected.messages[included - 1]!.itemId,
    included,
    omitted: selected.omittedItems,
  };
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
