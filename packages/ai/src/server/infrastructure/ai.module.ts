/**
 * createAIModule — explicit composition root for the AI server runtime.
 * createAIModule —— AI 模块服务端运行时的显式组合根。
 *
 * The outer app selects concrete adapters and passes them in here.
 * This module then assembles the application layer exactly once and exposes a
 * stable facade to HTTP / IPC transports.
 *
 * 外层应用负责选择具体适配器并传入这里。
 * 组合根只做一次组装，然后向 HTTP / IPC 等传输层暴露稳定门面。
 *
 * AI follows the real-owner composition pattern: one composition root
 * per module, constructor injection only, no hidden service locator.
 * AI 模块遵循真实业务 owner 组合模式：每个模块一个组合根，
 * 仅使用构造器注入，不使用隐藏的服务定位器。
 *
 * AI-VNEXT-07: BYOA is the ONLY runtime. The legacy Python AIService,
 * DirectTurn, LangGraph bridge and AgentHost runtime selection are removed.
 * The module assembles provider/conversation/knowledge services directly from
 * canonical use cases and owns the BYOA runtime lifecycle. Legacy AgentRun /
 * AssistantFacade / checkpoint application methods fail closed with
 * SERVICE_UNAVAILABLE — they are never backed by a second runtime.
 *
 * AI-VNEXT-07：BYOA 是唯一 runtime。旧 Python AIService / DirectTurn /
 * LangGraph bridge / AgentHost runtime 选择已删除。模块直接从规范 use case
 * 组装 provider/conversation/knowledge 服务，并托管 BYOA runtime 生命周期。
 * 旧 AgentRun / AssistantFacade / checkpoint 应用方法以 SERVICE_UNAVAILABLE
 * fail closed——绝不回退到第二个 runtime。
 *
 */

import { ok, error } from '@memoflow/transport-contracts/result';
import type { ConversationEventSource } from '../domain/repositories/conversation-events.port';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { IAIConversationRepository, IAIProviderConfigRepository } from '../domain';
import type {
  AIEvaluationOperationsPort,
  AIKnowledgePort,
  AIProviderManagementPort,
  AssistantConversationPort,
} from '../application';
import { AIConversationPortableCapability } from '../application';
import type {
  IAIExecutionRecordPort,
  IConversationAttentionPort,
  IAIEvaluationReportPort,
  IAnalyticsQueryPort,
  IAnalyticsReadPort,
  IKnowledgeIndexRepository,
  IKnowledgeQueryPort,
  IKnowledgeNotePersistencePort,
  IKnowledgeSourcePort,
  IKnowledgeIngestionPort,
  IAIProviderOnboardingCommitPort,
  IAIProviderOnboardingSessionRepository,
  IAIProviderSecretVault,
} from '../application/ports';

import { createLogger } from '@memoflow/utils/logger';
import { normalizeContribution } from '@memoflow/utils/shared';
import { AI_PROVIDER_CATALOG } from '@memoflow/ai-contracts';
import type { AIWorkflowRuntimePort } from '../application/ports/workflow-runtime.port';
import type { LocalAgentRuntime } from '../t3-engine/runtime';
import { AgentInstanceRegistry } from '../application/agent-instance/agent-instance.registry';
import type { IAgentInstanceRepository } from '../application/agent-instance/agent-instance.repository';
import { assembleCapabilities } from '../shared/assemble-capabilities';
import { OpenAICompatibleChatExecutionAdapter } from './adapters/openai-compatible-chat-execution.adapter';
import { OpenAICompatibleAnalyticsQueryAdapter } from './adapters/openai-compatible-analytics-query.adapter';
import { DeterministicKnowledgeIngestionAdapter } from './adapters/deterministic-knowledge-ingestion.adapter';
import { OpenAICompatibleKnowledgeQueryAdapter } from './adapters/openai-compatible-knowledge-query.adapter';
import { OpenAICompatibleGateway } from './gateways/openai-compatible.gateway';
import { OpenAICompatibleModelCatalogGateway } from './gateways/openai-compatible-model-catalog.gateway';
import { OpenAICompatibleCredentialProbeGateway } from './gateways/openai-compatible-credential-probe.gateway';
import { ProviderEndpointPolicy } from './security/provider-endpoint-policy';
import { ProviderSafeFetch } from './security/provider-safe-fetch';
import { isAIExecutionError } from '../../shared/ai-execution-error';

import type { Result } from '@memoflow/transport-contracts/result';
import type {
  ExpandKnowledgeReq,
  ExpandKnowledgeRes,
  QueryAnalyticsReq,
  QueryAnalyticsRes,
  GetAIEvaluationOverviewReq,
  GetAIEvaluationOverviewRes,
  QueryKnowledgeReq,
  QueryKnowledgeRes,
  ReindexKnowledgeReq,
  ReindexKnowledgeRes,
  ListAIProviderCatalogRes,
  ProbeAIProviderConnectionRes,
  TestAIProviderOnboardingModelRes,
} from '@memoflow/ai-contracts';

