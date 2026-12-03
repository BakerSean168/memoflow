import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@memoflow/database';
import type { RepositoryApplicationPort } from '@memoflow/repository';
import type { GoalApplicationPort } from '@memoflow/goal';
import type { TaskApplicationPort } from '@memoflow/task';

vi.mock('@memoflow/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ai')>();
  return {
    ...actual,
    AIEvaluationReportFileAdapter: vi.fn(function AIEvaluationReportFileAdapterMock() {
      return { tag: 'evaluation-report' };
    }),
    createAIModule: vi.fn(),
    createAIPrismaRepositories: vi.fn(),
  };
});

vi.mock('@memoflow/ai/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ai/api')>();
  return { ...actual, createAIApiModule: vi.fn() };
});

import {
  AIEvaluationReportFileAdapter,
  createAIModule,
  createAIPrismaRepositories,
} from '@memoflow/ai';
import { createAIApiModule } from '@memoflow/ai/api';
import { composeAI } from './compose-ai';

const fakeDb = { tag: 'fake-db' } as unknown as PrismaClient;
const repositoryApiPort = {
  tag: 'repository-port',
} as unknown as RepositoryApplicationPort;
const goalApplicationPort = {
  tag: 'goal-port',
} as unknown as GoalApplicationPort;
const taskApplicationPort = {
  tag: 'task-port',
} as unknown as TaskApplicationPort;
const taskDashboardReadPort = { tag: 'task-dashboard-read-port' } as never;
const routineCommandPort = { tag: 'routine-command-port' } as never;
const scheduleRepository = { tag: 'schedule-repository' } as never;
const scheduleEventApi = { tag: 'schedule-event-api' } as never;
const notificationInbox = { tag: 'notification-inbox' } as never;
const userTimeContextPort = { tag: 'user-time-context-port' } as never;
const labelService = { tag: 'label-service' } as never;
const goalKnowledgeService = { tag: 'goal-knowledge-service' } as never;
const knowledgeDocumentRefResolver = { tag: 'knowledge-ref-resolver' } as never;
const repositoryStorageBaseDir = '/tmp/memoflow-ai-compose-test';
const dependencies = {
  db: fakeDb,
  repositoryApiPort,
  repositoryStorageBaseDir,
  goalApplicationPort,
  taskApplicationPort,
  taskDashboardReadPort,
  routineCommandPort,
  scheduleEventApi,
  notificationInbox,
  scheduleRepository,
  userTimeContextPort,
  labelService,
  goalKnowledgeService,
  knowledgeDocumentRefResolver,
};

const repositories = {
  conversationRepository: { tag: 'conversation' },
  providerConfigRepository: { tag: 'provider-config' },
  providerSecretVault: { tag: 'provider-secret-vault' },
  knowledgeIndexRepository: { tag: 'knowledge-index' },
  executionRecordPort: { tag: 'execution-log' },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAIPrismaRepositories).mockReturnValue(
    repositories as ReturnType<typeof createAIPrismaRepositories>,
  );
  vi.mocked(createAIModule).mockReturnValue({
    portableCapability: { key: 'ai-conversations', schemaVersion: 3 },
    providerManagement: {},
    assistantConversation: {},
    knowledge: {},
    evaluationOperations: {},
    workflowRuntime: null,
    start: vi.fn(),
    dispose: vi.fn(),
  } as ReturnType<typeof createAIModule>);
  vi.mocked(createAIApiModule).mockReturnValue({
    name: 'AI',
    register: vi.fn(),
    destroy: vi.fn(),
  });
  expect(AIEvaluationReportFileAdapter).toBeDefined();
});

describe('API composeAI BYOA-only ownership', () => {
  it('passes the canonical repositories and host capability ports into one transport-neutral AI module', () => {
    composeAI(dependencies);

    expect(createAIPrismaRepositories).toHaveBeenCalledWith(fakeDb);
    const moduleInput = vi.mocked(createAIModule).mock.calls[0][0];
    expect(moduleInput.conversationRepository).toBe(repositories.conversationRepository);
    expect(moduleInput.providerConfigRepository).toBe(repositories.providerConfigRepository);
    expect(moduleInput.providerSecretVault).toBe(repositories.providerSecretVault);
    expect(moduleInput.knowledgeIndexRepository).toBe(repositories.knowledgeIndexRepository);
    expect(moduleInput.executionRecordPort).toBe(repositories.executionRecordPort);
    expect(moduleInput.knowledgeNotePersistence).toBeUndefined();
  });

  it('composes no execution runtime on the Web host', () => {
    composeAI(dependencies);

    const moduleInput = vi.mocked(createAIModule).mock.calls[0][0] as unknown as Record<
      string,
      unknown
    >;
    expect(moduleInput.workflowRuntime).toBeUndefined();
    expect(moduleInput).not.toHaveProperty('mastraRuntime');
    expect(moduleInput).not.toHaveProperty('mastraStorage');

    const instance = vi.mocked(createAIModule).mock.results[0]!.value;
    expect(createAIApiModule).toHaveBeenCalledTimes(1);
    expect(createAIApiModule).toHaveBeenCalledWith({ instance });
  });

  it('exposes the assembled assistantConversation port unchanged for host consumers', () => {
    const composed = composeAI(dependencies);
    const instance = vi.mocked(createAIModule).mock.results[0]!.value;

    expect(composed.assistantConversation).toBe(instance.assistantConversation);
    expect(composed.portableCapability).toBe(instance.portableCapability);
    expect(composed.workflowRuntime).toBe(instance.workflowRuntime);
    expect(createAIApiModule).toHaveBeenCalledWith({ instance });
  });

  it('exposes the bounded AI read projection and owner Agent archive port to the gateway lane', () => {
    const composed = composeAI(dependencies);

    expect(typeof composed.assistantConversationExternal.listConversations).toBe('function');
    expect(typeof composed.assistantConversationExternal.readConversation).toBe('function');
    expect(typeof composed.agentInstanceRead.list).toBe('function');
    expect(typeof composed.agentInstanceRead.get).toBe('function');
    expect(composed.assistantConversationExternal).not.toHaveProperty('conversationRepository');
  });

  it('does not reintroduce any retired Python/AgentHost service port at the composition root', () => {
    composeAI(dependencies);

    const input = vi.mocked(createAIModule).mock.calls[0][0] as unknown as Record<string, unknown>;
    for (const key of [
      'chatExecutionPort',
      'goalPlanningPort',
      'goalAutomationPlanningPort',
      'knowledgeIngestionPort',
      'knowledgeQueryPort',
      'knowledgeNoteGenerationPort',
      'analyticsQueryPort',
      'agentRuntimePort',
      'agentCheckpointPort',
      'langGraphCheckpointPort',
      'automationToolExecutorPort',
    ]) {
      expect(input[key]).toBeUndefined();
    }
  });
});
