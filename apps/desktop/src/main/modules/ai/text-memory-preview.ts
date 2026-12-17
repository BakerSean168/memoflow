import { chunkMarkdown } from '@memoflow/markdown';
import type { MemoryProviderItem } from '@memoflow/ai/ports';
import { sliceText } from './text-memory-text';

/**
 * Preview chunking and budget for the built-in memory sources (#1668 M14).
 *
 * Markdown files reuse the shared M13 parser (`@memoflow/markdown`) so preview
 * sections and context indexing agree on frontmatter and real heading
 * boundaries. Plain text is deliberately not parsed as Markdown: it is split on
 * blank lines, which keeps TXT previews stable even when a line happens to look
 * like a heading. Both paths only ever read; neither rewrites the source.
 */
const MAX_PREVIEW_ITEMS = 100;

export interface PreviewChunk {
  readonly id: string;
  readonly text: string;
}

function splitRawLines(content: string): string[] {
  if (!content) return [];
  return content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function stripLineEnding(line: string): string {
  return line.replace(/\r?\n$/u, '');
}

function chunkMarkdownPreview(content: string): string[] {
  return chunkMarkdown(content, { includeFrontmatter: true }).map((chunk) => chunk.content);
}

function chunkPlainPreview(content: string): string[] {
  const lines = splitRawLines(content);
  if (!lines.length) return [];
  const chunks: string[] = [];
  const push = (start: number, end: number) => {
    const text = lines.slice(start, end).join('');
    if (text.trim()) chunks.push(text);
  };
  let start = 0;
  for (let index = 0; index < lines.length; index++) {
    if (stripLineEnding(lines[index]).trim() !== '') continue;
    let next = index + 1;
    while (next < lines.length && stripLineEnding(lines[next]).trim() === '') next++;
    if (
      next < lines.length &&
      lines.slice(start, index).some((line) => stripLineEnding(line).trim() !== '')
    ) {
      push(start, next);
      start = next;
    }
    index = next - 1;
  }
  push(start, lines.length);
  return chunks;
}

export function previewChunks(content: string, kind: 'markdown' | 'text'): PreviewChunk[] {
  const texts = kind === 'markdown' ? chunkMarkdownPreview(content) : chunkPlainPreview(content);
  return texts.map((text, index) => ({ id: `chunk-${index}`, text }));
}

/** A non-positive or non-finite budget yields no text rather than the whole source. */
export function previewBudget(maxChars: number): number {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return 0;
  return Math.trunc(maxChars);
}

export function selectPreviewItems(
  chunks: readonly PreviewChunk[],
  limit: number,
  maxChars: number,
): MemoryProviderItem[] {
  const maxItems = Number.isFinite(limit)
    ? Math.max(0, Math.min(Math.trunc(limit), MAX_PREVIEW_ITEMS))
    : 0;
  let remaining = previewBudget(maxChars);
  const items: MemoryProviderItem[] = [];
  let consumed = 0;
  for (const chunk of chunks) {
    if (items.length >= maxItems || remaining <= 0) break;
    const text = sliceText(chunk.text, remaining);
    if (!text) break;
    items.push({
      id: chunk.id,
      text,
      truncated: text.length < chunk.text.length,
    });
    remaining -= text.length;
    consumed += 1;
  }
  if (items.length > 0 && consumed < chunks.length) {
    const last = items[items.length - 1];
    items[items.length - 1] = { ...last, truncated: true };
  }
  return items;
}

/** Preview exactly one chunk, or fail closed when the id is unknown. */
export function selectPreviewItem(
  chunks: readonly PreviewChunk[],
  itemId: string,
  limit: number,
  maxChars: number,
): MemoryProviderItem[] | undefined {
  const selected = chunks.find((chunk) => chunk.id === itemId);
  if (!selected) return undefined;
  const budget = previewBudget(maxChars);
  const text = budget > 0 && limit > 0 ? sliceText(selected.text, budget) : '';
  return text ? [{ id: selected.id, text, truncated: selected.text.length > text.length }] : [];
}