// Value imports for services assembled directly by this module.
import {
  UpdateAIProviderUseCase,
  DeleteAIProviderUseCase,
  GetAIProviderUseCase,
  ListAIProvidersUseCase,
  TestAIProviderConnectionUseCase,
  SetDefaultAIProviderUseCase,
  RefreshAIProviderModelsUseCase,
  CreateConversationUseCase,
  GetConversationUseCase,
  ListConversationsUseCase,
  DeleteConversationUseCase,
  UpdateConversationUseCase,
  SyncKnowledgeNotesUseCase,
  ReindexAllKnowledgeUseCase,
  SyncRelevantKnowledgeUseCase,
  SyncNoteByIdUseCase,
  RemoveKnowledgeIndexNoteUseCase,
  QueryKnowledgeUseCase,
  ExpandKnowledgeUseCase,
  ReindexKnowledgeUseCase,
  QueryAIAnalyticsUseCase,
  ManageAIEvaluationReportUseCase,
  ProbeAIProviderConnectionUseCase,
  TestAIProviderOnboardingModelUseCase,
  CommitAIProviderOnboardingUseCase,
  ProbeAIProviderReplacementUseCase,
  CommitAIProviderReplacementUseCase,
} from '../application/use-cases';

const logger = createLogger('AIModule');

// ---------------------------------------------------------------------------
// Dependencies — AI 模块服务端运行时向外部索取的全部依赖
// ---------------------------------------------------------------------------

/**
 * Everything the AI server runtime needs from the outside world.
 * AI 模块服务端运行时向外部索取的全部依赖。
 *
 * AI-VNEXT-07: legacy service ports (chat execution, goal planning, knowledge
 * ingestion/note generation, analytics query, agent runtime, checkpoints) are
 * removed — BYOA is the only runtime and the module no longer composes
 * Python AIService adapters.
 *
 * AI-VNEXT-07：旧服务 ports（chat execution、goal planning、knowledge
 * ingestion/note generation、analytics query、agent runtime、checkpoint）已删除——
 * BYOA 是唯一 runtime，模块不再组装 Python AIService adapter。
 *
 * Refactor rule for other modules:
 * - only put ports or runtime contributions here
 * - never put transport objects (Express req/res, ipcMain, Router) here
 * - never hide these dependencies behind a singleton container
 */
export interface AIModuleDependencies {
  /** Independent AgentInstance owner storage; no model-service credentials. */
  readonly agentInstanceRepository?: IAgentInstanceRepository;
  readonly conversationRepository: IAIConversationRepository;
  readonly providerConfigRepository: IAIProviderConfigRepository;
  readonly providerSecretVault: IAIProviderSecretVault;
  readonly knowledgeIndexRepository?: IKnowledgeIndexRepository;
  readonly knowledgeIngestionPort?: IKnowledgeIngestionPort;
  readonly knowledgeQueryPort?: IKnowledgeQueryPort;
  readonly knowledgeSourcePort?: IKnowledgeSourcePort;
  readonly analyticsReadPort?: IAnalyticsReadPort;
  readonly analyticsQueryPort?: IAnalyticsQueryPort;
  readonly executionRecordPort?: IAIExecutionRecordPort;
  readonly conversationAttentionPort?: IConversationAttentionPort;
  readonly evaluationReportPort?: IAIEvaluationReportPort;
  /** Short-lived identity-bound Provider onboarding state selected by the host. */
  readonly providerOnboardingSessionRepository?: IAIProviderOnboardingSessionRepository;
  /** Host-owned atomic Provider+onboarding persistence boundary. */
  readonly providerOnboardingCommitPort?: IAIProviderOnboardingCommitPort;

  readonly localAgentRuntime?: LocalAgentRuntime;
  /** Host-selected external Agent title execution; never falls back to a built-in runtime. */
  readonly conversationTitleGenerator?: ConstructorParameters<typeof UpdateConversationUseCase>[1];
  /**
   * Canonical workflow runtime seam. The BYOA-only product composes no
   * implementation, so transports fail closed when it is absent.
   */
  readonly workflowRuntime?: AIWorkflowRuntimePort;

  /**
   * Knowledge-note persistence is an external collaborator.
   * 知识笔记持久化是一个外部协作者。
   *
   * The host application (API / Electron) decides how notes are stored.
   * 宿主应用（API / Electron）决定笔记如何存储。
   */
  readonly knowledgeNotePersistence?: IKnowledgeNotePersistencePort;

  /**
   * Optional runtime side effects to start/stop with the module.
   * 可选的运行时副作用，随模块一起启动/停止。
   */
  readonly runtimeContributions?: AIRuntimeContributionsInput;
}

// ---------------------------------------------------------------------------
// Runtime contributions — 模块拥有的运行时副作用
// ---------------------------------------------------------------------------

export type AIRuntimeContributionsInput =
  | AIModuleRuntimeContribution
  | readonly AIModuleRuntimeContribution[];

