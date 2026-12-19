/** Profile-scoped business IPC. T3 owns conversation, provider and tool transport. */
import { ipcMain } from 'electron';
import type { IElectronModuleContext } from '@memoflow/desktop-contracts';
import type { AITransportModuleInstance } from '../server/infrastructure';
import { createLogger } from '@memoflow/utils/logger';
import { registerKnowledgeAnalyticsHandlers } from './handlers/knowledge-analytics';

const logger = createLogger('AIElectron');

export interface AIElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void> | void;
  destroy?(): Promise<void> | void;
}

export interface AIElectronModuleOptions {
  readonly instance: Pick<
    AITransportModuleInstance,
    'knowledge' | 'evaluationOperations' | 'start' | 'dispose'
  >;
}

export function createAIElectronModule(options: AIElectronModuleOptions): AIElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createAIElectronModule requires options.instance');
  }
  const aiModule = options.instance;
  const installed: string[] = [];
  let state: 'created' | 'registered' | 'disposed' = 'created';

  async function destroy(): Promise<void> {
    if (state === 'disposed') return;
    state = 'disposed';
    for (const channel of installed.splice(0).reverse()) ipcMain.removeHandler(channel);
    await aiModule.dispose();
  }

  return {
    name: 'AI',
    async register(ctx: IElectronModuleContext): Promise<void> {
      if (state !== 'created') {
        throw new Error('AIElectronModule may only register once');
      }
      state = 'registered';
      try {
        registerKnowledgeAnalyticsHandlers(ctx, { instance: aiModule, installed });
        await aiModule.start();
      } catch (error) {
        try {
          await destroy();
        } catch (disposeError) {
          logger.error('AIElectron: failed to roll back registration', disposeError);
        }
        throw error;
      }
    },
    destroy,
  };
}
