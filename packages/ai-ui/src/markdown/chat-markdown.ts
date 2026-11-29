/**
 * Chat-only Markdown renderer.
 *
 * Isolated from the Vault note renderer by design: notes share a host-injected
 * parser, chat needs its own primitives (code block actions, details, Mermaid,
 * image gallery, table copy). Both stay behind the same safety rules — raw HTML
 * is disabled and every generated attribute is escaped.
 */

import MarkdownIt, { type StateBlock, type Token } from 'markdown-it';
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
import { escapeHtml } from '@memoflow/utils/shared';

export interface ChatMarkdownLabels {
  copyCode: string;
  copyTable: string;
  copied: string;
  details: string;
  showCode: string;
  showDiagram: string;
  mermaidError: string;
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

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: true,
});

md.validateLink = isAllowedChatHref;

md.block.ruler.before('paragraph', 'chat-details', detailsRule);

md.renderer.rules.fence = (tokens, idx, _options, env) => {
  const token = tokens[idx];
  const labels = (env as { labels?: ChatMarkdownLabels }).labels;
  if (!labels) return `<pre><code>${escapeHtml(token.content)}</code></pre>`;
  const { language, title } = parseFenceInfo(token.info);
  if (language === 'mermaid') return renderMermaidBlock(token.content, labels);
  return renderCodeBlock(token.content, language, title, labels);
};

md.renderer.rules.chat_details = (tokens, idx, _options, env) => {
  const labels = (env as { labels?: ChatMarkdownLabels }).labels;
  const meta = tokens[idx].meta as { open: boolean; summary: string; body: string };
  const summary = meta.summary
    ? md.renderInline(meta.summary, env)
    : escapeHtml(labels?.details ?? 'Details');
  return (
    `<details class="ai-chat-details" data-chat-details${meta.open ? ' open' : ''}>` +
    `<summary class="ai-chat-details-summary">${summary}</summary>` +
    `<div class="ai-chat-details-body">${md.render(meta.body, env)}</div>` +
    `</details>`
  );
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
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

/** Render assistant Markdown to sanitized HTML with chat-only primitives. */
export function renderChatMarkdown(source: string, labels: ChatMarkdownLabels): string {
  if (!source) return '';
  try {
    return md.render(source, { labels });
  } catch {
    return `<p>${escapeHtml(source)}</p>`;
  }
}
