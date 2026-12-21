import { GatewayReadError } from '@memoflow/agent-gateway';
import { z } from 'zod';

export const markdownRange = z.strictObject({
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  startOffset: z.number().int().nonnegative().default(0),
});

// Keep the worst case (JSON control escapes) below the serialized response budget.
const PAGE_UNITS = 16_000;

export function readMarkdownRange(content: string, range: z.output<typeof markdownRange>) {
  const { startLine, endLine, startOffset } = range;
  const invalid = () => new GatewayReadError('VALIDATION_ERROR');
  if (endLine < startLine) throw invalid();
  let lineStart = 0;
  for (let line = 1; line < startLine; line++) {
    lineStart = content.indexOf('\n', lineStart) + 1;
    if (!lineStart || lineStart === content.length) throw invalid();
  }
  const start = lineStart + startOffset;
  const newline = content.indexOf('\n', lineStart);
  if (start >= content.length || (newline >= 0 && start > newline) || splitsPair(content, start))
    throw invalid();
  let stop = Math.min(start + PAGE_UNITS, content.length);
  if (splitsPair(content, stop)) stop--;
  let line = startLine;
  let nextLineStart = lineStart;
  for (let i = start; i < stop; i++) {
    if (content[i] !== '\n') continue;
    nextLineStart = i + 1;
    if (line++ === endLine) stop = nextLineStart;
  }
  const lastLine = nextLineStart === stop ? line - 1 : line;
  return {
    content: content.slice(start, stop),
    range: { startLine, startOffset, endLine: lastLine },
    partial: start !== 0 || stop !== content.length,
    nextRange:
      stop < content.length && line <= endLine
        ? { startLine: line, startOffset: stop - nextLineStart, endLine }
        : null,
  };
}

function splitsPair(text: string, index: number) {
  return (
    (text[index - 1] === '\r' && text[index] === '\n') ||
    (text.charCodeAt(index - 1) >= 0xd800 &&
      text.charCodeAt(index - 1) <= 0xdbff &&
      text.charCodeAt(index) >= 0xdc00 &&
      text.charCodeAt(index) <= 0xdfff)
  );
}
