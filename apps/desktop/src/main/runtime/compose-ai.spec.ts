import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAIBusinessModule,
  createAIBusinessRepositories,
  MarkdownContextService,
} from '@memoflow/ai';
import { createAIElectronModule } from '@memoflow/ai/electron';
import { composeAI } from './compose-ai';

const closeContext = vi.hoisted(() => vi.fn(async () => {}));

// A legacy runtime, tool host or credential service import fails this fixture.
vi.mock('@memoflow/ai', () => ({
  AIEvaluationReportFileAdapter: class {},
  createAIBusinessModule: vi.fn(),
  createAIBusinessRepositories: vi.fn(),
  MarkdownContextService: vi.fn(function MockContext() {
    return { close: closeContext };
  }),
}));
vi.mock('@memoflow/ai/electron', () => ({ createAIElectronModule: vi.fn() }));

const dependencies = {
  db: { tag: 'db' } as never,
  analyticsReadPort: { tag: 'analytics' } as never,
};
const repositories = {
  providerConfigRepository: {},
  providerSecretVault: {},
  executionRecordPort: {},
};
const instance = {
  evaluationOperations: {},
  start: vi.fn(),
  dispose: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createAIBusinessRepositories).mockReturnValue(repositories as never);
  vi.mocked(createAIBusinessModule).mockReturnValue(instance as never);
  vi.mocked(createAIElectronModule).mockImplementation(({ instance: services }) => ({
    name: 'AI',
    register: services.start,
    destroy: services.dispose,
  }));
});

describe('Desktop AI composition', () => {
  it('retains analytics without legacy history or another Agent host', async () => {
    const result = composeAI(dependencies);
    await result.module.register({} as never);
    expect(createAIBusinessRepositories).toHaveBeenCalledExactlyOnceWith(dependencies.db);
    expect(createAIBusinessModule).toHaveBeenCalledExactlyOnceWith({
      ...repositories,
      evaluationReportPort: expect.anything(),
      analyticsReadPort: dependencies.analyticsReadPort,
    });
    expect(createAIElectronModule).toHaveBeenCalledExactlyOnceWith({
      instance: {
        evaluationOperations: instance.evaluationOperations,
        start: expect.any(Function),
        dispose: expect.any(Function),
      },
    });
    expect(instance.start).toHaveBeenCalledOnce();
    expect(result).not.toHaveProperty('portableCapability');
    expect(MarkdownContextService).not.toHaveBeenCalled();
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
