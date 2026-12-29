/** Profile-owned analytics and plugin context. T3 owns Agent execution. */
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type {
  AIEvaluationOperationsPort,
  AIModuleInstance,
  IAnalyticsReadPort,
  PlatformContextService,
} from '@memoflow/ai';
import { createAIElectronModule, type AIElectronModuleDef } from '@memoflow/ai/electron';
import { createLazyMethodProxy, createLazyResource } from './lazy-resource';
import type { LoadedAIService } from './compose-ai-service';

export interface ComposeAIElectronDependencies {
  readonly contextRoot?: string;
  readonly db: IElectronDatabase;
  readonly analyticsReadPort: IAnalyticsReadPort;
  /** Startup diagnostics hook fired when the deferred AI service is first used. */
  readonly onFirstUse?: (info: { readonly name: string; readonly durationMs: number }) => void;
}

export interface ComposedAIElectron {
  readonly module: AIElectronModuleDef;
  readonly contextService?: PlatformContextService;
}

export function composeAI(dependencies: ComposeAIElectronDependencies): ComposedAIElectron {
  const { contextRoot, db, analyticsReadPort } = dependencies;
  const lazy = createLazyResource<LoadedAIService>({
    name: 'ai-analysis',
    create: async () => {
      const { createDesktopAIService } = await import('./compose-ai-service');
      return createDesktopAIService({ contextRoot, db, analyticsReadPort });
    },
    dispose: async ({ instance, contextService }) => {
      try {
        await instance.dispose();
      } finally {
        await contextService?.close();
      }
    },
    ...(dependencies.onFirstUse ? { onFirstUse: dependencies.onFirstUse } : {}),
  });

  // Analytics/evaluation IPC stays registered eagerly as thin lazy proxies;
  // the heavy AI package and its repositories are loaded on first use.
  const lazyInstance: Pick<AIModuleInstance, 'evaluationOperations' | 'start' | 'dispose'> = {
    evaluationOperations: createLazyMethodProxy<AIEvaluationOperationsPort>(() =>
      lazy.ensure().then((ready) => ready.instance.evaluationOperations),
    ),
    start: () => undefined,
    dispose: () => lazy.dispose(),
  };
  const module = createAIElectronModule({ instance: lazyInstance });
  const contextService = contextRoot
    ? createLazyMethodProxy<PlatformContextService>(() =>
        lazy.ensure().then((ready) => {
          if (!ready.contextService) throw new Error('AI context service is unavailable');
          return ready.contextService;
        }),
      )
    : undefined;
  return {
    module,
    ...(contextService ? { contextService } : {}),
  };
}
