/**
 * Mobile knowledge search/read DI contract (#1690 E1-b).
 *
 * 手机知识库只读视图通过这个独立端口消费搜索与阅读契约；本片不接公共 DI，
 * 由后续集成片在 E1-a 桌面只读中继与 C-a-3c 就绪后提供实现。
 */
import type { InjectionKey } from 'vue';

/** 配对/桌面的可用性状态。 */
export type MobileKnowledgeAvailability =
  | 'ready'
  | 'unpaired'
  | 'desktop-offline'
  | 'no-vault'
  | 'no-permission';

/** 搜索与阅读可能返回的失败原因。 */
export type MobileKnowledgeFailureReason =
  | MobileKnowledgeAvailability
  | 'document-invalid'
  | 'read-failed';

/** 搜索结果条目（只读摘要，不含正文）。 */
export interface MobileKnowledgeSearchResult {
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly updatedAt: string | null;
}

/** 可阅读的 Markdown 文档。 */
export interface MobileKnowledgeDocument {
  readonly id: string;
  readonly title: string;
  readonly markdown: string;
  readonly updatedAt?: string | null;
}

export interface MobileKnowledgeSearchInput {
  readonly query: string;
  readonly signal?: AbortSignal;
}

export type MobileKnowledgeSearchOutcome =
  | { readonly status: 'ok'; readonly results: readonly MobileKnowledgeSearchResult[] }
  | { readonly status: 'error'; readonly reason: MobileKnowledgeFailureReason };

export interface MobileKnowledgeReadInput {
  readonly documentId: string;
  readonly signal?: AbortSignal;
}

export type MobileKnowledgeReadOutcome =
  | { readonly status: 'ok'; readonly document: MobileKnowledgeDocument }
  | { readonly status: 'error'; readonly reason: MobileKnowledgeFailureReason };

/** 手机知识库只读端口：只暴露可用性、搜索与按 id 阅读。 */
export interface MobileKnowledgePort {
  getAvailability(): Promise<MobileKnowledgeAvailability>;
  search(input: MobileKnowledgeSearchInput): Promise<MobileKnowledgeSearchOutcome>;
  read(input: MobileKnowledgeReadInput): Promise<MobileKnowledgeReadOutcome>;
}

/** 独立注入键（本片不在公共 DI 中 provide）。 */
export const MOBILE_KNOWLEDGE_PORT_KEY: InjectionKey<MobileKnowledgePort> =
  Symbol('MobileKnowledgePort');
