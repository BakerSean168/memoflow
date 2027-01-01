/**
 * Local Agent settings client factory (#1993).
 *
 * `app-vue` is the shared renderer layer that already depends on
 * `@memoflow/ai-client`; desktop and web hosts obtain the Apps & Permissions
 * settings client through this module instead of depending on ai-client
 * directly.
 */
import type { App } from 'vue';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { createLocalAgentIpcClient, type LocalAgentClient } from '@memoflow/ai-client';
import { AI_LOCAL_AGENT_KEY } from './keys';

export { createLocalAgentIpcClient };

/**
 * Provide the trusted Profile access-settings client into the renderer's
 * Vue tree. Desktop calls this from its IPC composition root so
 * `apps/desktop/src/renderer/platform/di-app.ts` never re-introduces the
 * retired legacy local-agent chat client identifier (#1771/#1993).
 */
export function installLocalAgentSettings(app: App, ipc: IResultIpcClient): LocalAgentClient {
  const client = createLocalAgentIpcClient(ipc);
  app.provide(AI_LOCAL_AGENT_KEY, client);
  return client;
}
