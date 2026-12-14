export function normalizeSearchValue(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

export function tokenizeSearchQuery(query: string): string[] {
  return [...new Set(query.normalize('NFKC').trim().split(/\s+/u).filter(Boolean))].slice(0, 8);
}

const searchSegments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function displayedSearchMatch(line: string, start: number, length: number) {
  let originalStart = start;
  let originalEnd = start + length;
  if (line.normalize('NFKC') !== line || line.toLowerCase().length !== line.length) {
    let offset = 0;
    let foundStart = false;
    for (const { segment, index } of searchSegments.segment(line)) {
      const next = offset + normalizeSearchValue(segment).length;
      if (!foundStart && next > start) {
        originalStart = index;
        foundStart = true;
      }
      if (next >= start + length) {
        originalEnd = index + segment.length;
        break;
      }
      offset = next;
    }
  }
  const excerptStart = Math.max(0, originalStart - 120);
  const lineContent = line.slice(excerptStart, excerptStart + 500);
  return {
    lineContent,
    startIndex: originalStart - excerptStart,
    endIndex: Math.min(originalEnd - excerptStart, lineContent.length),
  };
}
