<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { routerKey } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { KnowledgeDocumentIdSchema } from '@memoflow/repository-contracts';
import {
  renderChatMarkdown,
  CHAT_MARKDOWN_ICONS,
  type ChatMarkdownLabels,
} from '../markdown/chat-markdown';
import { splitChatMarkdownBlocks } from '../markdown/chat-markdown-blocks';
import { copyTextToClipboard, serializeTableToMarkdown } from '../markdown/chat-markdown-clipboard';
import { renderChatMermaid } from '../markdown/chat-mermaid';
import ChatImageGallery from './ChatImageGallery.vue';

const props = withDefaults(
  defineProps<{
    content: string;
    generating?: boolean;
    muted?: boolean;
  }>(),
  { generating: false, muted: false },
);

const STREAM_MARKDOWN_RENDER_MS = 120;
const COPIED_FEEDBACK_MS = 1200;
const MAX_CACHED_BLOCKS = 120;

const { t, locale } = useI18n();
const router = inject(routerKey, undefined);
const contentElement = ref<HTMLElement | null>(null);
const renderedBlocks = ref<string[]>([]);
const gallery = ref<{ images: Array<{ src: string; alt: string }>; index: number } | null>(null);

const labels = computed<ChatMarkdownLabels>(() => ({
  copyCode: t('aiAssistant.chatPage.message.codeCopy'),
  copyTable: t('aiAssistant.chatPage.message.tableCopy'),
  copied: t('aiAssistant.chatPage.message.copied'),
  details: t('aiAssistant.chatPage.message.details'),
  showCode: t('aiAssistant.chatPage.message.showCode'),
  showDiagram: t('aiAssistant.chatPage.message.showDiagram'),
  mermaidError: t('aiAssistant.chatPage.message.mermaidError'),
}));

let segmentTexts: string[] = [];
let segmentHtmls: string[] = [];
const blockCache = new Map<string, string>();

function renderBlock(text: string, cache: boolean): string {
  const key = `${locale.value}\u0000${text}`;
  const cached = blockCache.get(key);
  if (cached !== undefined) return cached;
  const html = renderChatMarkdown(text, labels.value);
  // The last block still grows while streaming; caching each prefix would only fill the cache.
  if (cache) {
    if (blockCache.size >= MAX_CACHED_BLOCKS) blockCache.clear();
    blockCache.set(key, html);
  }
  return html;
}

function renderInto(content: string, generating: boolean) {
  const blocks = generating ? (splitChatMarkdownBlocks(content) ?? [content]) : [content];
  const nextHtmls: string[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    if (segmentTexts[index] === blocks[index] && segmentHtmls[index] !== undefined) {
      nextHtmls.push(segmentHtmls[index]);
      continue;
    }
    // Every block before the last is finished, so its parse can be reused.
    nextHtmls.push(renderBlock(blocks[index], !generating || index < blocks.length - 1));
  }
  segmentTexts = blocks;
  segmentHtmls = nextHtmls;
  renderedBlocks.value = nextHtmls;
}

