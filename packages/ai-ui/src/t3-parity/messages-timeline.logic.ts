/**
 * T3 Code timeline projection, ported function by function from
 * `apps/web/src/components/chat/MessagesTimeline.logic.ts` at
 * `59c38681cac474c9e627559c501ee8d7d59e6ed5`.
 *
 * This module is the public facade of the projection: it re-exports the
 * single timeline derivation so importers keep one stable entry point. The
 * implementation is split by responsibility in this directory:
 *
 * - `messages-timeline-messages.ts` — message resolver seam
 * - `messages-timeline-types.ts` — row, fold and input types
 * - `messages-timeline-entry-predicates.ts` — entry/work classification
 * - `messages-timeline-work-labels.ts` — labels, paths, tool-group summaries
 * - `messages-timeline-row-model.ts` — row constructors and scroll helpers
 * - `messages-timeline-turn-folds.ts` — turn/attempt folding
 * - `messages-timeline-row-assembly.ts` — visibility, settling, post-passes
 * - `messages-timeline-rows.ts` — the row projection
 * - `messages-timeline-incremental.ts` — streaming row caches
 *
 * `chat-items-to-timeline.ts` adapts MemoFlow's canonical `ChatItem[]` into
 * these entries, and the timeline components render the rows. `agentActivity.ts`
 * retains only run timing.
 *
 * Differences from upstream are recorded in
 * `docs/internals/ai-chat-t3-port-map.md` (§8) and `UPSTREAM.md` next to this
 * file: Vue/Nx surface, MemoFlow's clock/timing input, and T3-only product
 * capabilities (worktree setup, revert counts, Codex directive copy rendering,
 * provider-specific compaction detection) are adapters or out of scope here.
 */
export type { MessageResolver } from './messages-timeline-messages';
export {
  timelineEntryRunId,
  workLogEntryIsToolLike,
  workEntryDisplayIndicatesToolFailure,
  workEntryIndicatesToolSuccess,
  workEntryIndicatesToolNeutralStatus,
  timelineEntryStartsResponse,
} from './messages-timeline-entry-predicates';
export {
  workEntryDisplayLabel,
  workEntryReadOutput,
  liveWorkEntryLabel,
  workEntryIsVisibleInGroup,
} from './messages-timeline-work-labels';
export {
  resolveWorkGroupScrollIndex,
  shouldFollowWorkGroupAppend,
  resolveAssistantMessageCopyState,
} from './messages-timeline-row-model';
export type { WorkGroupScrollAnchor } from './messages-timeline-row-model';
export type {
  MessagesTimelineRowContent,
  MessagesTimelineRow,
  StableMessagesTimelineRowsState,
  TurnFold,
  MessagesTimelineRowsInput,
  MessagesTimelineRowsProjection,
} from './messages-timeline-types';
export { liveAnswerPreview } from './messages-timeline-row-assembly';
export {
  deriveMessagesTimelineRows,
  timelineTurnFoldRunIdsByEntryId,
} from './messages-timeline-rows';
export {
  deriveMessagesTimelineRowsWithState,
  computeStableMessagesTimelineRows,
  sameRowsInput,
} from './messages-timeline-incremental';
