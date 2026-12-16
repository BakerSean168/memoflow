import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@memoflow/ai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ai')>();
  return {
    ...actual,
    AIEvaluationReportFileAdapter: vi.fn(function AIEvaluationReportFileAdapterMock() {
      return { tag: 'evaluation-report' };
    }),
    createAIModule: vi.fn(),
    createAIPowerSyncRepositories: vi.fn(),
    createMastraStorage: vi.fn(() => ({ tag: 'desktop-mastra-storage' })),
    ConversationShellSource: vi.fn(function ConversationShellSourceMock() {
      return { tag: 'desktop-conversation-shell-source' };
    }),
    KnowledgeCapturePersistenceAdapter: vi.fn(function KnowledgeCapturePersistenceAdapterMock(
      persistence: unknown,
    ) {
      return { tag: 'desktop-knowledge-capture-mutation', persistence };
    }),
    MastraModelResolver: vi.fn(function MastraModelResolverMock() {
      return { tag: 'desktop-mastra-model-resolver' };
    }),
    ProviderWebResearchAdapter: vi.fn(function ProviderWebResearchAdapterMock(...args: unknown[]) {
      return { tag: 'desktop-web-research', args };
    }),
    MastraAIRuntime: vi.fn(function MastraAIRuntimeMock(input: unknown) {
      return { tag: 'desktop-mastra-runtime', input, assertModelSelection: async () => {} };
    }),
  };
});

vi.mock('@memoflow/ai/electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ai/electron')>();
  return { ...actual, createAIElectronModule: vi.fn() };
});

vi.mock('../modules/ai/goal-plan-mutation.adapter', () => ({
  DesktopGoalPlanMutationAdapter: vi.fn(function DesktopGoalPlanMutationAdapterMock(
    ...args: unknown[]
  ) {
    return { tag: 'desktop-goal-plan-mutation', args };
  }),
}));
vi.mock('../modules/ai/task-plan-mutation.adapter', () => ({
  DesktopTaskPlanMutationAdapter: vi.fn(function DesktopTaskPlanMutationAdapterMock(task: unknown) {
    return { tag: 'desktop-task-plan-mutation', task };
  }),
}));
vi.mock('../modules/ai/routine-command.adapter', () => ({
  DesktopRoutineAICommandAdapter: vi.fn(function DesktopRoutineAICommandAdapterMock(
    ...args: unknown[]
  ) {
    return { tag: 'desktop-routine-command', args };
  }),
}));
vi.mock('../modules/ai/planner-read.adapter', () => ({
  DesktopPlannerAIReadAdapter: vi.fn(function DesktopPlannerAIReadAdapterMock(...args: unknown[]) {
    return { tag: 'desktop-planner-read', args };
  }),
}));
vi.mock('../modules/ai/notification-read.adapter', () => ({
  DesktopNotificationAIReadAdapter: vi.fn(function DesktopNotificationAIReadAdapterMock(
    inbox: unknown,
  ) {
    return { tag: 'desktop-notification-read', inbox };
  }),
}));
vi.mock('../modules/ai/selected-entity-context-read.adapter', () => ({
  DesktopSelectedEntityContextReadAdapter: vi.fn(
    function DesktopSelectedEntityContextReadAdapterMock(...args: unknown[]) {
      return { tag: 'desktop-selected-entity-context-read', args };
    },
  ),
}));

import {
  AIEvaluationReportFileAdapter,
  AiGoalSurfaceLeasePowerSyncRepository,
  AIContextAssembler,
  createAIModule,
  createAIPowerSyncRepositories,
  createMastraStorage,
  ConversationShellSource,
  KnowledgeCapturePersistenceAdapter,
  MastraAIRuntime,
  MastraModelResolver,
  ProviderWebResearchAdapter,
  LocalAgentRuntime,
} from '@memoflow/ai';
import { createAIElectronModule } from '@memoflow/ai/electron';
import { DesktopGoalPlanMutationAdapter } from '../modules/ai/goal-plan-mutation.adapter';
import { DesktopTaskPlanMutationAdapter } from '../modules/ai/task-plan-mutation.adapter';
import { DesktopRoutineAICommandAdapter } from '../modules/ai/routine-command.adapter';
import { DesktopPlannerAIReadAdapter } from '../modules/ai/planner-read.adapter';
import { DesktopNotificationAIReadAdapter } from '../modules/ai/notification-read.adapter';
import { DesktopSelectedEntityContextReadAdapter } from '../modules/ai/selected-entity-context-read.adapter';
import { AIConversation, OpenAICompatibleGateway } from '@memoflow/ai/testing';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { PowerSyncAIConversationRepository } from '@memoflow/ai/testing';
import { UpdateConversationUseCase } from '@memoflow/ai/testing';
import { composeAI } from './compose-ai';

