import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAIModule,
  createAIPowerSyncRepositories,
  MarkdownContextService,
} from '@memoflow/ai';
import { createAIElectronModule } from '@memoflow/ai/electron';
import { composeAI } from './compose-ai';

const closeContext = vi.hoisted(() => vi.fn(async () => {}));

// A legacy runtime, tool host or credential service import fails this fixture.
vi.mock('@memoflow/ai', () => ({
  AIEvaluationReportFileAdapter: class {},
  createAIModule: vi.fn(),
  createAIPowerSyncRepositories: vi.fn(),
  MarkdownContextService: vi.fn(function MockContext() {
    return { close: closeContext };
  }),
}));
vi.mock('@memoflow/ai/electron', () => ({ createAIElectronModule: vi.fn() }));

const dependencies = {
  db: { tag: 'db' } as never,
  knowledgeNotePersistence: { tag: 'knowledge-notes' } as never,
  knowledgeSourcePort: { tag: 'knowledge-source' } as never,
  analyticsReadPort: { tag: 'analytics' } as never,
};
const repositories = {
  conversationRepository: {},
  providerConfigRepository: {},
  providerSecretVault: {},
  knowledgeIndexRepository: { removeByBinding: vi.fn(async () => {}) },
  executionRecordPort: {},
};
const instance = {
  portableCapability: { key: 'ai-conversations', schemaVersion: 3 },
  knowledge: {},
  evaluationOperations: {},
  start: vi.fn(),
  dispose: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAIPowerSyncRepositories).mockReturnValue(repositories as never);
  vi.mocked(createAIModule).mockReturnValue(instance as never);
  vi.mocked(createAIElectronModule).mockImplementation(({ instance: services }) => ({
    name: 'AI',
    register: services.start,
    destroy: services.dispose,
  }));
});

describe('Desktop AI composition', () => {
  it('retains knowledge, analytics and portability without starting a second Agent or MCP host', async () => {
    const result = composeAI(dependencies);
    await result.module.register({} as never);
    expect(createAIPowerSyncRepositories).toHaveBeenCalledExactlyOnceWith(dependencies.db);
    expect(createAIModule).toHaveBeenCalledExactlyOnceWith({
      ...repositories,
      evaluationReportPort: expect.anything(),
      knowledgeNotePersistence: dependencies.knowledgeNotePersistence,
      knowledgeSourcePort: dependencies.knowledgeSourcePort,
      analyticsReadPort: dependencies.analyticsReadPort,
    });
    expect(createAIElectronModule).toHaveBeenCalledExactlyOnceWith({
      instance: {
        knowledge: instance.knowledge,
        evaluationOperations: instance.evaluationOperations,
        start: expect.any(Function),
        dispose: expect.any(Function),
      },
    });
    expect(instance.start).toHaveBeenCalledOnce();
    expect(result.portableCapability).toBe(instance.portableCapability);
    expect(MarkdownContextService).not.toHaveBeenCalled();
    await result.releaseVaultIndex('owner', 'vault');
    expect(repositories.knowledgeIndexRepository.removeByBinding).toHaveBeenCalledWith(
      'owner',
      'vault',
    );
    await result.module.destroy?.();
    expect(instance.dispose).toHaveBeenCalledOnce();
  });

  it('closes the shared plugin context even when service disposal fails', async () => {
    const result = composeAI({ ...dependencies, contextRoot: '/isolated/context' });
    expect(MarkdownContextService).toHaveBeenCalledWith(
      '/isolated/context',
      expect.stringMatching(/context-index[.]db$/),
    );
    instance.dispose.mockRejectedValueOnce(new Error('dispose failed'));
    await expect(result.module.destroy?.()).rejects.toThrow('dispose failed');
    expect(result.contextService).toMatchObject({ close: closeContext });
    expect(closeContext).toHaveBeenCalledOnce();
  });
});
