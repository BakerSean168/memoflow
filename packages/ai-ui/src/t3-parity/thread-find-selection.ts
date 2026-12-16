// From T3 Code 1019012e5, apps/server/src/orchestration-v2/ThreadFind.ts (MIT).
// The Vue projection supplies local row and page identifiers instead of Effect SQL positions.
import { countThreadSearchOccurrences } from './thread-search';

export interface FindDocument {
  readonly entryId: string;
  readonly runId: string | null;
  readonly groupId: string | null;
  readonly count: number;
  readonly beforeCreatedAt?: number;
}

interface OrchestrationV2SearchThreadInput {
  readonly index?: number;
  readonly start?: { entryId: string; occurrence: number };
  readonly offset?: number;
}

export function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

export function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, 'index' | 'start' | 'offset'>,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}