/**
 * Module-owned runtime side effects.
 * 模块拥有的运行时副作用。
 *
 * A contribution is the unit we start/stop together with the module instance.
 * This is the replacement for older global initialization hooks.
 */
export interface AIModuleRuntimeContribution {
  start(): void;
  stop(): void;
}

/**
 * Provider config decomposed use cases.
 */
export interface AIProviderServices {
  readonly update: UpdateAIProviderUseCase;
  readonly delete: DeleteAIProviderUseCase;
  readonly get: GetAIProviderUseCase;
  readonly list: ListAIProvidersUseCase;
  readonly testConnection: TestAIProviderConnectionUseCase;
  readonly setDefault: SetDefaultAIProviderUseCase;
  readonly refreshModels: RefreshAIProviderModelsUseCase;
  readonly probe?: ProbeAIProviderConnectionUseCase;
  readonly testOnboardingModel?: TestAIProviderOnboardingModelUseCase;
  readonly commitOnboarding?: CommitAIProviderOnboardingUseCase;
  readonly probeReplacement?: ProbeAIProviderReplacementUseCase;
  readonly commitReplacement?: CommitAIProviderReplacementUseCase;
}

/**
 * Conversation use cases (canonical host path).
 */
export interface AIConversationServices {
  readonly createConversation: CreateConversationUseCase;
  readonly getConversation: GetConversationUseCase;
  readonly listConversations: ListConversationsUseCase;
  readonly deleteConversation: DeleteConversationUseCase;
  readonly updateConversation: UpdateConversationUseCase;
}

/**
 * Knowledge index decomposed use cases.
 */
export interface AIKnowledgeIndexServices {
  readonly syncResources: SyncKnowledgeNotesUseCase;
  readonly reindexAll: ReindexAllKnowledgeUseCase;
  readonly syncRelevant: SyncRelevantKnowledgeUseCase;
  readonly syncById: SyncNoteByIdUseCase;
  readonly removeById: RemoveKnowledgeIndexNoteUseCase;
}

/**
 * Knowledge query decomposed use cases.
 */
export interface AIKnowledgeQueryServices {
  readonly isAvailable: boolean;
  readonly query: {
    execute(req: QueryKnowledgeReq, cx: ExecutionContext): Promise<Result<QueryKnowledgeRes>>;
  };
  readonly expand: {
    execute(req: ExpandKnowledgeReq, cx: ExecutionContext): Promise<Result<ExpandKnowledgeRes>>;
  };
  readonly reindex: {
    execute(req: ReindexKnowledgeReq, cx: ExecutionContext): Promise<Result<ReindexKnowledgeRes>>;
  };
}

export interface AIAnalyticsQueryService {
  readonly isAvailable: boolean;
  queryAnalytics(req: QueryAnalyticsReq, cx: ExecutionContext): Promise<Result<QueryAnalyticsRes>>;
}

export interface AIEvaluationReportService {
  readonly isAvailable: boolean;
  getOverview(req?: GetAIEvaluationOverviewReq): Promise<Result<GetAIEvaluationOverviewRes>>;
}

/**
 * Higher-level assembled services used by controllers.
 * 控制器使用的高层服务集合。
 *
 * AI-VNEXT-07: `chatServices`, `goalGenerationService`, `agentRuntimeService`
 * and the checkpoint surface are removed — open chat and workflows are owned by
 * the BYOA runtime.
 *
 * AI-VNEXT-07：`chatServices`、`goalGenerationService`、`agentRuntimeService`
 * 与 checkpoint surface 已删除——open chat 与 workflow 由 BYOA runtime 承载。
 */
export interface AIModuleServices {
  readonly providerServices: AIProviderServices;
  readonly conversationServices: AIConversationServices;
  readonly knowledgeIndexServices: AIKnowledgeIndexServices | null;
  readonly knowledgeQueryServices: AIKnowledgeQueryServices;
  readonly analyticsQueryService: AIAnalyticsQueryService;
  readonly evaluationReportService: AIEvaluationReportService;
}

// ---------------------------------------------------------------------------
// Module Instance — 主组合根返回类型
// ---------------------------------------------------------------------------

/**
 * Primary AI composition root return type.
 * AI 模块主组合根返回类型。
 *
 * The four capability properties are the transport-facing application seams.
 * `services` exposes higher-level orchestrators for module-internal use.
 * `start` / `dispose` own runtime side effects.
 *
 * AI-VNEXT-07: `turnEngine`, `readonlyTurnEngine`, `workflowAdapter`,
 * `proposalKernel`, `capabilityResolver`, `modelGateway` and `assistantFacade`
 * are removed — BYOA is the only runtime.
 */