const db = { tag: 'desktop-db' } as never;
const knowledgeNotePersistence = { tag: 'knowledge-persistence' } as never;
const knowledgeSourcePort = { tag: 'knowledge-source' } as never;
const analyticsReadPort = { tag: 'analytics-read' } as never;
const goalApplicationPort = { tag: 'goal-application' } as never;
const taskApplicationPort = { tag: 'task-application' } as never;
const routineCommandPort = { tag: 'routine-command-port' } as never;
const scheduleEventApi = { tag: 'schedule-event-api' } as never;
const notificationInbox = { tag: 'notification-inbox' } as never;
const userTimeContextPort = { tag: 'user-time-context-port' } as never;
const labelService = { tag: 'label-service' } as never;
const goalKnowledgeService = { tag: 'goal-knowledge-service' } as never;
const knowledgeDocumentRefResolver = { tag: 'knowledge-ref-resolver' } as never;
const mastraStorage = {
  kind: 'libsql' as const,
  url: 'file:///profiles/profile-1/storage/mastra.db',
};
const repositorySet = {
  conversationRepository: { tag: 'conversation-repository' },
  providerConfigRepository: { tag: 'provider-repository' },
  providerSecretVault: { tag: 'provider-secret-vault' },
  knowledgeIndexRepository: { tag: 'knowledge-index-repository' },
  executionRecordPort: { tag: 'execution-log' },
  providerOnboardingSessionRepository: { tag: 'provider-onboarding-session' },
  providerOnboardingCommitPort: { tag: 'provider-onboarding-commit' },
};
const dependencies = {
  db,
  knowledgeNotePersistence,
  knowledgeSourcePort,
  analyticsReadPort,
  goalApplicationPort,
  taskApplicationPort,
  routineCommandPort,
  scheduleEventApi,
  notificationInbox,
  userTimeContextPort,
  labelService,
  relationService: { tag: 'relation-service' } as never,
  goalKnowledgeService,
  knowledgeDocumentRefResolver,
  mastraStorage,
  localAgent: {
    cwd: '/profiles/profile-1/storage/local-agents',
    isActive: () => true,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAIPowerSyncRepositories).mockReturnValue(
    repositorySet as ReturnType<typeof createAIPowerSyncRepositories>,
  );
  vi.mocked(createAIModule).mockReturnValue({
    portableCapability: { key: 'ai-conversations', schemaVersion: 3 },
    providerManagement: {},
    assistantConversation: {},
    knowledge: {},
    evaluationOperations: {},
    mastraRuntime: null,
    workflowRuntime: null,
    start: vi.fn(),
    dispose: vi.fn(),
  } as ReturnType<typeof createAIModule>);
  vi.mocked(createAIElectronModule).mockReturnValue({
    name: 'AI',
    register: vi.fn(),
    destroy: vi.fn(),
  });
});

