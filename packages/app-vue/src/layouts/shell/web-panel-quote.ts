/**
 * Plain-text quote formatting for the isolated web panel (#1945).
 *
 * Page content is untrusted: selections and titles are normalized to plain
 * text, never rendered as HTML or injected as Markdown structure.
 */
export const QUOTE_MAX_CHARS = 10_000;
export const TASK_DESCRIPTION_QUOTE_MAX = 2_000;

export function sanitizeQuoteText(value: unknown, maxChars = QUOTE_MAX_CHARS): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
    .slice(0, maxChars);
}

function sanitizeLine(value: unknown, maxChars: number): string {
  return sanitizeQuoteText(value, maxChars * 2)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

export function formatWebPanelQuote(input: {
  selection: string;
  title: string;
  url: string;
  sourceLabel: string;
}): string {
  const selection = sanitizeQuoteText(input.selection);
  const title = sanitizeLine(input.title, 200);
  const url = sanitizeLine(input.url, 2_000);
  const label = sanitizeLine(input.sourceLabel, 40) || 'Source';
  return `${selection}\n\n${label}: ${title || url}\n${url}`;
}

export function appendQuoteToMarkdown(existing: string, quote: string): string {
  const content = typeof existing === 'string' ? existing : '';
  const separator = content.trim().length > 0 ? '\n\n' : '';
  return `${content.replace(/\s+$/, '')}${separator}${quote}\n`;
}

/** Returns null when the quote would grow the task description past its UI limit. */
export function appendQuoteToTaskDescription(
  existing: string | null | undefined,
  quote: string,
  maxLength = TASK_DESCRIPTION_QUOTE_MAX,
): string | null {
  const content = typeof existing === 'string' ? existing : '';
  const next = appendQuoteToMarkdown(content, quote).replace(/\n$/, '');
  return next.length <= maxLength ? next : null;
}
