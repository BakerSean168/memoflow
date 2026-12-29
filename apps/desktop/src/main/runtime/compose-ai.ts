/** Profile-owned analytics and plugin context. T3 owns Agent execution. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type {
  AIEvaluationOperationsPort,
  AIModuleInstance,
  IAnalyticsReadPort,
  PlatformContextService,
} from '@memoflow/ai';
import { createAIElectronModule, type AIElectronModuleDef } from '@memoflow/ai/electron';
import { createLazyMethodProxy, createLazyResource } from './lazy-resource';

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

type LoadedContextService = PlatformContextService & { close(): Promise<void> | void };

type LoadedAIService = {
  readonly instance: Pick<AIModuleInstance, 'evaluationOperations' | 'start' | 'dispose'>;
  readonly contextService?: LoadedContextService;
};

export function composeAI(dependencies: ComposeAIElectronDependencies): ComposedAIElectron {
  const { contextRoot, db, analyticsReadPort } = dependencies;
  const lazy = createLazyResource<LoadedAIService>({
    name: 'ai-analysis',
    create: async () => {
      const {
        AIEvaluationReportFileAdapter,
        MarkdownContextService,
        createAIBusinessModule,
        createAIBusinessRepositories,
      } = await import('@memoflow/ai');
      const { providerConfigRepository, providerSecretVault, executionRecordPort } =
        createAIBusinessRepositories(db);
      const instance = createAIBusinessModule({
        providerConfigRepository,
        providerSecretVault,
        executionRecordPort,
        evaluationReportPort: new AIEvaluationReportFileAdapter(),
        analyticsReadPort,
      });
      const contextService = contextRoot
        ? new MarkdownContextService(
            contextRoot,
            pathToFileURL(join(contextRoot, 'context-index.db')).href,
          )
        : undefined;
      try {
        await instance.start();
      } catch (error) {
        try {
          await instance.dispose();
        } catch {
          /* best-effort rollback; the original start failure wins */
        }
        try {
          await contextService?.close();
        } catch {
          /* best-effort rollback; the original start failure wins */
        }
        throw error;
      }
      return {
        instance,
        ...(contextService ? { contextService } : {}),
      };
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
