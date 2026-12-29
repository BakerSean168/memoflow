import { beforeEach, describe, expect, it, vi } from 'vitest';
import { composeAI } from './compose-ai';

const mocks = vi.hoisted(() => {
  const closeContext = vi.fn(async () => {});
  const listContext = vi.fn(async () => []);
  const createAIBusinessRepositories = vi.fn();
  const createAIBusinessModule = vi.fn();
  const markdownContextCtor = vi.fn(function MockContext() {
    return { close: closeContext, list: listContext };
  });
  const createAIElectronModule = vi.fn(
    ({ instance }: { instance: { start(): unknown; dispose(): unknown } }) => ({
      name: 'AI',
      register: async () => {
        await instance.start();
      },
      destroy: async () => {
        await instance.dispose();
      },
    }),
  );
  return {
    closeContext,
    listContext,
    createAIBusinessRepositories,
    createAIBusinessModule,
    markdownContextCtor,
    createAIElectronModule,
  };
});

vi.mock('@memoflow/ai', () => ({
  AIEvaluationReportFileAdapter: class {},
  createAIBusinessModule: mocks.createAIBusinessModule,
  createAIBusinessRepositories: mocks.createAIBusinessRepositories,
  MarkdownContextService: mocks.markdownContextCtor,
}));
vi.mock('@memoflow/ai/electron', () => ({
  createAIElectronModule: mocks.createAIElectronModule,
}));

const repositories = {
  providerConfigRepository: {},
  providerSecretVault: {},
  executionRecordPort: {},
};

function createInstance() {
  const queryAnalytics = vi.fn(async () => ({ ok: true, data: { queries: [] } }));
  const getEvaluationOverview = vi.fn(async () => ({ ok: true, data: { providers: [] } }));
  const start = vi.fn();
  const dispose = vi.fn(async () => {});
  return {
    evaluationOperations: { queryAnalytics, getEvaluationOverview },
    start,
    dispose,
  };
}

function lastInstance() {
  const call = mocks.createAIElectronModule.mock.calls.at(-1);
  return call?.[0].instance as {
    evaluationOperations: {
      queryAnalytics(...args: unknown[]): Promise<unknown>;
      getEvaluationOverview(...args: unknown[]): Promise<unknown>;
    };
    start(): unknown;
    dispose(): Promise<void>;
  };
}

const dependencies = {
  db: { tag: 'db' } as never,
  analyticsReadPort: { tag: 'analytics' } as never,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createAIBusinessRepositories.mockReset();
  mocks.createAIBusinessModule.mockReset();
  mocks.createAIBusinessRepositories.mockReturnValue(repositories as never);
  mocks.createAIBusinessModule.mockImplementation(() => createInstance() as never);
});

