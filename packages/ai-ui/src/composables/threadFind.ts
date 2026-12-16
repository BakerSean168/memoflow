import { countThreadSearchOccurrences } from '../t3-parity/thread-search';

export interface ThreadFindEntry {
  readonly rowId: string;
  readonly runId: string | null;
  readonly groupId: string | null;
  readonly texts: readonly string[];
}

export interface ThreadFindMatch {
  readonly rowId: string;
  readonly occurrence: number;
  readonly runId: string | null;
  readonly groupId: string | null;
}

/** Matches in conversation order; occurrence counts every hit inside one row. */
export function collectThreadFindMatches(
  entries: readonly ThreadFindEntry[],
  query: string,
): ThreadFindMatch[] {
  const needle = query.trim();
  if (!needle) return [];
  const matches: ThreadFindMatch[] = [];
  for (const entry of entries) {
    let occurrence = 0;
    for (const text of entry.texts) {
      const count = countThreadSearchOccurrences(text, needle);
      for (let offset = 0; offset < count; offset += 1) {
        matches.push({
          rowId: entry.rowId,
          occurrence: occurrence + offset,
          runId: entry.runId,
          groupId: entry.groupId,
        });
      }
      occurrence += count;
    }
  }
  return matches;
}