export interface AIModuleInstance {
  readonly agentRegistry?: AgentInstanceRegistry | null;
  readonly conversationRepository: IAIConversationRepository;
  readonly providerConfigRepository: IAIProviderConfigRepository;
  /** AI-owner V3 portability for product Conversation shells. */
  readonly portableCapability: AIConversationPortableCapability;
  readonly services: AIModuleServices;
  readonly providerManagement: AIProviderManagementPort;
  readonly assistantConversation: AssistantConversationPort;
  readonly knowledge: AIKnowledgePort;
  readonly evaluationOperations: AIEvaluationOperationsPort;
  readonly conversationAttentionPort: IConversationAttentionPort | null;
  readonly conversationEvents?: ConversationEventSource;
  readonly localAgentRuntime?: LocalAgentRuntime | null;
  /** Canonical workflow execution surface; null in the BYOA-only product. */
  readonly workflowRuntime: AIWorkflowRuntimePort | null;
  start(): Promise<void> | void;
  dispose(): Promise<void> | void;
}

/** Narrow instance view shared by the API and Desktop transport composers. */
export type AITransportModuleInstance = Pick<
  AIModuleInstance,
  | 'providerManagement'
  | 'assistantConversation'
  | 'knowledge'
  | 'evaluationOperations'
  | 'conversationAttentionPort'
  | 'conversationEvents'
  | 'localAgentRuntime'
  | 'agentRegistry'
  | 'workflowRuntime'
  | 'start'
  | 'dispose'
>;

async function getKnowledgeIndexDiagnostics(
  dependencies: AIModuleDependencies,
  supportsKnowledgeQuery: boolean,
) {
  if (!supportsKnowledgeQuery || !dependencies.knowledgeIndexRepository) {
    return undefined;
  }

  try {
    return await dependencies.knowledgeIndexRepository.getDiagnostics();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Normalize host-provided runtime contributions into a stable list.
 * 将宿主提供的运行时贡献归一化为稳定列表。
 *
 * Kept as an explicit assembly step (mirrors the module assembly pattern) so
 * `createAIModule` only wires lifecycle around already-normalized contributions.
 */
export function createAIRuntimeContributions(
  runtimeContributions?: AIRuntimeContributionsInput,
): readonly AIModuleRuntimeContribution[] {
  return normalizeContribution(runtimeContributions);
}

function unavailable<T>(): Promise<Result<T>> {
  return Promise.resolve(error('SERVICE_UNAVAILABLE', 'This capability is not available'));
}

function providerOnboardingFailure<T>(cause: unknown): Result<T> {
  if (!isAIExecutionError(cause)) {
    return error('INTERNAL_ERROR', 'AI provider onboarding failed');
  }
  switch (cause.category) {
    case 'unauthorized':
      return error('PROVIDER_AUTH_FAILED', 'AI provider authentication failed');
    case 'rate_limited':
      return error('RATE_LIMITED', 'AI provider rate limit exceeded');
    case 'timeout':
      return error('TIMEOUT', 'AI provider request timed out');
    case 'validation':
    case 'structured_output':
      return error('VALIDATION_ERROR', cause.message);
    case 'model_not_available':
      return error('MODEL_NOT_AVAILABLE', 'AI model is not available');
    case 'configuration_required':
      return error('AI_CONFIGURATION_REQUIRED', 'AI provider and model configuration is required');
    case 'capability_unsupported':
      return error('AI_CAPABILITY_UNSUPPORTED', 'AI model capability is unsupported');
    case 'capability_unverified':
      return error('AI_CAPABILITY_UNVERIFIED', 'AI model capability is not verified');
    case 'not_found':
      return error('NOT_FOUND', cause.message);
    case 'conflict':
      return error('CONFLICT', cause.message);
    case 'aborted':
      return error('CANCELED', 'AI provider request was canceled');
    case 'provider_unavailable':
    case 'upstream_provider_error':
    case 'transport':
      return error('SERVICE_UNAVAILABLE', 'AI provider is unavailable');
    case 'permission_denied':
    case 'knowledge_identity_required':
    case 'knowledge_index_failed':
    case 'knowledge_context_stale':
    case 'internal':
      return error('INTERNAL_ERROR', 'AI provider onboarding failed');
  }
}

function providerCatalogDto(): ListAIProviderCatalogRes {
  return AI_PROVIDER_CATALOG.map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    icon: entry.icon,
    protocol: entry.protocol,
    defaultBaseUrl: entry.defaultBaseUrl,
    baseUrlEditable: entry.baseUrlEditable,
    authKind: entry.authKind,
    ...(entry.docsUrl ? { docsUrl: entry.docsUrl } : {}),
    ...(entry.apiKeyUrl ? { apiKeyUrl: entry.apiKeyUrl } : {}),
    recommendedModelIds: [...entry.recommendedModelIds],
    capabilities: { ...entry.capabilities },
  }));
}

// ---------------------------------------------------------------------------
// Composition Root — 规范化的 AI 模块主组合根
// ---------------------------------------------------------------------------

/**
 * Result of `createAIUseCases` — assembled use cases plus the seams the
 * composition root still needs for capabilities, ports and lifecycle.
 * `createAIUseCases` 的结果：已装配 use case 及组合根后续需要的接缝。
 */
