import type { ExpandKnowledgeReq, ExpandKnowledgeRes } from '../api/ai-knowledge-expansion.dto';
import type { QueryAnalyticsReq, QueryAnalyticsRes } from '../api/ai-analytics-query.dto';
import type {
  QueryKnowledgeReq,
  QueryKnowledgeRes,
  ReindexKnowledgeReq,
  ReindexKnowledgeRes,
} from '../api/ai-knowledge-query.dto';
import type {
  GetAIEvaluationOverviewReq,
  GetAIEvaluationOverviewRes,
} from '../api/ai-evaluation-report.dto';

export type AIRpcMap = {
  'ai:knowledge:reindex': [ReindexKnowledgeReq, ReindexKnowledgeRes];
  'ai:evaluations:overview:get': [
    GetAIEvaluationOverviewReq | undefined,
    GetAIEvaluationOverviewRes,
  ];
  'ai:knowledge:expand': [ExpandKnowledgeReq, ExpandKnowledgeRes];
  'ai:knowledge:query': [QueryKnowledgeReq, QueryKnowledgeRes];
  'ai:analytics:query': [QueryAnalyticsReq, QueryAnalyticsRes];
};
