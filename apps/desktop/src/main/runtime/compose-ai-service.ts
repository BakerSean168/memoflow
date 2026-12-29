import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  AIEvaluationReportFileAdapter,
  MarkdownContextService,
  createAIBusinessModule,
  createAIBusinessRepositories,
  type AIModuleInstance,
  type IAnalyticsReadPort,
  type PlatformContextService,
} from '@memoflow/ai';

export type LoadedContextService = PlatformContextService & { close(): Promise<void> | void };

export type LoadedAIService = {
  readonly instance: Pick<AIModuleInstance, 'evaluationOperations' | 'start' | 'dispose'>;
  readonly contextService?: LoadedContextService;
};

export interface CreateDesktopAIServiceDependencies {
  readonly contextRoot?: string;
  readonly db: IElectronDatabase;
  readonly analyticsReadPort: IAnalyticsReadPort;
}

export async function createDesktopAIService(
  dependencies: CreateDesktopAIServiceDependencies,
): Promise<LoadedAIService> {
  const { contextRoot, db, analyticsReadPort } = dependencies;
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
}