export interface AIUseCaseAssembly {
  readonly services: AIModuleServices;
  readonly agentRegistry: AgentInstanceRegistry | null;
  /** True when both knowledge-index repository and source port are present. */
  readonly hasKnowledgeIndexStack: boolean;
  /** Owned here because use cases and lifecycle both depend on it. */
  readonly providerSafeFetch: ProviderSafeFetch;
}

/**
 * Pure assembly helper used by the composition root and tests.
 * 纯组装函数：给定依赖对象，返回已经接好线的 use case 集合。
 *
 * Mirrors the `createTaskUseCases` pattern: construction order is preserved
 * verbatim from the original `createAIModule` body, and absence of optional
 * dependency stacks keeps the fail-closed `SERVICE_UNAVAILABLE` services.
 */
export function createAIUseCases(dependencies: AIModuleDependencies): AIUseCaseAssembly {
  const { conversationRepository, providerConfigRepository } = dependencies;

  // --- Services assembled directly from canonical use cases ---

  const providerEndpointPolicy = new ProviderEndpointPolicy();
  const providerSafeFetch = new ProviderSafeFetch({ policy: providerEndpointPolicy });
  const openAICompatibleGateway = new OpenAICompatibleGateway(providerSafeFetch.fetch);
  const chatExecutionAdapter = new OpenAICompatibleChatExecutionAdapter(openAICompatibleGateway);
  const modelCatalogGateway = new OpenAICompatibleModelCatalogGateway(providerSafeFetch.fetch);
  const onboardingSessionRepository = dependencies.providerOnboardingSessionRepository;
  const onboardingCommitPort = dependencies.providerOnboardingCommitPort;
  const onboardingAvailable = Boolean(onboardingSessionRepository && onboardingCommitPort);
  const probeProviderConnection =
    onboardingAvailable && onboardingSessionRepository
      ? new ProbeAIProviderConnectionUseCase({
          sessionRepository: onboardingSessionRepository,
          modelCatalog: modelCatalogGateway,
          credentialProbe: new OpenAICompatibleCredentialProbeGateway(providerSafeFetch.fetch),
          endpointPolicy: providerEndpointPolicy,
          secretVault: dependencies.providerSecretVault,
        })
      : null;

  const providerServices: AIProviderServices = {
    update: new UpdateAIProviderUseCase(providerConfigRepository),
    delete: new DeleteAIProviderUseCase(
      providerConfigRepository,
      dependencies.providerSecretVault,
      dependencies.agentInstanceRepository,
    ),
    get: new GetAIProviderUseCase(providerConfigRepository),
    list: new ListAIProvidersUseCase(providerConfigRepository),
    testConnection: new TestAIProviderConnectionUseCase(
      providerConfigRepository,
      chatExecutionAdapter,
      dependencies.providerSecretVault,
    ),
    setDefault: new SetDefaultAIProviderUseCase(providerConfigRepository),
    refreshModels: new RefreshAIProviderModelsUseCase(
      providerConfigRepository,
      modelCatalogGateway,
      dependencies.providerSecretVault,
    ),
    ...(onboardingAvailable && onboardingSessionRepository && onboardingCommitPort
      ? {
          probe: probeProviderConnection!,
          probeReplacement: new ProbeAIProviderReplacementUseCase(
            providerConfigRepository,
            probeProviderConnection!,
          ),
          testOnboardingModel: new TestAIProviderOnboardingModelUseCase(
            onboardingSessionRepository,
            chatExecutionAdapter,
            dependencies.providerSecretVault,
          ),
          commitOnboarding: new CommitAIProviderOnboardingUseCase(
            onboardingSessionRepository,
            onboardingCommitPort,
          ),
          commitReplacement: new CommitAIProviderReplacementUseCase(
            providerConfigRepository,
            onboardingSessionRepository,
            onboardingCommitPort,
          ),
        }
      : {}),
  };

  const conversationServices: AIConversationServices = {
    createConversation: new CreateConversationUseCase(conversationRepository),
    getConversation: new GetConversationUseCase(conversationRepository),
    listConversations: new ListConversationsUseCase(conversationRepository),
    deleteConversation: new DeleteConversationUseCase(conversationRepository),
    updateConversation: new UpdateConversationUseCase(
      conversationRepository,
      dependencies.conversationTitleGenerator,
    ),
  };

  const {
    services: business,
    agentRegistry,
    hasKnowledgeIndexStack,
  } = createBusinessServices(dependencies, openAICompatibleGateway);
  const services: AIModuleServices = { providerServices, conversationServices, ...business };
  return { services, agentRegistry, hasKnowledgeIndexStack, providerSafeFetch };
}

type BusinessDependencies = Pick<
  AIModuleDependencies,
  | 'providerConfigRepository'
  | 'providerSecretVault'
  | 'knowledgeIndexRepository'
  | 'knowledgeIngestionPort'
  | 'knowledgeQueryPort'
  | 'knowledgeSourcePort'
  | 'analyticsReadPort'
  | 'analyticsQueryPort'
  | 'executionRecordPort'
  | 'evaluationReportPort'
  | 'agentInstanceRepository'
  | 'localAgentRuntime'
