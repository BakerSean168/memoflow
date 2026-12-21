import { ipcMain } from 'electron';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { createAuthenticatedIpcWrapper } from '@memoflow/host-runtime/electron-ipc';
import type { AITransportModuleInstance } from '../../server/infrastructure';
const withAuthenticatedValue = createAuthenticatedIpcWrapper({
  unexpectedErrorCode: 'INTERNAL_ERROR',
  unexpectedErrorMessage: 'AI operation failed',
});

/**
 * analytics/evaluation channels.
 * analytics/evaluation 通道。
 */
export function registerAnalyticsHandlers(
  ctx: IElectronModuleContext,
  deps: {
    readonly instance: Pick<AITransportModuleInstance, 'evaluationOperations'>;
    readonly installed: string[];
  },
): void {
  const { instance: aiModule, installed } = deps;
  const { evaluationOperations } = aiModule;

  // -- Evaluation & Operations --
  ipcMain.handle(AIChannels.ANALYTICS_QUERY, async (_, dto) =>
    withAuthenticatedValue(ctx, async (requestContext) =>
      evaluationOperations.queryAnalytics(dto, requestContext),
    ),
  );
  installed.push(AIChannels.ANALYTICS_QUERY);
  ipcMain.handle(AIChannels.EVALUATION_OVERVIEW_GET, async (_, dto) =>
    withAuthenticatedValue(ctx, async () => evaluationOperations.getEvaluationOverview(dto ?? {})),
  );
  installed.push(AIChannels.EVALUATION_OVERVIEW_GET);
}
