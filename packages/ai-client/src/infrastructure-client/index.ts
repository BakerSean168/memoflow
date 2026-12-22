/** Product-only AI infrastructure clients after the BYOA runtime cutover. */

export type {
  IResultHttpClient,
  IResultIpcClient,
  IAICapabilitiesApiClient,
  AIEvaluationReportApiClient,
  AIAnalyticsQueryApiClient,
  IAIConversationApiClient,
  IAIProviderConfigApiClient,
} from './adapters/types';

export {
  AICapabilitiesHttpAdapter,
  AIAnalyticsQueryHttpAdapter,
  AIConversationHttpAdapter,
  AIEvaluationReportHttpAdapter,
  AIProviderConfigHttpAdapter,
  createAIHttpAdapters,
  AIAnalyticsQueryIpcAdapter,
  AIEvaluationReportIpcAdapter,
  createAIIpcAdapters,
} from './adapters';

export * from './prompts';