>;

function createBusinessServices(
  dependencies: BusinessDependencies,
  openAICompatibleGateway: OpenAICompatibleGateway,
) {
  const { providerConfigRepository } = dependencies;
  const knowledgeIngestionPort =
    dependencies.knowledgeIngestionPort ?? new DeterministicKnowledgeIngestionAdapter();
  const knowledgeQueryPort =
    dependencies.knowledgeQueryPort ??
    new OpenAICompatibleKnowledgeQueryAdapter(
      openAICompatibleGateway,
      dependencies.localAgentRuntime
        ? (identityId, prompt, selection) =>
            dependencies.localAgentRuntime!.executeReadOnly(identityId, prompt, selection)
        : undefined,
    );
  const hasKnowledgeIndexStack = Boolean(
    dependencies.knowledgeIndexRepository && dependencies.knowledgeSourcePort,
  );

  const syncKnowledgeNotes = hasKnowledgeIndexStack
    ? new SyncKnowledgeNotesUseCase(
        dependencies.knowledgeSourcePort!,
        dependencies.knowledgeIndexRepository!,
        knowledgeIngestionPort,
        dependencies.executionRecordPort,
      )
    : null;

  const knowledgeIndexServices: AIKnowledgeIndexServices | null =
    syncKnowledgeNotes && hasKnowledgeIndexStack
      ? {
          syncResources: syncKnowledgeNotes,
          reindexAll: new ReindexAllKnowledgeUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          syncRelevant: new SyncRelevantKnowledgeUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          syncById: new SyncNoteByIdUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          removeById: new RemoveKnowledgeIndexNoteUseCase(dependencies.knowledgeIndexRepository!),
        }
      : null;

  const agentRegistry = dependencies.agentInstanceRepository
    ? new AgentInstanceRegistry(
        dependencies.agentInstanceRepository,
        dependencies.localAgentRuntime ? 'desktop' : 'web',
        dependencies.localAgentRuntime
          ? {
              cancelConnection: (owner: string, connectionId: string) =>
                dependencies.localAgentRuntime!.cancelConnection(owner, connectionId),
            }
          : undefined,
        // A user-added ACP Agent's credential is minted into this same host vault.
        dependencies.providerSecretVault,
      )
    : null;
  const knowledgeQueryServices: AIKnowledgeQueryServices = hasKnowledgeIndexStack
    ? {
        isAvailable: true,
        query: new QueryKnowledgeUseCase(
          providerConfigRepository,
          new SyncRelevantKnowledgeUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          knowledgeQueryPort,
          dependencies.executionRecordPort,
          dependencies.providerSecretVault,
          agentRegistry ?? undefined,
          dependencies.localAgentRuntime
            ? (identityId) => dependencies.localAgentRuntime!.getDefaultChoice(identityId)
            : undefined,
        ),
        expand: new ExpandKnowledgeUseCase(
          providerConfigRepository,
          new SyncRelevantKnowledgeUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          knowledgeQueryPort,
          dependencies.executionRecordPort,
          dependencies.providerSecretVault,
          agentRegistry ?? undefined,
          dependencies.localAgentRuntime
            ? (identityId) => dependencies.localAgentRuntime!.getDefaultChoice(identityId)
            : undefined,
        ),
        reindex: new ReindexKnowledgeUseCase(
          new ReindexAllKnowledgeUseCase(
            dependencies.knowledgeSourcePort!,
            dependencies.knowledgeIndexRepository!,
            knowledgeIngestionPort,
            dependencies.executionRecordPort,
          ),
          knowledgeIndexServices!.syncById,
        ),
      }
    : {
        isAvailable: false,
        query: { execute: () => unavailable<QueryKnowledgeRes>() },
        expand: { execute: () => unavailable<ExpandKnowledgeRes>() },
        reindex: { execute: () => unavailable<ReindexKnowledgeRes>() },
      };

  const analyticsQueryPort =
    dependencies.analyticsQueryPort ??
    new OpenAICompatibleAnalyticsQueryAdapter(
      openAICompatibleGateway,
      dependencies.localAgentRuntime
        ? (identityId, prompt) =>
            dependencies.localAgentRuntime!.executeReadOnly(identityId, prompt)
        : undefined,
    );
  const analyticsQueryService: AIAnalyticsQueryService = dependencies.analyticsReadPort
    ? {
        isAvailable: true,
        queryAnalytics: (req, cx) =>
          new QueryAIAnalyticsUseCase(
            providerConfigRepository,
            dependencies.analyticsReadPort!,
            analyticsQueryPort,
            dependencies.executionRecordPort,
            dependencies.providerSecretVault,
          ).queryAnalytics(req, cx),
      }
    : {
        isAvailable: false,
        queryAnalytics: () => unavailable<QueryAnalyticsRes>(),
      };

  const evaluationReportService: AIEvaluationReportService = dependencies.evaluationReportPort
    ? {
        isAvailable: true,
        getOverview: (req = {}) =>
          new ManageAIEvaluationReportUseCase(dependencies.evaluationReportPort!).getOverview(req),
      }
    : {
        isAvailable: false,
        getOverview: () => unavailable<GetAIEvaluationOverviewRes>(),
      };

  return {
    services: {
      knowledgeIndexServices,
      knowledgeQueryServices,
      analyticsQueryService,
      evaluationReportService,
    },
    agentRegistry,
    hasKnowledgeIndexStack,
  };
}

