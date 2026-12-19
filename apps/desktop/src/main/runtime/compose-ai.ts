/** Profile-owned knowledge, analytics and plugin context. T3 owns Agent execution. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  AIEvaluationReportFileAdapter,
  createAIBusinessModule,
  createAIBusinessRepositories,
  MarkdownContextService,
  type IAnalyticsReadPort,
  type IKnowledgeSourcePort,
  type PlatformContextService,
} from '@memoflow/ai';
import { createAIElectronModule, type AIElectronModuleDef } from '@memoflow/ai/electron';

export interface ComposeAIElectronDependencies {
  readonly contextRoot?: string;
  readonly db: IElectronDatabase;
  readonly knowledgeSourcePort: IKnowledgeSourcePort;
  readonly analyticsReadPort: IAnalyticsReadPort;
}

export interface ComposedAIElectron {
  readonly module: AIElectronModuleDef;
  readonly releaseVaultIndex: (owner: string, bindingId: string) => Promise<void>;
  readonly contextService?: PlatformContextService;
}

export function composeAI(dependencies: ComposeAIElectronDependencies): ComposedAIElectron {
  const {
    providerConfigRepository,
    providerSecretVault,
    knowledgeIndexRepository,
    executionRecordPort,
  } = createAIBusinessRepositories(dependencies.db);
  const instance = createAIBusinessModule({
    providerConfigRepository,
    providerSecretVault,
    knowledgeIndexRepository,
    executionRecordPort,
    evaluationReportPort: new AIEvaluationReportFileAdapter(),
    knowledgeSourcePort: dependencies.knowledgeSourcePort,
    analyticsReadPort: dependencies.analyticsReadPort,
  });
  const contextService = dependencies.contextRoot
    ? new MarkdownContextService(
        dependencies.contextRoot,
        pathToFileURL(join(dependencies.contextRoot, 'context-index.db')).href,
      )
    : undefined;
  // Keep the Profile's context index in the same teardown path as the module,
  // including rollback when a later IPC registration fails.
  const module = createAIElectronModule({
    instance: {
      knowledge: instance.knowledge,
      evaluationOperations: instance.evaluationOperations,
      start: () => instance.start(),
      async dispose() {
        try {
          await instance.dispose();
        } finally {
          await contextService?.close();
        }
      },
    },
  });
  return {
    module,
    releaseVaultIndex: (owner, bindingId) =>
      knowledgeIndexRepository.removeByBinding(owner, bindingId),
    ...(contextService ? { contextService } : {}),
  };
}
