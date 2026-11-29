/**
 * In-conversation find bookkeeping, ported in shape from T3 Code's
 * `threadFind.ts` / `threadFindHighlights.ts` (MIT, Copyright (c) 2026 T3 Tools
 * Inc.). T3 searches the server projection; MemoFlow searches the timeline data
 * so text folded behind "Worked for" is still findable.
 */
export interface ThreadFindEntry {
  readonly rowId: string;
  readonly turnKey: string | null;
  readonly groupId: string | null;
  readonly texts: readonly string[];
}

export interface ThreadFindMatch {
  readonly rowId: string;
  readonly occurrence: number;
  readonly turnKey: string | null;
  readonly groupId: string | null;
}

const HIGHLIGHT_NAME = 'memoflow-thread-find';
const ACTIVE_HIGHLIGHT_NAME = 'memoflow-thread-find-active';

function clampIndex(index: number, total: number): number {
  if (total <= 0 || !Number.isFinite(index) || index < 0) return 0;
  return Math.min(Math.trunc(index), total - 1);
}

export function stepThreadFindIndex(index: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  const clamped = clampIndex(index, total);
  return (((clamped + delta) % total) + total) % total;
}

export function formatThreadFindCount(index: number, total: number): string {
  return total <= 0 ? '0/0' : `${clampIndex(index, total) + 1}/${total}`;
}

function occurrences(text: string, query: string): number[] {
  if (!query) return [];
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const offsets: number[] = [];
  let from = 0;
  for (;;) {
    const offset = haystack.indexOf(needle, from);
    if (offset < 0) return offsets;
    offsets.push(offset);
    from = offset + needle.length;
  }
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
      const count = occurrences(text, needle).length;
      for (let offset = 0; offset < count; offset += 1) {
        matches.push({
          rowId: entry.rowId,
          occurrence: occurrence + offset,
          turnKey: entry.turnKey,
          groupId: entry.groupId,
        });
      }
      occurrence += count;
    }
  }
  return matches;
}

type HighlightRegistry = { set(name: string, highlight: unknown): void; delete(name: string): void };

function highlightRegistry(): HighlightRegistry | undefined {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return css?.highlights;
}

function activeHighlight(): unknown | undefined {
  const ctor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
  return ctor;
}

/**
 * Collects the DOM ranges matching `query` in one scroll row, in document
 * order. Only text marked `data-thread-find-text` is searched, so chrome like
 * fold labels or action buttons never inflates the count.
 */
export function collectRowFindRanges(
  row: Element,
  query: string,
  documentRef: Document,
): Range[] {
  const needle = query.trim();
  if (!needle) return [];
  const ranges: Range[] = [];
  const scopes = Array.from(row.querySelectorAll<HTMLElement>('[data-thread-find-text]')).filter(
    (scope) => !scope.parentElement?.closest('[data-thread-find-text]'),
  );
  for (const scope of scopes) {
    let text = '';
    const nodes: { node: Node; start: number; end: number }[] = [];
    const flush = () => {
      for (const offset of occurrences(text, needle)) {
        const start = nodes.find((entry) => entry.end > offset);
        const end = [...nodes].reverse().find((entry) => entry.start < offset + needle.length);
        if (!start || !end) continue;
        const range = documentRef.createRange();
        range.setStart(start.node, offset - start.start);
        range.setEnd(end.node, offset + needle.length - end.start);
        ranges.push(range);
      }
      text = '';
      nodes.length = 0;
    };
    const visit = (node: Node) => {
      if (node.nodeType === 1) {
        const element = node as Element;
        if (
          element.matches(
            'svg, script, style, [data-thread-find-ignore], [role="toolbar"], [aria-hidden="true"]',
          )
        ) {
          flush();
          return;
        }
      }
      if (node.nodeType === 3) {
        const value = node.nodeValue ?? '';
        const start = text.length;
        text += value;
        nodes.push({ node, start, end: text.length });
      }
      for (const child of node.childNodes) visit(child);
    };
    visit(scope);
    flush();
  }
  return ranges;
}

/** Paints inactive and active find ranges; a no-op where CSS Highlight is absent. */
export function paintThreadFindHighlights(
  container: HTMLElement,
  query: string,
  activeRowId: string | null,
  activeOccurrence: number,
): void {
  const registry = highlightRegistry();
  clearThreadFindHighlights();
  if (!registry || !activeHighlight() || !query.trim()) return;
  const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-scroll-row]'));
  const active: Range | null = (() => {
    if (!activeRowId) return null;
    const row = rows.find((candidate) => candidate.dataset.scrollRow === activeRowId);
    if (!row) return null;
    return collectRowFindRanges(row, query, container.ownerDocument)[activeOccurrence] ?? null;
  })();
  const inactive: Range[] = [];
  for (const row of rows) {
    for (const range of collectRowFindRanges(row, query, container.ownerDocument)) {
      if (range !== active) inactive.push(range);
    }
  }
  const HighlightCtor = (globalThis as { Highlight: new (...ranges: Range[]) => unknown }).Highlight;
  if (inactive.length) registry.set(HIGHLIGHT_NAME, new HighlightCtor(...inactive));
  if (active) registry.set(ACTIVE_HIGHLIGHT_NAME, new HighlightCtor(active));
}

export function clearThreadFindHighlights(): void {
  const registry = highlightRegistry();
  registry?.delete(HIGHLIGHT_NAME);
  registry?.delete(ACTIVE_HIGHLIGHT_NAME);
}
