/** Product-only AI IPC adapters. Runtime execution uses dedicated BYOA clients. */

import type { IResultIpcClient } from '../types';
import { AIAnalyticsQueryIpcAdapter } from './ai-analytics-query-ipc.adapter';
import { AIEvaluationReportIpcAdapter } from './ai-evaluation-report-ipc.adapter';
import { AIKnowledgeQueryIpcAdapter } from './ai-knowledge-query-ipc.adapter';

export { AIAnalyticsQueryIpcAdapter } from './ai-analytics-query-ipc.adapter';
export { AIEvaluationReportIpcAdapter } from './ai-evaluation-report-ipc.adapter';
export { AIKnowledgeQueryIpcAdapter } from './ai-knowledge-query-ipc.adapter';

export interface AIIpcAdapters {
  analytics: AIAnalyticsQueryIpcAdapter;
  evaluationReport: AIEvaluationReportIpcAdapter;
  knowledge: AIKnowledgeQueryIpcAdapter;
}

export function createAIIpcAdapters(ipcClient: IResultIpcClient): AIIpcAdapters {
  return {
    analytics: new AIAnalyticsQueryIpcAdapter(ipcClient),
    evaluationReport: new AIEvaluationReportIpcAdapter(ipcClient),
    knowledge: new AIKnowledgeQueryIpcAdapter(ipcClient),
  };
}
