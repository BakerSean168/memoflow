import type { ContextChunk } from './platform-context-service';

/** Source line ranges are inclusive and count the serialized frontmatter. */
export function chunkMarkdown(path: string, source: string, revision: string): ContextChunk[] {
  const lines = source.split('\n');
  const chunks: ContextChunk[] = [];
  const headings: string[] = [];
  let start = source.startsWith('---\n') ? lines.indexOf('---', 1) + 1 : 0;
  let fence = '';
  let headingPath: string[] = [];
  const flush = (end: number) => {
    const content = lines.slice(start, end).join('\n');
    if (content.trim())
      chunks.push({
        path,
        headingPath: [...headingPath],
        lineStart: start + 1,
        lineEnd: end,
        content,
        revision,
      });
  };
  for (let i = start; i < lines.length; i++) {
    const marker = lines[i].match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = '';
      continue;
    }
    if (fence) continue;
    const heading = lines[i].match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flush(i);
      start = i;
      headings.length = heading[1].length - 1;
      headings[heading[1].length - 1] = heading[2];
      headingPath = headings.filter(Boolean);
    }
  }
  flush(lines.length);
  return chunks;
}
