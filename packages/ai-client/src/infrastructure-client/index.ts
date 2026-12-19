/** Product-only AI infrastructure clients after the BYOA runtime cutover. */

export type {
  IResultHttpClient,
  IResultIpcClient,
  IAICapabilitiesApiClient,
  AIEvaluationReportApiClient,
  AIAnalyticsQueryApiClient,
  IAIConversationApiClient,
  AIKnowledgeQueryApiClient,
  IAIProviderConfigApiClient,
} from './adapters/types';

export {
  AICapabilitiesHttpAdapter,
  AIAnalyticsQueryHttpAdapter,
  AIConversationHttpAdapter,
  AIEvaluationReportHttpAdapter,
  AIKnowledgeQueryHttpAdapter,
  AIProviderConfigHttpAdapter,
  createAIHttpAdapters,
  AIAnalyticsQueryIpcAdapter,
  AIEvaluationReportIpcAdapter,
  AIKnowledgeQueryIpcAdapter,
  createAIIpcAdapters,
} from './adapters';

export * from './prompts';
