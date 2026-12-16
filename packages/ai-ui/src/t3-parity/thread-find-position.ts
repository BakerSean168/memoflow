type ThreadFindStart = { entryId: string; occurrence: number };
import { collectThreadFindRanges } from './thread-find-highlights';

export function readThreadFindPosition(
  container: HTMLElement,
  query: string,
  resolveEntry: (rowId: string) => string | undefined,
  contentInsetEndAdjustment: number,
): ThreadFindStart | undefined {
  const viewport = container.getBoundingClientRect();
  for (const row of container.querySelectorAll<HTMLElement>('[data-scroll-row]')) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom - contentInsetEndAdjustment)
      continue;
    const rowId = row.dataset.scrollRow;
    const entryId = rowId ? resolveEntry(rowId) : undefined;
    if (!entryId) continue;
    const matches = collectThreadFindRanges(row, query);
    const next = matches.find((match) => match.range.getBoundingClientRect().bottom > viewport.top);
    return { entryId, occurrence: next?.occurrence ?? matches.length };
  }
  return undefined;
}
