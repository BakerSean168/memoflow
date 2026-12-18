import {
  LocalAgentActivitySchema,
  AssistantRuntimeMessageViewSchema,
} from '@memoflow/ai-contracts';
import { setItemRunTiming, type ChatRunTiming } from './agentActivity';
import type { ChatItem } from './types';
import type { ConversationProjectionState, RawChatItem } from './conversationProjection.types';

function normalizeChatRole(role: unknown): ChatItem['role'] {
  if (role === 'user' || role === 'User') return 'user';
  return 'assistant';
}

/**
 * Role/status/item projection of a single persisted assistant-runtime message
 * into the UI `ChatItem` shape.
 *
 * `forFind` marks search-only history scans: they must neither update the
 * active timeline's timing cache nor trigger a repaint.
 */
export function normalizeChatItem(
  state: ConversationProjectionState,
  item: RawChatItem,
  index: number,
  forFind = false,
): ChatItem {
  const attachments = Array.isArray(item.attachments)
    ? item.attachments.flatMap((attachment) => {
        if (!attachment || typeof attachment !== 'object') return [];
        const candidate = attachment as {
          mediaType?: unknown;
          filename?: unknown;
          previewDataUrl?: unknown;
        };
        if (typeof candidate.mediaType !== 'string' || !candidate.mediaType.trim()) return [];
        return [
          {
            mediaType: candidate.mediaType,
            ...(typeof candidate.filename === 'string' && candidate.filename.trim()
              ? { filename: candidate.filename }
              : {}),
            ...(typeof candidate.previewDataUrl === 'string' &&
            candidate.previewDataUrl.startsWith('data:')
              ? { previewDataUrl: candidate.previewDataUrl }
              : {}),
          },
        ];
      })
    : [];
  const memoryReceipt = AssistantRuntimeMessageViewSchema.shape.memoryReceipt.safeParse(
    item.memoryReceipt,
  ).data;
  const approvalReceipt = AssistantRuntimeMessageViewSchema.shape.approvalReceipt.safeParse(
    item.approvalReceipt,
  ).data;
  const runOutcome = AssistantRuntimeMessageViewSchema.shape.runOutcome.safeParse(
    item.runOutcome,
  ).data;
  const dtoRunTiming = AssistantRuntimeMessageViewSchema.shape.runTiming.safeParse(
    item.runTiming,
  ).data;
  const toolActivities = AssistantRuntimeMessageViewSchema.shape.toolActivities.safeParse(
    item.toolActivities,
  ).data;
  const nativeActivities = LocalAgentActivitySchema.array()
    .max(256)
    .safeParse(item.nativeActivities).data;
  // A reloaded turn must keep its item order; `undefined` means legacy history.
  const items = AssistantRuntimeMessageViewSchema.shape.items.safeParse(item.items).data;
  const localAgentSource = AssistantRuntimeMessageViewSchema.shape.localAgentSource.safeParse(
    item.localAgentSource,
  ).data;
  const reasoning = AssistantRuntimeMessageViewSchema.shape.reasoning.safeParse(
    item.reasoning,
  ).data;
  const activities = [...(toolActivities ?? []), ...(nativeActivities ?? [])];
  const normalized: ChatItem = {
    id: item.id ? String(item.id) : `message-${index}`,
    role: normalizeChatRole(item.role),
    content: typeof item.content === 'string' ? item.content : '',
    ...(reasoning?.trim()
      ? { reasoning, reasoningTruncated: item.reasoningTruncated === true }
      : {}),
    ...(typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
      ? { createdAt: item.createdAt }
      : {}),
    ...(attachments.length ? { attachments } : {}),
    nativeActivities,
    localAgentSource,
    toolActivities,
    ...(items?.length
      ? {
          items: [...items].sort((left, right) => left.ordinal - right.ordinal),
        }
      : {}),
    ...(memoryReceipt ? { memoryReceipt } : {}),
    ...(approvalReceipt
      ? {
          approvals: [
            {
              ...approvalReceipt,
              conversationId: state.chatConversationId.value,
              status:
                approvalReceipt.decision === 'approve'
                  ? ('approved' as const)
                  : ('declined' as const),
            },
          ],
        }
      : {}),
    ...(runOutcome
      ? {
          errorMessage: state.t(
            `aiAssistant.chatPage.tools.run${
              runOutcome.status === 'failed'
                ? 'Failed'
                : runOutcome.status === 'cancelled'
                  ? 'Cancelled'
                  : 'Interrupted'
            }`,
          ),
        }
      : {}),
    status:
      runOutcome?.status === 'cancelled'
        ? 'aborted'
        : runOutcome?.status === 'interrupted'
          ? 'interrupted'
          : runOutcome?.status === 'failed' ||
              activities.some((call) => call.state === 'failed') ||
              items?.some((native) => native.status === 'failed')
            ? 'error'
            : activities.some((call) => call.state === 'running') ||
                items?.some((native) => native.status === 'running')
              ? 'interrupted'
              : 'success',
  };
  if (normalized.role === 'assistant') {
    const runId = localAgentSource?.runId ?? runOutcome?.runId ?? approvalReceipt?.runId;
    if (dtoRunTiming) {
      const timing: ChatRunTiming = {
        runId: dtoRunTiming.runId,
        startedAt: dtoRunTiming.startedAt ?? null,
        completedAt: dtoRunTiming.completedAt ?? null,
        pausedDurationMs: dtoRunTiming.pausedDurationMs ?? 0,
        terminalObserved: dtoRunTiming.completedAt != null,
      };
      // A search scan must not update the active timeline's timing cache or trigger a repaint.
      if (forFind) return Object.assign(normalized, { runTiming: timing });
      setItemRunTiming(normalized, timing);
      if (state.chatConversationId.value) {
        state.recordRunTiming(state.chatConversationId.value, timing, normalized.id);
      }
    } else if (state.chatConversationId.value) {
      const bucket = state.runTimingsByConversation.get(state.chatConversationId.value);
      const cached =
        (runId ? bucket?.byRunId.get(runId) : undefined) ?? bucket?.byMessageId.get(normalized.id);
      if (cached) {
        setItemRunTiming(normalized, cached);
      }
    }
  }
  return normalized;
}