describe('Desktop composeAI BYOA-only ownership', () => {
  it('keeps the Profile-local Agent capability available when builtin storage creation fails', () => {
    vi.mocked(createMastraStorage).mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    expect(() => composeAI(dependencies)).not.toThrow();
    const input = vi.mocked(createAIModule).mock.calls[0][0];
    expect(input.localAgentRuntime).toBeInstanceOf(LocalAgentRuntime);
    expect(input.mastraRuntime).toBeUndefined();
  });
  it('composes BYOA repositories without a built-in execution runtime', () => {
    composeAI(dependencies);
    expect(createAIPowerSyncRepositories).toHaveBeenCalledWith(db);
    expect(createMastraStorage).not.toHaveBeenCalled();
    const input = vi.mocked(createAIModule).mock.calls[0][0];
    expect(input.localAgentRuntime).toBeInstanceOf(LocalAgentRuntime);
    expect(input.mastraRuntime).toBeUndefined();
    expect(input.workflowRuntime).toBeUndefined();
  });

  it('passes canonical Desktop-owned persistence/read ports into the transport-neutral AI module', () => {
    composeAI(dependencies);

    const moduleInput = vi.mocked(createAIModule).mock.calls[0][0];
    expect(moduleInput.conversationRepository).toBe(repositorySet.conversationRepository);
    expect(moduleInput.providerConfigRepository).toBe(repositorySet.providerConfigRepository);
    expect(moduleInput.providerSecretVault).toBe(repositorySet.providerSecretVault);
    expect(moduleInput.providerOnboardingSessionRepository).toBe(
      repositorySet.providerOnboardingSessionRepository,
    );
    expect(moduleInput.providerOnboardingCommitPort).toBe(
      repositorySet.providerOnboardingCommitPort,
    );
    expect(moduleInput.knowledgeIndexRepository).toBe(repositorySet.knowledgeIndexRepository);
    expect(moduleInput.executionRecordPort).toBe(repositorySet.executionRecordPort);
    expect(moduleInput.knowledgeNotePersistence).toBe(knowledgeNotePersistence);
    expect(moduleInput.knowledgeSourcePort).toBe(knowledgeSourcePort);
    expect(moduleInput.analyticsReadPort).toBe(analyticsReadPort);
    expect(moduleInput.evaluationReportPort).toBe(
      vi.mocked(AIEvaluationReportFileAdapter).mock.results[0].value,
    );
  });

  it('wires the Profile memory composition into IPC, the BYOA turn port and destroy', async () => {
    vi.mocked(createAIPowerSyncRepositories).mockReturnValueOnce({
      ...repositorySet,
      agentInstanceRepository: {
        list: async () => ({
          instances: [
            {
              instanceId: 'work',
              driver: 'codex',
              name: 'Work',
              accentColor: '#112233',
              enabled: true,
              revision: 0,
              createdAt: 0,
              updatedAt: 0,
            },
            {
              instanceId: 'other',
              driver: 'codex',
              name: 'Other',
              accentColor: '#445566',
              enabled: true,
              legacyConnectionId: 'conn-1',
              revision: 0,
              createdAt: 0,
              updatedAt: 0,
            },
          ],
          bindings: [{ instanceId: 'work', connectionId: 'conn-2', modelId: 'model' }],
        }),
      },
    } as ReturnType<typeof createAIPowerSyncRepositories>);
    const memoryService = { tag: 'memory-service' };
    const memory = {
      profileId: 'p_profile',
      identityId: 'owner',
      service: memoryService,
      attachSupervisor: vi.fn(),
      discoverPluginSources: vi.fn(() => []),
      dispose: vi.fn(async () => undefined),
    };
    const composed = composeAI({ ...dependencies, memory: memory as never });

    const instance = vi.mocked(createAIModule).mock.results[0].value;
    expect(createAIElectronModule).toHaveBeenCalledWith({
      instance,
      memory: { service: memoryService, profileId: expect.any(Function) },
    });
    const electronOptions = vi.mocked(createAIElectronModule).mock.calls[0][0] as {
      memory: { profileId: () => string | null };
    };
    expect(electronOptions.memory.profileId()).toBe('p_profile');

    const runtime = vi.mocked(createAIModule).mock.calls[0][0].localAgentRuntime as unknown as {
      options: {
        memoryTurn?: unknown;
        resolveMemoryScope?: (
          identityId: string,
          connectionId: string,
        ) => Promise<{ profileId: string; agentInstanceId: string } | undefined>;
      };
    };
    expect(runtime.options.memoryTurn).toBe(memoryService);
    // Unique enabled instance for the connection resolves; foreign identity
    // and unknown connections fail closed.
    await expect(runtime.options.resolveMemoryScope?.('owner', 'conn-2')).resolves.toEqual({
      profileId: 'p_profile',
      agentInstanceId: 'work',
    });
    await expect(runtime.options.resolveMemoryScope?.('owner', 'conn-1')).resolves.toEqual({
      profileId: 'p_profile',
      agentInstanceId: 'other',
    });
    await expect(
      runtime.options.resolveMemoryScope?.('someone-else', 'conn-2'),
    ).resolves.toBeUndefined();
    await expect(runtime.options.resolveMemoryScope?.('owner', 'missing')).resolves.toBeUndefined();

    await composed.module.destroy?.();
    expect(memory.dispose).toHaveBeenCalledTimes(1);
  });

  it('passes the renderer catalog broadcast into the local Agent runtime', () => {
    const onSnapshotChange = vi.fn();
    composeAI({
      ...dependencies,
      localAgent: { ...dependencies.localAgent, onSnapshotChange },
    });
    const runtime = vi.mocked(createAIModule).mock.calls[0][0].localAgentRuntime as unknown as {
      options: { onSnapshotChange?: (change: unknown) => void };
    };
    runtime.options.onSnapshotChange?.({ key: 'implicit:codex', status: null });
    expect(onSnapshotChange).toHaveBeenCalledWith({ key: 'implicit:codex', status: null });
  });

  it('leaves built-in runtimes absent and binds exactly one module instance to IPC', () => {
    composeAI(dependencies);

    const runtime = undefined;
    const moduleInput = vi.mocked(createAIModule).mock.calls[0][0];
    expect(moduleInput.mastraRuntime).toBe(runtime);
    expect(moduleInput.workflowRuntime).toBe(runtime);

    const instance = vi.mocked(createAIModule).mock.results[0].value;
    expect(createAIElectronModule).toHaveBeenCalledTimes(1);
    expect(createAIElectronModule).toHaveBeenCalledWith({ instance });
  });

  it('forwards the host external title executor to the AI module', async () => {
    const conversationTitleGenerator = vi.fn(async () => 'External title');
    composeAI(dependencies);
    const runtime = vi.mocked(createAIModule).mock.calls[0][0].localAgentRuntime!;
    vi.spyOn(runtime, 'generateConversationTitle').mockImplementation(conversationTitleGenerator);
    const input = vi.mocked(createAIModule).mock.calls[0][0];
    expect(
      await input.conversationTitleGenerator?.('owner', { content: 'Topic', automatic: true }),
    ).toBe('External title');
    expect(conversationTitleGenerator).toHaveBeenCalledWith('owner', {
      content: 'Topic',
      automatic: true,
    });
  });

  it('rejects an unconfigured title Agent before external execution', async () => {
    composeAI(dependencies);
    const input = vi.mocked(createAIModule).mock.calls[0][0];
    const runtime = input.localAgentRuntime!;
    vi.spyOn(runtime, 'getDefaultChoice').mockResolvedValue({ runtimeKind: 'builtin' } as never);
    const driver = vi.spyOn(runtime as any, 'driver');
    await expect(
      input.conversationTitleGenerator!('owner', { content: 'Topic', automatic: true }),
    ).rejects.toThrow();
    expect(driver).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure', 'timeout'] as const)(
    'Desktop production title disk persistence and DTO echo: %s, reopen and safely retry',
    async (outcome) => {
      const actual = await vi.importActual<typeof import('@memoflow/ai')>('@memoflow/ai');
      vi.mocked(createAIModule).mockImplementationOnce(actual.createAIModule);
      composeAI(dependencies);
      const input = vi.mocked(createAIModule).mock.calls[0][0];
      const runtime = input.localAgentRuntime!;
      vi.spyOn(runtime, 'getDefaultChoice').mockResolvedValue({
        runtimeKind: 'local_agent',
        connectionId: 'offline',
        modelId: 'fixture',
      } as never);
      const store = (runtime as any).options.store;
      vi.spyOn(store, 'getConnection').mockResolvedValue({ driver: 'codex', enabled: true });
      const close = vi.fn(async () => {});
      const run = vi.fn(async function* (request: any) {
        expect(request.sessionId).toBeUndefined();
        expect(request.runtimeMode).toBe('approval-required');
        if (outcome === 'failure') throw new Error('offline failure');
        if (outcome === 'timeout') {
          await new Promise<void>((resolve) =>
            request.signal.addEventListener('abort', () => resolve()),
          );
          yield { type: 'cancelled' };
          return;
        }
        yield { type: 'item.completed', item: { kind: 'assistant_text', text: 'Offline title' } };
      });
      vi.spyOn(runtime as any, 'driver').mockReturnValue({ run, close });
      const directory = mkdtempSync(join(tmpdir(), 'memoflow-title-'));
      const filename = join(directory, 'conversations.sqlite');
      let sql = new DatabaseSync(filename);
      sql.exec(`CREATE TABLE ai_conversations (
        id TEXT PRIMARY KEY, identity_id TEXT, name TEXT, status TEXT, version INTEGER,
        created_at TEXT, updated_at TEXT, deleted_at TEXT
      )`);
      const diskDb = {
        async execute(q: string, p: SQLInputValue[] = []) {
          return { rowsAffected: Number(sql.prepare(q).run(...p).changes) };
        },
        async getOptional(q: string, p: SQLInputValue[] = []) {
          return sql.prepare(q).get(...p) ?? null;
        },
        async writeTransaction(work: (tx: unknown) => Promise<unknown>) {
          sql.exec('BEGIN');
          try {
            const result = await work(diskDb);
            sql.exec('COMMIT');
            return result;
          } catch (error) {
            sql.exec('ROLLBACK');
            throw error;
          }
        },
      } as unknown as IElectronDatabase;
      vi.useFakeTimers();
      try {
        const result = input.conversationTitleGenerator!('owner', {
          content: 'Topic',
          automatic: true,
        });
        if (outcome === 'success') expect(await result).toBe('Offline title');
        else {
          const rejection = expect(result).rejects.toThrow();
          if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
          await rejection;
        }
        expect(close).toHaveBeenCalledTimes(1);
        const execute = (
          owner: string,
          prompt: string,
          selection?: { connectionId: string; modelId: string },
        ) => runtime.executeReadOnly(owner, prompt, selection);
        // Exercise the public capability through composeAI's real module factory.
        vi.mocked(createAIPowerSyncRepositories).mockReturnValueOnce({
          ...repositorySet,
          providerConfigRepository: {
            findDefaultByIdentityId: async () => ({
              id: 'fixture',
              isActive: true,
              deletedAt: null,
              defaultModel: 'fixture',
              baseUrl: 'https://invalid.example',
            }),
          },
          providerSecretVault: { resolve: async () => ({ value: 'fixture' }) },
          knowledgeIndexRepository: {
            findRelevantNotes: async () => [],
            findByDocumentRefs: async () => [],
            upsert: async () => {},
            markRequested: async () => {},
          },
          executionRecordPort: { record: vi.fn(async () => {}) },
        } as unknown as ReturnType<typeof createAIPowerSyncRepositories>);
        vi.mocked(createAIModule).mockImplementationOnce(actual.createAIModule);
        composeAI({
          ...dependencies,
          knowledgeSourcePort: {
            withIndexWrite: (_id: string, write: () => Promise<void>) => write(),
            listRelevantNotes: async () => [
              {
                identityId: 'owner',
                repositoryId: 'fixture-binding',
                knowledgeSpaceId: 'KnowledgeSpaceId_00000000-0000-4000-8000-000000000001',
                knowledgeDocumentId: 'kdoc_00000000-0000-4000-8000-000000000002',
                sourceContentHash: '',
                title: 'Fixture',
                content: 'Fixture content',
                sourcePath: 'fixture.md',
              },
            ],
            listIndexableNotes: async () => [],
          } as never,
          analyticsReadPort: { buildContext: async () => ({}) } as never,
        });
        const analyticsInput = vi.mocked(createAIModule).mock.calls.at(-1)![0];
        vi.spyOn(analyticsInput.localAgentRuntime!, 'getDefaultChoice').mockResolvedValue({
          runtimeKind: 'local_agent',
          connectionId: 'offline',
          modelId: 'fixture',
        });
        vi.spyOn(analyticsInput.localAgentRuntime!, 'executeReadOnly').mockImplementation(execute);
        const analyticsModule = vi.mocked(createAIModule).mock.results.at(-1)!.value;
        const legacyComplete = vi.spyOn(OpenAICompatibleGateway.prototype, 'complete');
        const cx = { identityId: 'owner' } as never;
        for (const operation of [
          () => analyticsModule.knowledge.queryKnowledge({ query: 'Question' }, cx),
          () => analyticsModule.knowledge.expandKnowledge({ instruction: 'Expand' }, cx),
        ]) {
          const pending = operation();
          if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
          const result = await pending;
          if (outcome === 'success') {
            expect(result).toMatchObject({ ok: true, data: { providerId: 'offline' } });
            if (result.ok)
              expect(
                'answer' in result.data ? result.data.answer : result.data.expandedContent,
              ).toBe('Offline title');
          } else {
            expect(result).toMatchObject({
              ok: false,
              error: { code: outcome === 'timeout' ? 'TIMEOUT' : 'INTERNAL_ERROR' },
            });
          }
        }
        const pending = analyticsModule.evaluationOperations.queryAnalytics(
          { query: 'Question' },
          cx,
        );
        if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(30_000);
        const analyzed = await pending;
        expect(analyzed).toMatchObject({
          ok: true,
          data: {
            answer:
              outcome === 'success'
                ? 'Offline title'
                : 'Unable to synthesize an answer. Please retry.',
          },
        });
        expect(legacyComplete).not.toHaveBeenCalled();
        close.mockClear();

        run.mockImplementationOnce(async function* () {
          yield { type: 'item.completed', item: { kind: 'assistant_text', text: 'Retry title' } };
        });
        expect(
          await input.conversationTitleGenerator!('owner', { content: 'Retry', automatic: true }),
        ).toBe('Retry title');
        expect(close).toHaveBeenCalledTimes(1);
        const repository = new PowerSyncAIConversationRepository(diskDb);
        const conversation = AIConversation.create({ identityId: 'owner', name: 'Quick chat' });
        await repository.save(conversation);
        const instance = actual.createAIModule({ ...input, conversationRepository: repository });
        const update = {
          execute: (
            identityId: string,
            id: string,
            request: Parameters<UpdateConversationUseCase['execute']>[2],
          ) =>
            instance.assistantConversation.updateConversation(id, request, { identityId } as never),
        };
        run.mockImplementationOnce(async function* () {
          if (outcome !== 'success') throw new Error('interrupted offline execution');
          yield {
            type: 'item.completed',
            item: { kind: 'assistant_text', text: 'Persisted title' },
          };
        });
        const id = String(conversation.id);
        const response = await update.execute('owner', id, {
          generateTitle: { content: 'Fallback topic', automatic: true, agentInstanceId: 'offline' },
        });
        const title = outcome === 'success' ? 'Persisted title' : 'Fallback topic';
        expect(response).toMatchObject({
          ok: true,
          data: {
            name: title,
            version: 2,
            titleGenerationOutcome: outcome === 'success' ? 'model' : 'fallback',
          },
        });
        expect((await repository.findByIdForIdentity('owner', id))?.name).toBe(title);
        // Close the SQLite handle: recovery must read disk, not retained aggregates.
        sql.close();
        sql = new DatabaseSync(filename);
        const reopened = new PowerSyncAIConversationRepository(diskDb);
        expect((await reopened.findByIdForIdentity('owner', id))?.name).toBe(title);
        const resumed = new UpdateConversationUseCase(reopened, input.conversationTitleGenerator);
        run.mockClear();
        expect(
          await resumed.execute('owner', id, {
            expectedVersion: 1,
            generateTitle: { content: 'Duplicate', automatic: true, agentInstanceId: 'offline' },
          }),
        ).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
        expect(run).not.toHaveBeenCalled();
        expect((await reopened.findByIdForIdentity('owner', id))?.version).toBe(2);

        run.mockImplementationOnce(async function* () {
          yield {
            type: 'item.completed',
            item: { kind: 'assistant_text', text: 'Recovered title' },
          };
        });
        expect(
          await resumed.execute('owner', id, {
            expectedVersion: 2,
            generateTitle: { content: 'Retry', automatic: false, agentInstanceId: 'offline' },
          }),
        ).toMatchObject({ ok: true, data: { name: 'Recovered title', version: 3 } });
        sql.close();
        sql = new DatabaseSync(filename);
        expect(
          (await new PowerSyncAIConversationRepository(diskDb).findByIdForIdentity('owner', id))
            ?.name,
        ).toBe('Recovered title');
      } finally {
        sql.close();
        rmSync(directory, { recursive: true, force: true });
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    },
  );

  it('does not compose any retired Python/AgentHost/checkpoint service port', () => {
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