function businessPorts(
  services: Pick<
    AIModuleServices,
    'knowledgeQueryServices' | 'analyticsQueryService' | 'evaluationReportService'
  >,
) {
  const knowledge: AIKnowledgePort = {
    expandKnowledge: (req, cx) => services.knowledgeQueryServices.expand.execute(req, cx),
    queryKnowledge: (req, cx) => services.knowledgeQueryServices.query.execute(req, cx),
    reindexKnowledge: (req, cx) => services.knowledgeQueryServices.reindex.execute(req, cx),
  };

  const evaluationOperations: AIEvaluationOperationsPort = {
    queryAnalytics: (req, cx) => services.analyticsQueryService.queryAnalytics(req, cx),
    getEvaluationOverview: (req = {}) => services.evaluationReportService.getOverview(req),
  };

  return { knowledge, evaluationOperations };
}

/** Desktop needs knowledge and analytics without a conversation store or Agent registry. */
export function createAIBusinessModule(
  dependencies: Omit<BusinessDependencies, 'agentInstanceRepository' | 'localAgentRuntime'>,
): Pick<AIModuleInstance, 'knowledge' | 'evaluationOperations' | 'start' | 'dispose'> {
  const transport = new ProviderSafeFetch({ policy: new ProviderEndpointPolicy() });
  const { services } = createBusinessServices(
    dependencies,
    new OpenAICompatibleGateway(transport.fetch),
  );
  return {
    ...businessPorts(services),
    start() {},
    dispose: () => transport.close(),
  };
}

/**
 * Canonical composition root.
 * 规范化的 AI 模块主组合根。
 *
 * AI-VNEXT-07: services are assembled directly from canonical use cases; the
 * BYOA runtime is the only runtime. Legacy dual-runtime selection and
 * AgentHost lifecycle objects are gone. Legacy AgentRun / AssistantFacade /
 * checkpoint application methods fail closed.
 *
 * AI-VNEXT-07：服务直接从规范 use case 组装；BYOA runtime 是唯一 runtime。
 * 旧双 runtime 选择与 AgentHost lifecycle 对象已删除。旧 AgentRun /
 * AssistantFacade / checkpoint 应用方法 fail closed。
 */
