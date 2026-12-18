/**
 * Chat-only Markdown renderer.
 *
 * Isolated from the Vault note renderer by design: notes share a host-injected
 * parser, chat needs its own primitives (code block actions, details, Mermaid,
 * image gallery, table copy). Both stay behind the same safety rules — raw HTML
 * is disabled and every generated attribute is escaped.
 */

import MarkdownIt, {
  type StateBlock,
  type StateCore,
  type StateInline,
  type Token,
} from 'markdown-it';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { escapeHtml } from '@memoflow/shared-primitives';
import { chatMarkdownMath, renderMathHtml } from './chat-markdown-math';

export interface ChatMarkdownLabels {
  copyCode: string;
  copyTable: string;
  copied: string;
  details: string;
  showCode: string;
  showDiagram: string;
  mermaidError: string;
}

interface ChatMarkdownEnv {
  labels?: ChatMarkdownLabels;
  footnotes?: {
    definitions: Map<string, string>;
    order: string[];
    referenced: Set<string>;
  };
  /** A nested render (a details body) shares definitions but never appends its own section. */
  suppressFootnotes?: boolean;
}

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

const COPY_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
const CHECK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const CODE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>';
const DIAGRAM_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/></svg>';
const GLOBE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';

export const CHAT_MARKDOWN_ICONS = {
  copy: COPY_ICON,
  check: CHECK_ICON,
  code: CODE_ICON,
  diagram: DIAGRAM_ICON,
};

const SAFE_SCHEMES = /^(?:https?|mailto|tel|obsidian):/i;

function isAllowedChatHref(value: string): boolean {
  const href = value.trim();
  if (!href) return false;
  if (href.startsWith('#')) return true;
  if (href.startsWith('/') || href.startsWith('./') || href.startsWith('../')) return true;
  if (SAFE_SCHEMES.test(href)) return true;
  // Block javascript:, data:, vbscript:, file:, and other unapproved schemes.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return false;
  return true;
}

function isExternalHttpHref(href: string): boolean {
  return /^(?:https?:)?\/\//i.test(href.trim());
}

/**
 * The host to fetch a favicon for, or null. Only public DNS names qualify: the
 * assistant can write any URL, and rendering must not probe loopback, private
 * ranges or single-label intranet hosts.
 */
