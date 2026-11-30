/**
 * Math for chat Markdown.
 *
 * Delimiters and degradation follow T3 Code's Words renderer: `$...$` inline,
 * `$$...$$` display, `\(...\)` inline, `\[...\]` display, and a `math` fence.
 * Money stays text, and unclosed formulas stay their source. TeX is rendered
 * with KaTeX and `trust: false`, so `\href`, `\html*` and other commands that
 * emit active HTML stay inert; unknown commands degrade to KaTeX's own red
 * error, and a formula KaTeX cannot render at all falls back to source code.
 */

import type MarkdownIt from 'markdown-it';
import type { StateBlock, StateInline, Token } from 'markdown-it';
import katex from 'katex';
import { escapeHtml } from '@memoflow/utils/shared';
import './katex.css';
import './chat-markdown-math.css';

const DISPLAY_OPEN = '$$';

function isEscaped(src: string, index: number): boolean {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && src[cursor] === '\\'; cursor -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/** The index of the closing `$$`, or -1. A blank line never appears inside inline text. */
function findDisplayClose(src: string, from: number, to: number): number {
  for (let index = from; index < to - 1; index += 1) {
    if (src[index] === '$' && src[index + 1] === '$' && !isEscaped(src, index)) return index;
  }
  return -1;
}

function findInlineClose(src: string, from: number, to: number): number {
  for (let index = from; index < to; index += 1) {
    if (src[index] === '\n') return -1;
    if (src[index] !== '$' || isEscaped(src, index)) continue;
    // Pandoc: a closing `$` needs a non-space before it and a non-digit after it.
    // T3 also keeps shell variables like `$HOME,$PATH` as text, so a closing `$`
    // followed by an ASCII word character does not close either.
    if (/\s/.test(src[index - 1] ?? '')) return -1;
    if (/[A-Za-z0-9]/.test(src[index + 1] ?? '')) return -1;
    return index;
  }
  return -1;
}

function findBackslashClose(src: string, from: number, to: number, close: string): number {
  for (let index = from; index < to - 1; index += 1) {
    if (src[index] === '\\' && src[index + 1] === close && !isEscaped(src, index)) return index;
  }
  return -1;
}

function pushMath(state: StateInline, tex: string, display: boolean): void {
  const token = state.push('chat_math', '', 0);
  token.content = tex;
  token.meta = { display };
}

function mathInline(state: StateInline, silent: boolean): boolean {
  const { src, pos, posMax } = state;

  if (src[pos] === '\\') {
    const delimiter = src[pos + 1];
    if (delimiter !== '(' && delimiter !== '[') return false;
    const display = delimiter === '[';
    const close = findBackslashClose(src, pos + 2, posMax, display ? ']' : ')');
    if (close < 0) return false;
    const tex = src.slice(pos + 2, close).trim();
    if (!tex) return false;
    if (!silent) {
      pushMath(state, tex, display);
      state.pos = close + 2;
    }
    return true;
  }

  if (src[pos] !== '$') return false;

  if (src.startsWith(DISPLAY_OPEN, pos)) {
    const close = findDisplayClose(src, pos + 2, posMax);
    if (close < 0) return false;
    const tex = src.slice(pos + 2, close).trim();
    if (!tex) return false;
    if (!silent) {
      pushMath(state, tex, true);
      state.pos = close + 2;
    }
    return true;
  }

  // A single `$` opens inline math only when a non-space follows it.
  if (!src[pos + 1] || /\s/.test(src[pos + 1])) return false;
  const close = findInlineClose(src, pos + 1, posMax);
  if (close < 0) return false;
  const tex = src.slice(pos + 1, close);
  if (!silent) {
    pushMath(state, tex, false);
    state.pos = close + 1;
  }
  return true;
}

/** `$$` on its own line opens a display block that ends at a line ending in `$$`. */
function mathBlock(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const opening = state.src.slice(start, state.eMarks[startLine]);
  if (!opening.startsWith(DISPLAY_OPEN)) return false;
  // Any other `$` on the opening line makes this inline math, handled by the inline rule.
  if ((opening.match(/\$/g) ?? []).length !== 2) return false;
  if (silent) return true;

  const lines = [opening.slice(DISPLAY_OPEN.length)];
  for (let line = startLine + 1; line < endLine; line += 1) {
    const text = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
    // As in TeX, a display block holds no blank line.
    if (text.trim() === '') return false;
    const trimmed = text.trimEnd();
    if (trimmed.endsWith(DISPLAY_OPEN)) {
      const close = trimmed.length - DISPLAY_OPEN.length;
      if (!isEscaped(trimmed, close)) {
        lines.push(trimmed.slice(0, close));
        const tex = lines.join('\n').trim();
        if (!tex) return false;
        const token = state.push('chat_math', '', 0);
        token.block = true;
        token.content = tex;
        token.meta = { display: true };
        token.map = [startLine, line + 1];
        state.line = line + 1;
        return true;
      }
    }
    lines.push(text);
  }
  return false;
}

export function renderMathHtml(tex: string, display: boolean): string {
  const wrapper = display
    ? '<span class="ai-chat-math ai-chat-math-display" data-chat-math="display">'
    : '<span class="ai-chat-math ai-chat-math-inline" data-chat-math="inline">';
  try {
    const rendered = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
      maxSize: 20,
      maxExpand: 1000,
    });
    return `${wrapper}${rendered}</span>`;
  } catch {
    // A formula KaTeX cannot render at all stays readable as its source.
    return `<code class="ai-chat-math-fallback" data-chat-math="fallback">${escapeHtml(tex)}</code>`;
  }
}

export function chatMarkdownMath(md: MarkdownIt): void {
  md.inline.ruler.before('escape', 'chat-math', mathInline);
  md.block.ruler.before('paragraph', 'chat-math-block', mathBlock);
  md.renderer.rules.chat_math = (tokens: Token[], index: number) => {
    const token = tokens[index];
    return renderMathHtml(token.content, token.meta?.display === true);
  };
}