function openReference(event: MouseEvent): boolean {
  if (
    !router ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return false;
  const target = event.target instanceof Element ? event.target.closest('a') : null;
  const href = target?.getAttribute('href');
  if (!href) return false;
  const noteId = /^\/repository\?note=([A-Za-z0-9_-]+)$/.exec(href)?.[1];
  if (
    !/^\/(goals|tasks)\/[A-Za-z0-9_-]+$/.test(href) &&
    !KnowledgeDocumentIdSchema.safeParse(noteId).success
  )
    return false;
  event.preventDefault();
  void router.push(href);
  return true;
}

function flashCopied(button: HTMLElement) {
  const previousLabel = button.getAttribute('aria-label') ?? '';
  button.innerHTML = CHAT_MARKDOWN_ICONS.check;
  button.classList.add('is-copied');
  button.setAttribute('aria-label', labels.value.copied);
  button.setAttribute('title', labels.value.copied);
  window.setTimeout(() => {
    if (!button.isConnected) return;
    button.innerHTML = CHAT_MARKDOWN_ICONS.copy;
    button.classList.remove('is-copied');
    button.setAttribute('aria-label', previousLabel);
    button.setAttribute('title', previousLabel);
  }, COPIED_FEEDBACK_MS);
}

async function copyCodeBlock(button: HTMLElement) {
  const figure = button.closest('[data-chat-code], [data-chat-mermaid]');
  const code = figure?.querySelector('code')?.textContent ?? '';
  if (!code) return;
  const copied = await copyTextToClipboard(code.replace(/\n$/, ''));
  if (copied) flashCopied(button);
}

async function copyTable(button: HTMLElement) {
  const table = button.closest('[data-chat-table]')?.querySelector('table');
  if (!(table instanceof HTMLTableElement)) return;
  const copied = await copyTextToClipboard(serializeTableToMarkdown(table));
  if (copied) flashCopied(button);
}

function toggleMermaidView(button: HTMLElement) {
  const figure = button.closest<HTMLElement>('[data-chat-mermaid]');
  if (!figure) return;
  const showDiagram = figure.dataset.mermaidView === 'source';
  figure.dataset.mermaidView = showDiagram ? 'diagram' : 'source';
  const label = showDiagram ? labels.value.showCode : labels.value.showDiagram;
  button.innerHTML = showDiagram ? CHAT_MARKDOWN_ICONS.code : CHAT_MARKDOWN_ICONS.diagram;
  button.setAttribute('aria-label', label);
  button.setAttribute('title', label);
}

function openImageGallery(image: HTMLImageElement) {
  const root = contentElement.value;
  if (!root) return;
  const sources = [...root.querySelectorAll<HTMLImageElement>('img[data-chat-image]')].filter(
    (candidate) => !candidate.closest('a'),
  );
  const images = sources.map((candidate) => ({
    src: candidate.getAttribute('src') ?? candidate.src,
    alt: candidate.alt,
  }));
  const selected = candidateSource(image);
  const index = sources.findIndex((candidate) => candidateSource(candidate) === selected);
  if (index < 0) return;
  gallery.value = { images, index };
}

function candidateSource(image: HTMLImageElement): string {
  return image.getAttribute('src') ?? image.src;
}

function handleClick(event: MouseEvent) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const copyCode = target.closest<HTMLElement>('[data-chat-copy-code]');
  if (copyCode) {
    event.preventDefault();
    void copyCodeBlock(copyCode);
    return;
  }
  const copyTableButton = target.closest<HTMLElement>('[data-chat-copy-table]');
  if (copyTableButton) {
    event.preventDefault();
    void copyTable(copyTableButton);
    return;
  }
  const toggle = target.closest<HTMLElement>('[data-chat-mermaid-toggle]');
  if (toggle) {
    event.preventDefault();
    toggleMermaidView(toggle);
    return;
  }
  const image = target.closest<HTMLImageElement>('img[data-chat-image]');
  if (image && !image.closest('a')) {
    event.preventDefault();
    openImageGallery(image);
    return;
  }
  openReference(event);
}

async function hydrateMermaidBlocks() {
  const root = contentElement.value;
  if (!root) return;
  const figures = [...root.querySelectorAll<HTMLElement>('[data-chat-mermaid]')];
  const lastIndex = renderedBlocks.value.length - 1;
  for (const figure of figures) {
    if (figure.dataset.mermaidState) continue;
    const blockIndex = Number(
      figure.closest('[data-chat-block]')?.getAttribute('data-chat-block') ?? '-1',
    );
    // The block that is still streaming may hold an unfinished fence.
    if (props.generating && blockIndex === lastIndex) continue;
    figure.dataset.mermaidState = 'pending';
    try {
      const svg = await renderChatMermaid(decodeURIComponent(figure.dataset.mermaidSource ?? ''));
      const body = figure.querySelector('[data-mermaid-target]');
      if (!body) continue;
      const diagram = document.createElement('div');
      diagram.className = 'ai-chat-mermaid-diagram';
      diagram.dataset.mermaidDiagram = '';
      diagram.innerHTML = svg;
      body.prepend(diagram);
      figure.dataset.mermaidState = 'ready';
    } catch {
      figure.dataset.mermaidState = 'error';
      const message = document.createElement('p');
      message.className = 'ai-chat-mermaid-error';
      message.setAttribute('role', 'note');
      message.textContent = labels.value.mermaidError;
      figure.querySelector('[data-mermaid-target]')?.prepend(message);
    }
  }
}

function hydrateLinkFavicons() {
  const root = contentElement.value;
  if (!root) return;
  for (const image of root.querySelectorAll<HTMLImageElement>(
    'img[data-chat-link-favicon-image]',
  )) {
    if (image.dataset.faviconBound) continue;
    image.dataset.faviconBound = 'true';
    const fallBack = () =>
      image
        .closest<HTMLElement>('[data-chat-link-favicon]')
        ?.setAttribute('data-favicon-state', 'failed');
    image.addEventListener('error', fallBack, { once: true });
    // The error may have fired before hydration attached the listener.
    if (image.complete && image.naturalWidth === 0) fallBack();
  }
}

