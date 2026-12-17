import { createHash } from 'node:crypto';

/**
 * Text primitives shared by the built-in memory sources (#1668 M14).
 *
 * Everything here is pure: no filesystem, no clock, no host identity. Keeping
 * the encoding, revision, newline and append rules in one leaf module means the
 * file provider, the plain-text adapter and their tests cannot drift apart.
 */
export const TEXT_MEMORY_ENCODING = 'utf-8' as const;

/** Reject lone surrogates so a confirmed write can never produce invalid UTF-8. */
export function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Slice by UTF-16 budget without leaving a lone surrogate at the cut. */
export function sliceText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

/** Revision of an in-memory text snapshot. Never derived from the display text. */
export function textRevision(text: string): string {
  return `text:${createHash('sha256').update(text).digest('hex')}`;
}

function newlineStyle(content: string): '\r\n' | '\n' {
  const match = content.match(/\r\n|\n/u);
  return match?.[0] === '\r\n' ? '\r\n' : '\n';
}

function normalizeNewlines(text: string, style: '\r\n' | '\n'): string {
  return text.replace(/\r\n|\r|\n/gu, style);
}

/** Only append the confirmed text and the single separator required by the existing format. */
export function appendPayload(content: string, text: string): string {
  const style = newlineStyle(content);
  const normalized = normalizeNewlines(text, style);
  const separator = content.length > 0 && !/(?:\r|\n)$/u.test(content) ? style : '';
  return separator + normalized;
}
