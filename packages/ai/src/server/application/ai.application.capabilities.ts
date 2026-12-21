import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  AICapabilities,
  UpdateAIProviderConfigReq,
  UpdateAIProviderConfigRes,
  TestAIProviderReq,
  TestAIProviderRes,
  AIProviderConfigClientDTO,
  QueryAnalyticsReq,
  QueryAnalyticsRes,
  GetAIEvaluationOverviewReq,
  GetAIEvaluationOverviewRes,
  ListAIProviderCatalogRes,
  ProbeAIProviderConnectionReq,
  ProbeAIProviderConnectionRes,
  TestAIProviderOnboardingModelReq,
  TestAIProviderOnboardingModelRes,
  CommitAIProviderOnboardingReq,
  ProbeAIProviderReplacementReq,
  CommitAIProviderReplacementReq,
  AIProviderModelCatalogSnapshot,
} from '@memoflow/ai-contracts';

/**
 * Settings and provider onboarding/configuration capability.
 *
 * `getCapabilities` stays here because the current Settings/provider
 * consumer loads the public runtime capability summary alongside provider
 * catalog and configuration state.
 */
export interface AIProviderManagementPort {
  getCapabilities(): Promise<Result<AICapabilities>>;

  getProviderCatalog(): Promise<Result<ListAIProviderCatalogRes>>;
  probeProviderConnection(
    req: ProbeAIProviderConnectionReq,
    cx: ExecutionContext,
  ): Promise<Result<ProbeAIProviderConnectionRes>>;
  testProviderOnboardingModel(
    req: TestAIProviderOnboardingModelReq,
    cx: ExecutionContext,
  ): Promise<Result<TestAIProviderOnboardingModelRes>>;
  commitProviderOnboarding(
    req: CommitAIProviderOnboardingReq,
    cx: ExecutionContext,
  ): Promise<Result<AIProviderConfigClientDTO>>;
  probeProviderReplacement(
    providerId: string,
    req: ProbeAIProviderReplacementReq,
    cx: ExecutionContext,
  ): Promise<Result<ProbeAIProviderConnectionRes>>;
  commitProviderReplacement(
    providerId: string,
    req: CommitAIProviderReplacementReq,
    cx: ExecutionContext,
  ): Promise<Result<AIProviderConfigClientDTO>>;

  /** Secrets/endpoints are changed only through the provider onboarding flows. */
  updateProvider(
    id: string,
    req: UpdateAIProviderConfigReq,
    cx: ExecutionContext,
  ): Promise<Result<UpdateAIProviderConfigRes>>;
  deleteProvider(id: string, cx: ExecutionContext): Promise<Result<void>>;
  getProvider(id: string, cx: ExecutionContext): Promise<Result<AIProviderConfigClientDTO>>;
  listProviders(cx: ExecutionContext): Promise<Result<AIProviderConfigClientDTO[]>>;
  testConnection(req: TestAIProviderReq, cx: ExecutionContext): Promise<Result<TestAIProviderRes>>;
  setDefaultProvider(id: string, cx: ExecutionContext): Promise<Result<void>>;
  refreshProviderModels(
    providerId: string,
    cx: ExecutionContext,
    force?: boolean,
  ): Promise<Result<AIProviderModelCatalogSnapshot>>;
}

/** Evaluation and operational overview read capability. */
export interface AIEvaluationOperationsPort {
  queryAnalytics(req: QueryAnalyticsReq, cx: ExecutionContext): Promise<Result<QueryAnalyticsRes>>;
  getEvaluationOverview(
    req?: GetAIEvaluationOverviewReq,
  ): Promise<Result<GetAIEvaluationOverviewRes>>;
}