let pendingContent = props.content;
let renderTimer: ReturnType<typeof setTimeout> | null = null;

function cancelRenderTimer() {
  if (renderTimer === null) return;
  clearTimeout(renderTimer);
  renderTimer = null;
}

watch(
  () => [props.content, props.generating] as const,
  ([content, generating]) => {
    pendingContent = content;
    if (!generating) {
      renderInto(content, false);
      return;
    }
    if (renderTimer !== null) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderInto(pendingContent, true);
    }, STREAM_MARKDOWN_RENDER_MS);
  },
);

watch(locale, () => renderInto(pendingContent, props.generating));

watch(
  renderedBlocks,
  () => {
    void nextTick(() => {
      void hydrateMermaidBlocks();
      hydrateLinkFavicons();
    });
  },
  { flush: 'post' },
);

onMounted(() => {
  void hydrateMermaidBlocks();
  hydrateLinkFavicons();
});

onBeforeUnmount(cancelRenderTimer);

renderInto(props.content, props.generating);
</script>

<template>
  <div
    ref="contentElement"
    class="ai-message-content min-w-0 text-sm leading-7"
    :class="muted ? 'text-muted-foreground' : 'text-foreground'"
    data-testid="ai-message-markdown"
    @click="handleClick"
  >
    <div
      v-for="(html, index) in renderedBlocks"
      :key="index"
      class="ai-chat-markdown-block"
      :data-chat-block="index"
      v-html="html"
    />
    <ChatImageGallery
      v-if="gallery"
      :images="gallery.images"
      :start-index="gallery.index"
      @close="gallery = null"
    />
  </div>
</template>

<style scoped>
.ai-message-content :deep(p) {
  margin: 0 0 0.8rem;
}

.ai-message-content > :deep(.ai-chat-markdown-block:last-child > :last-child) {
  margin-bottom: 0;
}

.ai-message-content :deep(h1),
.ai-message-content :deep(h2),
.ai-message-content :deep(h3),
.ai-message-content :deep(h4) {
  margin: 1.35rem 0 0.55rem;
  font-weight: 650;
  line-height: 1.35;
  letter-spacing: -0.015em;
}

.ai-message-content :deep(h1) {
  font-size: 1.2rem;
}

.ai-message-content :deep(h2) {
  font-size: 1.08rem;
}

.ai-message-content :deep(h3),
.ai-message-content :deep(h4) {
  font-size: 0.95rem;
}

.ai-message-content :deep(ul),
.ai-message-content :deep(ol) {
  margin: 0.65rem 0 0.9rem;
  padding-left: 1.35rem;
}

/* Tailwind preflight removes list markers; restore them for assistant replies. */
.ai-message-content :deep(ul) {
  list-style: disc outside;
}

.ai-message-content :deep(ol) {
  list-style: decimal outside;
}

.ai-message-content :deep(ul ul) {
  list-style-type: circle;
}

.ai-message-content :deep(ul ul ul) {
  list-style-type: square;
}

.ai-message-content :deep(ol ol) {
  list-style-type: lower-alpha;
}

.ai-message-content :deep(ol ol ol) {
  list-style-type: lower-roman;
}

.ai-message-content :deep(li) {
  margin: 0.18rem 0;
}

.ai-message-content :deep(blockquote) {
  margin: 0.9rem 0;
  border-left: 2px solid hsl(var(--border));
  padding-left: 0.85rem;
  color: hsl(var(--muted-foreground));
}

.ai-message-content :deep(a) {
  color: hsl(var(--link));
  text-decoration: underline;
  text-decoration-color: hsl(var(--link) / 0.4);
  text-underline-offset: 0.18em;
}

.ai-message-content :deep(a:hover),
.ai-message-content :deep(a:focus-visible) {
  color: hsl(var(--link-hover));
  text-decoration-color: hsl(var(--link-hover) / 0.65);
}

/* External links: inline, selectable, and breakable in narrow columns. */
.ai-message-content :deep(.ai-chat-external-link) {
  overflow-wrap: anywhere;
  word-break: break-word;
}

.ai-message-content :deep(.ai-chat-link-favicon) {
  display: inline-block;
  width: 0.875em;
  height: 0.875em;
  margin-inline: 0.15em 0.2em;
  vertical-align: -0.125em;
}

.ai-message-content :deep(.ai-chat-link-favicon-image),
.ai-message-content :deep(.ai-chat-link-favicon-fallback) {
  display: inline-block;
  width: 100%;
  height: 100%;
  border-radius: 0.125rem;
}

.ai-message-content :deep(.ai-chat-link-favicon-fallback) {
  display: none;
}

