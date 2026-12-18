/**
 * AI Module Exports
 * AI模块 - 统一导出
 */

// ============ Aggregates ============
export * from './aggregates';

// ============ Entities ============
export * from './entities';

// ============ Value Objects ============
export * from './value-objects';

// ============ Domain Events ============
export * from './domain/events';

// ============ Protocol ============
export * from './protocol';

// ============ Configs ============
export * from './configs';

// ============ API ============
export * from './api';
export * from './handoff-budget';

// ============ DTOs ============
export * from './dtos';

// ============ Invocation Context ============
export * from './context';

// ============ T3 Code Provider Contracts (baseline 41f850f) ============
export * from './base-schemas';
export * from './provider-instance';
export * from './model';
export * from './model-selection';
export * from './provider-policy';
export * from './provider-runtime';
export * from './provider-setup';
export * from './provider-usage-limits';
export * from './acp-registry';
export * from './agent-sessions';
export * from './settings';
export * from './provider';

// ============ Owner-driven Data Portability V3 ============
export * from './portable-v3';
export * from './portable-v3-messages';
// The archive canonicalizer is served from
// `@memoflow/ai-contracts/portable-messages-archive` (node:crypto), not this barrel.

export type {
  AiConversationId,
  AiProviderConfigId,
  AiProviderConnectionId,
  AIProviderCredentialRef,
} from './ids';
