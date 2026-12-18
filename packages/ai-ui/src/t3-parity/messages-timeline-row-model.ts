/**
 * Row constructors and work-group scroll helpers.
 *
 * The timeline renders these rows directly, so their shape and ids are the
 * component contract; the projection that decides *which* rows appear lives in
 * `messages-timeline-rows.ts`.
 */

import type { WorkLogEntry } from './types';
import { workEntriesViewedImages } from './messages-timeline-work-labels';
import { renderCodexDirectivesForCopy } from './messages-timeline-entry-predicates';
import type { MessagesTimelineRow } from './messages-timeline-types';

export interface WorkGroupScrollAnchor {
  readonly entryId: string;
  readonly offset: number;
}

export function resolveWorkGroupScrollIndex(
  entries: ReadonlyArray<{ readonly id: string }>,
  anchor: WorkGroupScrollAnchor | undefined,
): { index: number; viewOffset: number } | undefined {
  if (!anchor) return undefined;
  const index = entries.findIndex((entry) => entry.id === anchor.entryId);
  return index < 0 ? undefined : { index, viewOffset: -anchor.offset };
}

export function shouldFollowWorkGroupAppend(
  previous: ReadonlyArray<{ readonly id: string }>,
  entries: ReadonlyArray<{ readonly id: string }>,
  distanceFromEnd: number,
): boolean {
  return (
    previous.length > 0 &&
    entries.length > previous.length &&
    distanceFromEnd <= 1 &&
    previous.every((entry, index) => entry.id === entries[index]?.id)
  );
}

export function workGroupId(timelineEntryId: string): string {
  return `work-group:${timelineEntryId}`;
}

export function expandedWorkGroupRow(
  groupId: string,
  createdAt: string,
  groupedEntries: WorkLogEntry[],
): Extract<MessagesTimelineRow, { kind: 'work' }> {
  return {
    kind: 'work',
    id: `${groupId}:details`,
    createdAt,
    groupedEntries,
    isExpandedToolGroup: true,
  };
}

export function viewedImagesRows(
  groupId: string,
  createdAt: string,
  groupedEntries: ReadonlyArray<WorkLogEntry>,
): Array<Extract<MessagesTimelineRow, { kind: 'viewed-images' }>> {
  const images = workEntriesViewedImages(groupedEntries);
  return images.length === 0
    ? []
    : [{ kind: 'viewed-images', id: `${groupId}:viewed-images`, createdAt, images }];
}

export function resolveAssistantMessageCopyState({
  text,
  showCopyButton,
  streaming,
}: {
  text: string | null;
  showCopyButton: boolean;
  streaming: boolean;
}) {
  const hasText = text !== null && text.trim().length > 0;
  const visible = showCopyButton && hasText && !streaming;
  return {
    text: hasText ? (visible ? renderCodexDirectivesForCopy(text) : text) : null,
    visible,
  };
}