.ai-message-content
  :deep(.ai-chat-link-favicon[data-favicon-state='failed'] .ai-chat-link-favicon-image) {
  display: none;
}

.ai-message-content
  :deep(.ai-chat-link-favicon[data-favicon-state='failed'] .ai-chat-link-favicon-fallback) {
  display: inline-block;
}

.ai-message-content :deep(code) {
  border-radius: 0.3rem;
  background: hsl(var(--muted) / 0.7);
  padding: 0.12rem 0.3rem;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.84em;
}

.ai-message-content :deep(pre) {
  margin: 0.9rem 0;
  overflow-x: auto;
  border: 1px solid hsl(var(--border) / 0.65);
  border-radius: 0.65rem;
  background: hsl(var(--muted) / 0.35);
  padding: 0.85rem 0.95rem;
}

.ai-message-content :deep(pre code) {
  background: transparent;
  padding: 0;
  font-size: 0.78rem;
  line-height: 1.65;
}

.ai-message-content :deep(table) {
  margin: 0;
  width: 100%;
  border-collapse: collapse;
  font-size: 0.82rem;
}

.ai-message-content :deep(th),
.ai-message-content :deep(td) {
  border-bottom: 1px solid hsl(var(--border) / 0.65);
  padding: 0.45rem 0.55rem;
  text-align: left;
  vertical-align: top;
}

.ai-message-content :deep(th) {
  color: hsl(var(--muted-foreground));
  font-weight: 600;
}

.ai-message-content :deep(hr) {
  margin: 1.2rem 0;
  border: 0;
  border-top: 1px solid hsl(var(--border) / 0.65);
}

/* Code blocks */
.ai-message-content :deep(.ai-chat-code) {
  margin: 0.9rem 0;
  overflow: hidden;
  border: 1px solid hsl(var(--border) / 0.65);
  border-radius: 0.65rem;
  background: hsl(var(--muted) / 0.35);
}

.ai-message-content :deep(.ai-chat-code-header) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.25rem 0.4rem 0.25rem 0.75rem;
  border-bottom: 1px solid hsl(var(--border) / 0.5);
  user-select: none;
}

.ai-message-content :deep(.ai-chat-code-label) {
  overflow: hidden;
  color: hsl(var(--muted-foreground));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ai-message-content :deep(.ai-chat-code-actions),
.ai-message-content :deep(.ai-chat-mermaid-actions),
.ai-message-content :deep(.ai-chat-table-actions) {
  display: flex;
  flex: none;
  align-items: center;
  gap: 0.125rem;
}

.ai-message-content :deep(.ai-chat-markdown-action) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 0.35rem;
  color: hsl(var(--muted-foreground));
  transition:
    background-color 120ms ease,
    color 120ms ease;
}

.ai-message-content :deep(.ai-chat-markdown-action:hover) {
  background: hsl(var(--accent));
  color: hsl(var(--accent-foreground));
}

.ai-message-content :deep(.ai-chat-markdown-action.is-copied) {
  color: hsl(var(--primary));
}

.ai-message-content :deep(.ai-chat-markdown-action svg) {
  width: 0.85rem;
  height: 0.85rem;
}

.ai-message-content :deep(.ai-chat-code-pre) {
  margin: 0;
  max-height: 32rem;
  overflow: auto;
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 0.75rem 0.95rem;
}

/* Highlighted tokens follow the app's semantic palette. */
.ai-message-content :deep(.hljs-comment),
.ai-message-content :deep(.hljs-quote) {
  color: hsl(var(--muted-foreground));
  font-style: italic;
}

.ai-message-content :deep(.hljs-keyword),
.ai-message-content :deep(.hljs-selector-tag),
.ai-message-content :deep(.hljs-literal),
.ai-message-content :deep(.hljs-doctag),
.ai-message-content :deep(.hljs-name) {
  color: hsl(var(--primary));
}

.ai-message-content :deep(.hljs-string),
.ai-message-content :deep(.hljs-regexp),
.ai-message-content :deep(.hljs-addition),
.ai-message-content :deep(.hljs-attribute) {
  color: hsl(var(--success));
}

.ai-message-content :deep(.hljs-number),
.ai-message-content :deep(.hljs-symbol),
.ai-message-content :deep(.hljs-bullet),
.ai-message-content :deep(.hljs-variable),
.ai-message-content :deep(.hljs-template-variable) {
  color: hsl(var(--warning));
}

.ai-message-content :deep(.hljs-title),
.ai-message-content :deep(.hljs-section),
.ai-message-content :deep(.hljs-function .hljs-title),
.ai-message-content :deep(.hljs-type) {
  color: hsl(var(--info));
}

