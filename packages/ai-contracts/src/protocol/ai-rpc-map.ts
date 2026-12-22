import type { QueryAnalyticsReq, QueryAnalyticsRes } from '../api/ai-analytics-query.dto';
import type {
  GetAIEvaluationOverviewReq,
  GetAIEvaluationOverviewRes,
} from '../api/ai-evaluation-report.dto';

export type AIRpcMap = {
  'ai:evaluations:overview:get': [
    GetAIEvaluationOverviewReq | undefined,
    GetAIEvaluationOverviewRes,
  ];
  'ai:analytics:query': [QueryAnalyticsReq, QueryAnalyticsRes];
};