function externalFaviconHost(href: string): string | null {
  try {
    const raw = href.trim();
    const host = new URL(raw.startsWith('//') ? `https:${raw}` : raw).hostname.toLowerCase();
    if (!host.includes('.')) return null;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
    if (/\.(?:local|localhost|internal|home\.arpa|lan|test|invalid)$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

function linkFaviconMarkup(host: string): string {
  return (
    '<span class="ai-chat-link-favicon" data-chat-link-favicon aria-hidden="true">' +
    `<img class="ai-chat-link-favicon-image" data-chat-link-favicon-image src="https://${escapeHtml(host)}/favicon.ico" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">` +
    `<span class="ai-chat-link-favicon-fallback">${GLOBE_ICON}</span>` +
    '</span>'
  );
}

function parseFenceInfo(info: string): { language: string; title: string | null } {
  const trimmed = info.trim();
  if (!trimmed) return { language: '', title: null };
  const candidate = /^([^\s{]+)/.exec(trimmed)?.[1] ?? '';
  const language = candidate.includes('=') ? '' : candidate.toLowerCase();
  const titleMatch = /\btitle=(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
  const title = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').trim() || null;
  return { language, title };
}

function highlightCode(code: string, language: string): string {
  if (!language || !hljs.getLanguage(language)) return escapeHtml(code);
  try {
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}

function actionButton(attribute: string, label: string, icon: string): string {
  return `<button type="button" class="ai-chat-markdown-action" ${attribute} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon}</button>`;
}

function renderCodeBlock(
  code: string,
  language: string,
  title: string | null,
  labels: ChatMarkdownLabels,
): string {
  const label = title ?? (language || 'text');
  const languageAttribute = language ? ` data-language="${escapeHtml(language)}"` : '';
  return (
    `<figure class="ai-chat-code" data-chat-code${languageAttribute}>` +
    `<figcaption class="ai-chat-code-header">` +
    `<span class="ai-chat-code-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
    `<span class="ai-chat-code-actions">${actionButton('data-chat-copy-code', labels.copyCode, COPY_ICON)}</span>` +
    `</figcaption>` +
    `<pre class="ai-chat-code-pre"><code class="hljs${language ? ` language-${escapeHtml(language)}` : ''}">${highlightCode(code, language)}</code></pre>` +
    `</figure>`
  );
}

function renderMermaidBlock(code: string, labels: ChatMarkdownLabels): string {
  return (
    `<figure class="ai-chat-mermaid" data-chat-mermaid data-mermaid-view="diagram" data-mermaid-source="${escapeHtml(encodeURIComponent(code))}">` +
    `<div class="ai-chat-mermaid-actions">` +
    actionButton('data-chat-mermaid-toggle', labels.showCode, CODE_ICON) +
    actionButton('data-chat-copy-code', labels.copyCode, COPY_ICON) +
    `</div>` +
    `<div class="ai-chat-mermaid-body" data-mermaid-target>` +
    `<pre class="ai-chat-mermaid-source" data-mermaid-source-view><code>${escapeHtml(code)}</code></pre>` +
    `</div>` +
    `</figure>`
  );
}

function detailsRule(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const firstLine = state.src.slice(start, state.eMarks[startLine]);
  const openMatch = /^<details(?:\s[^>]*)?>/i.exec(firstLine);
  if (!openMatch) return false;
  const inlineRest = firstLine.slice(openMatch[0].length);

  let depth = 1;
  let closeLine = -1;
  for (let line = startLine + 1; line < endLine; line += 1) {
    const lineText = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]);
    if (/<details\b/i.test(lineText)) depth += 1;
    if (/<\/details>/i.test(lineText)) depth -= 1;
    if (depth === 0) {
      closeLine = line;
      break;
    }
  }
  if (closeLine < 0) return false;
  if (silent) return true;

  const lines: string[] = [];
  if (inlineRest.trim()) lines.push(inlineRest);
  for (let line = startLine + 1; line < closeLine; line += 1) {
    lines.push(state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]));
  }
  const body = lines.join('\n');
  const summaryMatch = /<summary>([\s\S]*?)<\/summary>/i.exec(body);
  const summarySource = summaryMatch?.[1].trim() ?? '';
  const inner = summaryMatch ? body.replace(summaryMatch[0], '') : body;
  const token = state.push('chat_details', '', 0);
  token.block = true;
  token.map = [startLine, closeLine + 1];
  token.meta = {
    open: /\bopen\b/i.test(openMatch[0].slice('<details'.length)),
    summary: summarySource,
    body: inner,
  };
  state.line = closeLine + 1;
  return true;
}

const FOOTNOTE_DEFINITION = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/;
const FOOTNOTE_REFERENCE = /^\[\^([^\]\s]+)\]/;

/** Collects `[^label]: body` definitions; block parsing runs before any reference is read. */
function footnoteDefinitionRule(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const line = state.src.slice(start, state.eMarks[startLine]);
  const match = FOOTNOTE_DEFINITION.exec(line);
  if (!match) return false;
  if (silent) return true;

  const label = match[1].toLowerCase();
  const lines = [match[2] ?? ''];
  let lastLine = startLine;
  let cursor = startLine + 1;
  while (cursor < endLine) {
    const indent = state.sCount[cursor] - state.blkIndent;
    const text = state.src.slice(state.bMarks[cursor] + state.tShift[cursor], state.eMarks[cursor]);
    if (text.trim() === '') {
      // A blank line belongs to the definition only when indented content resumes.
      let probe = cursor + 1;
      while (probe < endLine) {
        const probeText = state.src.slice(
          state.bMarks[probe] + state.tShift[probe],
          state.eMarks[probe],
        );
        if (probeText.trim() !== '') break;
        probe += 1;
      }
      if (probe >= endLine || state.sCount[probe] - state.blkIndent < 4) break;
      for (let blank = cursor; blank < probe; blank += 1) lines.push('');
      cursor = probe;
      continue;
    }
    if (indent < 4) break;
    lines.push(text);
    lastLine = cursor;
    cursor += 1;
  }

  const env = state.env as ChatMarkdownEnv;
  const footnotes = (env.footnotes ??= {
    definitions: new Map(),
    order: [],
    referenced: new Set(),
  });
  if (!footnotes.definitions.has(label)) footnotes.definitions.set(label, lines.join('\n').trim());
  state.line = lastLine + 1;
  return true;
}

/** A `[^label]` reference resolves only when its definition exists; otherwise it stays text. */
function footnoteReferenceRule(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x5b) return false;
  const match = FOOTNOTE_REFERENCE.exec(state.src.slice(state.pos));
  if (!match) return false;
  const footnotes = (state.env as ChatMarkdownEnv).footnotes;
  const label = match[1].toLowerCase();
  if (!footnotes?.definitions.has(label)) return false;
  if (silent) return true;

  let index = footnotes.order.indexOf(label);
  if (index < 0) {
    footnotes.order.push(label);
    index = footnotes.order.length - 1;
  }
  const token = state.push('footnote_ref', 'sup', 0);
  token.meta = { number: index + 1, first: !footnotes.referenced.has(label) };
  footnotes.referenced.add(label);
  state.pos += match[0].length;
  return true;
}

/** Appends one footnotes section for the labels referenced in this document or block. */
function footnoteTailRule(state: StateCore): void {
  // `renderInline` runs the core chain too; a section only belongs to a block document.
  if (state.inlineMode) return;
  const env = state.env as ChatMarkdownEnv;
  if (env.suppressFootnotes) return;
  const footnotes = env.footnotes;
  if (!footnotes || footnotes.order.length === 0) return;
  const token = new state.Token('chat_footnotes', '', 0);
  token.block = true;
  token.meta = { order: [...footnotes.order] };
  state.tokens.push(token);
}

/** GFM task lists: a leading `[ ]` / `[x]` becomes a disabled checkbox. */
function addTaskListTokens(state: StateCore): void {
  const listStack: Token[] = [];
  for (let index = 0; index < state.tokens.length; index += 1) {
    const token = state.tokens[index];
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      listStack.push(token);
      continue;
    }
    if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') {
      listStack.pop();
      continue;
    }
    if (token.type !== 'list_item_open') continue;

    const itemLevel = token.level;
    let inline: Token | null = null;
    for (let cursor = index + 1; cursor < state.tokens.length; cursor += 1) {
      const candidate = state.tokens[cursor];
      if (candidate.type === 'list_item_close' && candidate.level === itemLevel) break;
      if (candidate.type === 'inline') {
        inline = candidate;
        break;
      }
    }
    if (!inline?.children) continue;

    const textIndex = inline.children.findIndex((child) => child.type === 'text');
    if (textIndex < 0) continue;
    const textToken = inline.children[textIndex];
    const marker = /^\[([ xX])\](?:[ \t]+|$)/.exec(textToken.content);
    if (!marker) continue;

    const checked = marker[1].toLowerCase() === 'x';
    textToken.content = textToken.content.slice(marker[0].length);
    const checkbox = new state.Token('task_checkbox', 'input', 0);
    checkbox.attrSet('type', 'checkbox');
    checkbox.attrSet('class', 'ai-chat-task-checkbox');
    checkbox.attrSet('disabled', '');
    checkbox.attrSet('tabindex', '-1');
    if (checked) checkbox.attrSet('checked', '');
    inline.children.splice(textIndex, 0, checkbox);

    token.attrJoin('class', 'ai-chat-task-item');
    token.attrSet('data-chat-task-checked', String(checked));
    const list = listStack[listStack.length - 1];
    if (
      list &&
      !String(list.attrGet('class') ?? '')
        .split(' ')
        .includes('ai-chat-task-list')
    ) {
      list.attrJoin('class', 'ai-chat-task-list');
    }
  }
}

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: true,
});
md.validateLink = isAllowedChatHref;

md.block.ruler.before('paragraph', 'chat-details', detailsRule);
md.block.ruler.before('reference', 'chat-footnote-def', footnoteDefinitionRule);
md.inline.ruler.before('link', 'chat-footnote-ref', footnoteReferenceRule);
md.core.ruler.after('inline', 'chat-footnote-tail', footnoteTailRule);
md.core.ruler.after('inline', 'chat-task-list', addTaskListTokens);
chatMarkdownMath(md);

md.renderer.rules.fence = (tokens, idx, _options, env) => {
  const token = tokens[idx];
  const labels = (env as { labels?: ChatMarkdownLabels }).labels;
  if (parseFenceInfo(token.info).language === 'math') {
    return renderMathHtml(token.content.trim(), true);
  }
  if (!labels) return `<pre><code>${escapeHtml(token.content)}</code></pre>`;
  const { language, title } = parseFenceInfo(token.info);
  if (language === 'mermaid') return renderMermaidBlock(token.content, labels);
  return renderCodeBlock(token.content, language, title, labels);
};

md.renderer.rules.chat_details = (tokens, idx, _options, env) => {
  const chatEnv = env as ChatMarkdownEnv;
  const labels = chatEnv.labels;
  const meta = tokens[idx].meta as { open: boolean; summary: string; body: string };
  const summary = meta.summary
    ? md.renderInline(meta.summary, {
        labels,
        footnotes: chatEnv.footnotes,
        suppressFootnotes: true,
      })
    : escapeHtml(labels?.details ?? 'Details');
  const body = md.render(meta.body, {
    labels,
    footnotes: chatEnv.footnotes,
    suppressFootnotes: true,
  });
  return (
    `<details class="ai-chat-details" data-chat-details${meta.open ? ' open' : ''}>` +
    `<summary class="ai-chat-details-summary">${summary}</summary>` +
    `<div class="ai-chat-details-body">${body}</div>` +
    `</details>`
  );
};

md.renderer.rules.footnote_ref = (tokens, idx) => {
  const { number, first } = tokens[idx].meta as { number: number; first: boolean };
  const id = first ? ` id="ai-chat-fnref-${number}"` : '';
  return (
    `<sup class="ai-chat-footnote-ref">` +
    `<a href="#ai-chat-fn-${number}"${id} data-chat-footnote-ref>${number}</a>` +
    `</sup>`
  );
};

md.renderer.rules.chat_footnotes = (tokens, idx, _options, env) => {
  const chatEnv = env as ChatMarkdownEnv;
  const order = (tokens[idx].meta as { order: string[] }).order;
  const items = order
    .map((label, position) => {
      const number = position + 1;
      // A nested body renders without footnotes so it cannot append a second section.
      const body = md.render(chatEnv.footnotes?.definitions.get(label) ?? '', {
        labels: chatEnv.labels,
      });
      return (
        `<li id="ai-chat-fn-${number}" class="ai-chat-footnote-item">${body}` +
        `<a href="#ai-chat-fnref-${number}" class="ai-chat-footnote-backref" data-chat-footnote-backref aria-label="Back to reference ${number}">↩</a>` +
        `</li>`
      );
    })
    .join('');
  return `<section class="ai-chat-footnotes" data-chat-footnotes><ol>${items}</ol></section>`;
};

md.renderer.rules.table_open = () =>
  '<div class="ai-chat-table" data-chat-table><div class="ai-chat-table-scroll"><table>';

md.renderer.rules.table_close = (_tokens, _idx, _options, env) => {
  const labels = (env as { labels?: ChatMarkdownLabels }).labels;
  const label = labels?.copyTable ?? 'Copy table';
  return (
    '</table></div>' +
    `<div class="ai-chat-table-actions">${actionButton('data-chat-copy-table', label, COPY_ICON)}</div>` +
    '</div>'
  );
};

md.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx];
  const srcValue = token.attrGet('src');
  const src = typeof srcValue === 'string' ? srcValue : '';
  if (!isAllowedChatHref(src)) return '';
  const alt = token.content ?? '';
  const titleValue = token.attrGet('title');
  const title = typeof titleValue === 'string' ? titleValue : '';
  return (
    `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"` +
    `${title ? ` title="${escapeHtml(title)}"` : ''}` +
    ' class="ai-chat-image" data-chat-image loading="lazy" decoding="async">'
  );
};

const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token: Token = tokens[idx];
  const hrefValue = token.attrGet('href');
  const href = typeof hrefValue === 'string' ? hrefValue : '';
  if (!isAllowedChatHref(href)) {
    token.attrSet('href', '#');
    token.attrJoin('class', 'unsafe-link');
  } else if (isExternalHttpHref(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
    token.attrJoin('class', 'ai-chat-external-link');
    const host = externalFaviconHost(href);
    if (host) {
      return `${defaultLinkOpen(tokens, idx, options, env, self)}${linkFaviconMarkup(host)}`;
    }
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

/** Render assistant Markdown to sanitized HTML with chat-only primitives. */
export function renderChatMarkdown(source: string, labels: ChatMarkdownLabels): string {
  if (!source) return '';
  try {
    return md.render(source, { labels } satisfies ChatMarkdownEnv);
  } catch {
    return `<p>${escapeHtml(source)}</p>`;
  }
}