.ai-message-content :deep(.hljs-attr),
.ai-message-content :deep(.hljs-property),
.ai-message-content :deep(.hljs-params) {
  color: hsl(var(--foreground));
}

.ai-message-content :deep(.hljs-deletion) {
  color: hsl(var(--destructive));
}

/* Tables */
.ai-message-content :deep(.ai-chat-table) {
  margin: 0.9rem 0;
}

.ai-message-content :deep(.ai-chat-table-scroll) {
  overflow-x: auto;
  border-radius: 0.5rem;
}

.ai-message-content :deep(.ai-chat-table-actions) {
  justify-content: flex-end;
  margin-top: 0.125rem;
}

/* GFM task lists: the checkbox replaces the list marker. */
.ai-message-content :deep(.ai-chat-task-item) {
  list-style: none;
}

.ai-message-content :deep(.ai-chat-task-checkbox) {
  margin-inline-end: 0.45em;
  vertical-align: middle;
}

/* Footnotes */
.ai-message-content :deep(.ai-chat-footnotes) {
  margin-top: 1.1rem;
  border-top: 1px solid hsl(var(--border) / 0.65);
  padding-top: 0.6rem;
  color: hsl(var(--muted-foreground));
  font-size: 0.82rem;
}

.ai-message-content :deep(.ai-chat-footnotes ol) {
  margin: 0;
  padding-left: 1.2rem;
}

.ai-message-content :deep(.ai-chat-footnote-item) {
  margin: 0.25rem 0;
}

.ai-message-content :deep(.ai-chat-footnote-ref a),
.ai-message-content :deep(.ai-chat-footnote-backref) {
  text-decoration: none;
}

/* Details */
.ai-message-content :deep(.ai-chat-details) {
  margin: 0.9rem 0;
  border-top: 1px solid hsl(var(--border) / 0.6);
  border-bottom: 1px solid hsl(var(--border) / 0.6);
}

.ai-message-content :deep(.ai-chat-details-summary) {
  display: flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.5rem 0;
  color: hsl(var(--foreground));
  cursor: pointer;
  font-size: 0.875rem;
  font-weight: 600;
  list-style: none;
}

.ai-message-content :deep(.ai-chat-details-summary::-webkit-details-marker) {
  display: none;
}

.ai-message-content :deep(.ai-chat-details-summary::before) {
  content: '';
  width: 0.4rem;
  height: 0.4rem;
  border-right: 1.5px solid hsl(var(--muted-foreground));
  border-bottom: 1.5px solid hsl(var(--muted-foreground));
  transform: rotate(-45deg);
  transition: transform 120ms ease;
}

.ai-message-content :deep(.ai-chat-details[open] > .ai-chat-details-summary::before) {
  transform: rotate(45deg);
}

.ai-message-content :deep(.ai-chat-details-body) {
  padding: 0 0 0.75rem 0.85rem;
}

/* Images */
.ai-message-content :deep(.ai-chat-image) {
  max-width: 100%;
  height: auto;
  border: 1px solid hsl(var(--border) / 0.6);
  border-radius: 0.5rem;
  cursor: zoom-in;
}

/* Mermaid */
.ai-message-content :deep(.ai-chat-mermaid) {
  position: relative;
  margin: 0.9rem 0;
  border: 1px solid hsl(var(--border) / 0.6);
  border-radius: 0.65rem;
  background: hsl(var(--card));
}

.ai-message-content :deep(.ai-chat-mermaid-actions) {
  position: absolute;
  top: 0.3rem;
  right: 0.3rem;
  z-index: 1;
}

.ai-message-content :deep(.ai-chat-mermaid-body) {
  display: flex;
  justify-content: center;
  overflow-x: auto;
  padding: 0.95rem;
}

.ai-message-content :deep(.ai-chat-mermaid-source) {
  width: 100%;
  margin: 0;
  border: 0;
  background: transparent;
  padding: 0;
}

.ai-message-content :deep(.ai-chat-mermaid-diagram svg) {
  max-width: 100%;
  height: auto;
}

.ai-message-content
  :deep(
    .ai-chat-mermaid[data-mermaid-state='ready'][data-mermaid-view='diagram']
      .ai-chat-mermaid-source
  ) {
  display: none;
}

.ai-message-content :deep(.ai-chat-mermaid[data-mermaid-view='source'] .ai-chat-mermaid-diagram) {
  display: none;
}

.ai-message-content :deep(.ai-chat-mermaid-error) {
  margin: 0 0 0.5rem;
  color: hsl(var(--destructive));
  font-size: 0.78rem;
}
</style>
