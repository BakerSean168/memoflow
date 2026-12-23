/**
 * 手机知识库搜索/阅读的纯逻辑（#1690 E1-b）。
 *
 * 只放可单测的映射与安全 Markdown 渲染，不碰 Vue 运行时：
 * - 页面/阅读状态与文案键映射；
 * - 搜索防抖常量、查询规范化与更新时间格式；
 * - 只读 Markdown 渲染：禁用原始 HTML/脚本、任意本地路径与自动加载远程资源。
 */
import MarkdownIt from 'markdown-it';

/** 搜索输入防抖：300ms。 */
export const MOBILE_KNOWLEDGE_SEARCH_DEBOUNCE_MS = 300;

/** 搜索页主状态。 */
export type MobileKnowledgePageState =
  | 'initial'
  | 'searching'
  | 'results'
  | 'empty'
  | 'unpaired'
  | 'desktop-offline'
  | 'no-vault'
  | 'no-permission';

/** 全屏阅读状态。 */
export type MobileKnowledgeReaderState = 'loading' | 'ready' | 'document-invalid' | 'read-failed';

/** 阻塞业务搜索的可用性状态。 */
export type MobileKnowledgeBlockingState =
  | 'unpaired'
  | 'desktop-offline'
  | 'no-vault'
  | 'no-permission';

export type MobileKnowledgeAction = 'connect' | 'retry';

const AVAILABILITY_STATE: Record<MobileKnowledgeBlockingState, MobileKnowledgeBlockingState> = {
  unpaired: 'unpaired',
  'desktop-offline': 'desktop-offline',
  'no-vault': 'no-vault',
  'no-permission': 'no-permission',
};

/** 可用性 → 阻塞态；ready 返回 null 表示可进入搜索。 */
export function resolveMobileKnowledgeBlockingState(
  availability: string,
): MobileKnowledgeBlockingState | null {
  if (availability === 'ready') return null;
  return AVAILABILITY_STATE[availability as MobileKnowledgeBlockingState] ?? 'desktop-offline';
}

/** 状态 → 文案键（含初始、空结果、文档失效、读取失败）。 */
export const MOBILE_KNOWLEDGE_MESSAGE_KEYS: Record<
  Exclude<MobileKnowledgePageState, 'searching' | 'results'> | 'document-invalid' | 'read-failed',
  string
> = {
  initial: 'shell.mobile.knowledge.initial',
  empty: 'shell.mobile.knowledge.empty',
  unpaired: 'shell.mobile.knowledge.unpaired',
  'desktop-offline': 'shell.mobile.knowledge.desktopOffline',
  'no-vault': 'shell.mobile.knowledge.noVault',
  'no-permission': 'shell.mobile.knowledge.noPermission',
  'document-invalid': 'shell.mobile.knowledge.documentInvalid',
  'read-failed': 'shell.mobile.knowledge.readFailed',
};

export function resolveMobileKnowledgeMessageKey(
  state:
    | Exclude<MobileKnowledgePageState, 'searching' | 'results'>
    | 'document-invalid'
    | 'read-failed',
): string {
  return MOBILE_KNOWLEDGE_MESSAGE_KEYS[state];
}

/** 状态 → 动作：未配对/无权限去连接，离线重试，其余无动作。 */
export function resolveMobileKnowledgeAction(
  state: MobileKnowledgePageState,
): MobileKnowledgeAction | null {
  if (state === 'unpaired' || state === 'no-permission') return 'connect';
  if (state === 'desktop-offline') return 'retry';
  return null;
}

export function resolveMobileKnowledgeActionLabelKey(action: MobileKnowledgeAction): string {
  return action === 'connect'
    ? 'shell.mobile.knowledge.connectAction'
    : 'shell.mobile.knowledge.retryAction';
}

/** 阅读失败原因 → 阅读状态；只有明确失效才提示已移动或更新。 */
export function resolveMobileKnowledgeReaderErrorState(
  reason: string,
): 'document-invalid' | 'read-failed' {
  return reason === 'document-invalid' ? 'document-invalid' : 'read-failed';
}

/** 查询规范化：去掉首尾空白；空串视为未搜索。 */
export function normalizeMobileKnowledgeQuery(value: string): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 是否有可执行的搜索关键词。 */
export function hasMobileKnowledgeQuery(value: string): boolean {
  return normalizeMobileKnowledgeQuery(value).length > 0;
}

/** 更新时间：ISO → `YYYY-MM-DD HH:mm`（UTC，确定性）；无效值返回空串。 */
export function formatMobileKnowledgeUpdatedAt(value: string | null | undefined): string {
  if (!value) return '';
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return '';
  const date = new Date(millis);
  const pad = (input: number): string => String(input).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}`;
}

const FRONTMATTER_PATTERN = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const mobileMd = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
  breaks: true,
});

// 只允许外部 https/http 与 mailto 链接；本地路径、file:、data:、javascript: 全部拒绝。
mobileMd.validateLink = (url) => /^(?:https?:\/\/|mailto:)/i.test(url.trim());

const defaultLinkOpen =
  mobileMd.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

mobileMd.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href');
  if (typeof href !== 'string' || !mobileMd.validateLink(href)) {
    token.attrSet('href', '#');
    token.attrJoin('class', 'unsafe-link');
  } else if (/^https?:\/\//i.test(href)) {
    token.attrSet('target', '_blank');
    token.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

// 图片不渲染 <img>：避免自动加载远程资源，也避免泄露任意本地路径。
mobileMd.renderer.rules.image = (tokens, idx) => {
  const alt = tokens[idx]?.content?.trim() ?? '';
  return alt ? `<span class="mobile-knowledge-image-alt">[${escapeHtml(alt)}]</span>` : '';
};

/** 手机知识库只读 Markdown 渲染：禁用原始 HTML、脚本、本地路径与远程资源自动加载。 */
export function renderMobileKnowledgeMarkdown(source: string): string {
  if (!source) return '';
  try {
    const body = source.replace(FRONTMATTER_PATTERN, '').replace(/^\s*\r?\n/, '');
    return mobileMd.render(body);
  } catch {
    return escapeHtml(source);
  }
}
