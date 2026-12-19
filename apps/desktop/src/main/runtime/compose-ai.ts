/** Profile-owned knowledge, analytics, portability and plugin context. T3 owns Agent execution. */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  AIEvaluationReportFileAdapter,
  createAIModule,
  createAIPowerSyncRepositories,
  MarkdownContextService,
  type IAnalyticsReadPort,
  type IKnowledgeNotePersistencePort,
  type IKnowledgeSourcePort,
  type AIModuleInstance,
  type PlatformContextService,
} from '@memoflow/ai';
import { createAIElectronModule, type AIElectronModuleDef } from '@memoflow/ai/electron';

export interface ComposeAIElectronDependencies {
  readonly contextRoot?: string;
  readonly db: IElectronDatabase;
  readonly knowledgeNotePersistence: IKnowledgeNotePersistencePort;
  readonly knowledgeSourcePort: IKnowledgeSourcePort;
  readonly analyticsReadPort: IAnalyticsReadPort;
}

export interface ComposedAIElectron {
  readonly module: AIElectronModuleDef;
  readonly releaseVaultIndex: (owner: string, bindingId: string) => Promise<void>;
  readonly portableCapability: AIModuleInstance['portableCapability'];
  readonly contextService?: PlatformContextService;
}

export function composeAI(dependencies: ComposeAIElectronDependencies): ComposedAIElectron {
  const {
    conversationRepository,
    providerConfigRepository,
    providerSecretVault,
    knowledgeIndexRepository,
    executionRecordPort,
  } = createAIPowerSyncRepositories(dependencies.db);
  const instance = createAIModule({
    conversationRepository,
    providerConfigRepository,
    providerSecretVault,
    knowledgeIndexRepository,
    executionRecordPort,
    evaluationReportPort: new AIEvaluationReportFileAdapter(),
    knowledgeNotePersistence: dependencies.knowledgeNotePersistence,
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
    portableCapability: instance.portableCapability,
    releaseVaultIndex: (owner, bindingId) =>
      knowledgeIndexRepository.removeByBinding(owner, bindingId),
    ...(contextService ? { contextService } : {}),
  };
}