describe('Desktop AI composition', () => {
  it('keeps AI loading and construction deferred until first analytics use', async () => {
    const result = composeAI(dependencies);
    const context = {} as never;
    await result.module.register(context);

    expect(mocks.createAIBusinessRepositories).not.toHaveBeenCalled();
    expect(mocks.createAIBusinessModule).not.toHaveBeenCalled();
    expect(mocks.markdownContextCtor).not.toHaveBeenCalled();
    expect(result).not.toHaveProperty('portableCapability');

    const instance = lastInstance();
    const first = (await instance.evaluationOperations.getEvaluationOverview({})) as {
      ok: boolean;
    };
    expect(first.ok).toBe(true);
    expect(mocks.createAIBusinessRepositories).toHaveBeenCalledExactlyOnceWith(dependencies.db);
    expect(mocks.createAIBusinessModule).toHaveBeenCalledExactlyOnceWith({
      ...repositories,
      evaluationReportPort: expect.anything(),
      analyticsReadPort: dependencies.analyticsReadPort,
    });
    expect(mocks.createAIElectronModule).toHaveBeenCalledExactlyOnceWith({
      instance: expect.objectContaining({
        evaluationOperations: expect.any(Object),
        start: expect.any(Function),
        dispose: expect.any(Function),
      }),
    });
    const created = mocks.createAIBusinessModule.mock.results[0]!.value as ReturnType<
      typeof createInstance
    >;
    expect(created.start).toHaveBeenCalledOnce();

    // A second call reuses the same initialized service.
    await instance.evaluationOperations.queryAnalytics({}, {});
    expect(mocks.createAIBusinessRepositories).toHaveBeenCalledTimes(1);
    expect(created.evaluationOperations.queryAnalytics).toHaveBeenCalledOnce();
    expect(created.evaluationOperations.getEvaluationOverview).toHaveBeenCalledOnce();
  });

  it('lazily wires the shared plugin context and closes it on destroy', async () => {
    const result = composeAI({ ...dependencies, contextRoot: '/isolated/context' });
    expect(result.contextService).toBeDefined();
    expect(mocks.markdownContextCtor).not.toHaveBeenCalled();

    await result.contextService!.list({ datasetId: 'd' } as never);
    expect(mocks.createAIBusinessRepositories).toHaveBeenCalledOnce();
    expect(mocks.markdownContextCtor).toHaveBeenCalledWith(
      '/isolated/context',
      expect.stringMatching(/context-index[.]db$/),
    );
    expect(mocks.listContext).toHaveBeenCalledOnce();

    await result.module.destroy?.();
    expect(mocks.closeContext).toHaveBeenCalledOnce();
  });

  it('closes the shared plugin context even when service disposal fails', async () => {
    const result = composeAI({ ...dependencies, contextRoot: '/isolated/context' });
    await result.contextService!.list({ datasetId: 'd' } as never);
    const created = mocks.createAIBusinessModule.mock.results[0]!.value as ReturnType<
      typeof createInstance
    >;
    created.dispose.mockRejectedValueOnce(new Error('dispose failed'));
    await expect(result.module.destroy?.()).rejects.toThrow('dispose failed');
    expect(mocks.closeContext).toHaveBeenCalledOnce();
  });

  it('initializes once for concurrent first use and retries after a failed initialization', async () => {
    const result = composeAI(dependencies);
    await result.module.register({} as never);
    const instance = lastInstance();

    mocks.createAIBusinessRepositories.mockImplementationOnce(() => {
      throw new Error('temporary initialization failure');
    });
    await expect(instance.evaluationOperations.getEvaluationOverview({})).rejects.toThrow(
      'temporary initialization failure',
    );

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.createAIBusinessModule.mockImplementationOnce(() => {
      const pendingInstance = createInstance();
      pendingInstance.start.mockImplementationOnce(() => gate);
      return pendingInstance as never;
    });
    const pending = Promise.all([
      instance.evaluationOperations.getEvaluationOverview({}),
      instance.evaluationOperations.queryAnalytics({}, {}),
    ]);
    release();
    const [one, two] = await pending;
    expect(one).toBeDefined();
    expect(two).toBeDefined();
    expect(mocks.createAIBusinessRepositories).toHaveBeenCalledTimes(2);
    expect(mocks.createAIBusinessModule).toHaveBeenCalledOnce();
  });

  it('releases a Profile on switch during initialization and gives the next open a fresh instance', async () => {
    let release!: () => void;
    let createdStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      createdStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.createAIBusinessModule.mockImplementationOnce(() => {
      const pendingInstance = createInstance();
      pendingInstance.start.mockImplementationOnce(() => {
        createdStarted();
        return gate;
      });
      return pendingInstance as never;
    });
    const first = composeAI(dependencies);
    await first.module.register({} as never);
    const firstAccess = lastInstance().evaluationOperations.getEvaluationOverview({});
    const firstExpectation = expect(firstAccess).rejects.toThrow(/released/);
    await started;
    const destroying = first.module.destroy?.();
    release();
    await firstExpectation;
    await destroying;

    expect(mocks.createAIBusinessModule).toHaveBeenCalledOnce();
    const staleInstance = mocks.createAIBusinessModule.mock.results[0]!.value as ReturnType<
      typeof createInstance
    >;
    expect(staleInstance.dispose).toHaveBeenCalledOnce();

    // A second Profile open gets a fresh module/resource and its own instance.
    const second = composeAI(dependencies);
    await second.module.register({} as never);
    await lastInstance().evaluationOperations.getEvaluationOverview({});
    expect(mocks.createAIBusinessModule).toHaveBeenCalledTimes(2);
    const freshInstance = mocks.createAIBusinessModule.mock.results[1]!.value as ReturnType<
      typeof createInstance
    >;
    expect(freshInstance).not.toBe(staleInstance);
    expect(freshInstance.start).toHaveBeenCalledOnce();
    expect(staleInstance.dispose).toHaveBeenCalledOnce();
    await second.module.destroy?.();
    expect(freshInstance.dispose).toHaveBeenCalledOnce();

    // Released module handles cannot be reused after exit.
    await expect(lastInstance().evaluationOperations.getEvaluationOverview({})).rejects.toThrow(
      /released/,
    );
  });
});