export function createAIModule(dependencies: AIModuleDependencies): AIModuleInstance {
  const { conversationRepository, providerConfigRepository } = dependencies;
  const portableCapability = new AIConversationPortableCapability(conversationRepository);

  // --- Runtime contributions (host-provided side effects) ---

  const runtimeContributions = createAIRuntimeContributions(dependencies.runtimeContributions);

  // --- Services assembled directly from canonical use cases ---

  const { services, agentRegistry, hasKnowledgeIndexStack, providerSafeFetch } =
    createAIUseCases(dependencies);

  // --- Application capabilities: one projection per proven consumer boundary ---

  let started = false;

  const supportsKnowledgeQuery = hasKnowledgeIndexStack;
  const supportsKnowledgeNotes = Boolean(dependencies.knowledgeNotePersistence);

  const capabilities = assembleCapabilities('byoa', {
    supportsKnowledgeNotes,
    supportsKnowledgeQuery,
    supportsAnalyticsQuery: Boolean(dependencies.analyticsReadPort),
    supportsAssistantRuntime: Boolean(dependencies.localAgentRuntime),
    supportsWorkflowRuntime: Boolean(dependencies.workflowRuntime),
    supportsEvaluationReports: Boolean(dependencies.evaluationReportPort),
  });

  const providerManagement: AIProviderManagementPort = {
    getCapabilities: async () =>
      ok({
        ...capabilities,
        knowledgeIndexDiagnostics: await getKnowledgeIndexDiagnostics(
          dependencies,
          supportsKnowledgeQuery,
        ),
      }),

    // -- Provider Onboarding V2 --
    getProviderCatalog: async () => ok(providerCatalogDto()),
    probeProviderConnection: async (req, cx) => {
      if (!services.providerServices.probe) return unavailable<ProbeAIProviderConnectionRes>();
      try {
        return ok(await services.providerServices.probe.execute(req, cx));
      } catch (cause) {
        return providerOnboardingFailure<ProbeAIProviderConnectionRes>(cause);
      }
    },
    testProviderOnboardingModel: async (req, cx) => {
      if (!services.providerServices.testOnboardingModel) {
        return unavailable<TestAIProviderOnboardingModelRes>();
      }
      try {
        return await services.providerServices.testOnboardingModel.execute(req, cx);
      } catch (cause) {
        return providerOnboardingFailure<TestAIProviderOnboardingModelRes>(cause);
      }
    },
    commitProviderOnboarding: async (req, cx) => {
      if (!services.providerServices.commitOnboarding) return unavailable();
      try {
        return await services.providerServices.commitOnboarding.execute(req, cx);
      } catch (cause) {
        return providerOnboardingFailure(cause);
      }
    },
    probeProviderReplacement: async (providerId, req, cx) => {
      if (!services.providerServices.probeReplacement)
        return unavailable<ProbeAIProviderConnectionRes>();
      try {
        return ok(await services.providerServices.probeReplacement.execute(providerId, req, cx));
      } catch (cause) {
        return providerOnboardingFailure<ProbeAIProviderConnectionRes>(cause);
      }
    },
    commitProviderReplacement: async (providerId, req, cx) => {
      if (!services.providerServices.commitReplacement) return unavailable();
      try {
        return await services.providerServices.commitReplacement.execute(providerId, req, cx);
      } catch (cause) {
        return providerOnboardingFailure(cause);
      }
    },

    // -- Saved Provider Config --
    updateProvider: (id, req, cx) =>
      services.providerServices.update.execute(cx.identityId, id, req),
    deleteProvider: (id, cx) => services.providerServices.delete.execute(cx.identityId, id),
    getProvider: (id, cx) => services.providerServices.get.execute(cx.identityId, id),
    listProviders: (cx) => services.providerServices.list.execute(cx),
    testConnection: (req, cx) => services.providerServices.testConnection.execute(req, cx),
    setDefaultProvider: (id, cx) => services.providerServices.setDefault.execute(id, cx),
    refreshProviderModels: (providerId, cx, force) =>
      services.providerServices.refreshModels.execute(providerId, cx, { force }),
  };

  const assistantConversation: AssistantConversationPort = {
    createConversation: (cx, name) =>
      services.conversationServices.createConversation.execute(cx, name),
    updateConversation: (id, req, cx) =>
      services.conversationServices.updateConversation.execute(cx.identityId, id, req),
    listConversations: (cx, page, pageSize, status, search) =>
      services.conversationServices.listConversations.execute(cx, page, pageSize, status, search),
    getConversation: async (id, cx) => {
      const result = await services.conversationServices.getConversation.execute(cx.identityId, id);
      if (!result.ok) return result;
      if (result.data === null) {
        return error('NOT_FOUND', 'Conversation not found');
      }
      const snapshots = await conversationRepository.events?.snapshot(cx.identityId, [id]);
      return ok(snapshots?.[0] ?? result.data.toClientDTO());
    },
    deleteConversation: (id, cx) =>
      services.conversationServices.deleteConversation.execute(cx.identityId, id),
  };

  const { knowledge, evaluationOperations } = businessPorts(services);

  return {
    conversationRepository,
    providerConfigRepository,
    portableCapability,
    services,
    providerManagement,
    assistantConversation,
    knowledge,
    evaluationOperations,
    conversationAttentionPort: dependencies.conversationAttentionPort ?? null,
    conversationEvents: conversationRepository.events,
    localAgentRuntime: dependencies.localAgentRuntime ?? null,
    agentRegistry,
    workflowRuntime: dependencies.workflowRuntime ?? null,
    start(): Promise<void> | void {
      if (started) {
        return;
      }

      const startedContributions: AIModuleRuntimeContribution[] = [];
      for (const contribution of runtimeContributions) {
        try {
          contribution.start();
          startedContributions.push(contribution);
        } catch (error) {
          for (const startedContribution of [...startedContributions].reverse()) {
            try {
              startedContribution.stop();
            } catch (stopError) {
              logger.error(
                'AIModule: contribution stop failed during partial-start rollback',
                stopError,
              );
            }
          }
          throw error;
        }
      }

      started = true;
      // The local MCP host belongs to this Profile generation: bind (and publish
      // the discovery endpoint) before any run so external clients can connect.
      // Contribution start above stays synchronous (a failure throws synchronously
      // after rollback, per the partial-start contract); only the runtime bind is
      // returned as a promise for callers that await start().
      // Provider setup and business services stay available even when the
      // Desktop local Agent host cannot bind.
      return dependencies.localAgentRuntime?.start();
    },
    async dispose(): Promise<void> {
      if (!started) {
        return;
      }

      started = false;
      try {
        await dependencies.localAgentRuntime?.dispose();
      } finally {
        for (const contribution of [...runtimeContributions].reverse()) contribution.stop();
        try {
          try {
            await dependencies.conversationAttentionPort?.events?.dispose();
          } finally {
            await conversationRepository.events?.dispose();
          }
        } finally {
          await providerSafeFetch.close();
        }
      }
    },
  };
}
