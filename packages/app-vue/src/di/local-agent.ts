/**
 * Local Agent settings client factory (#1993).
 *
 * `app-vue` is the shared renderer layer that already depends on
 * `@memoflow/ai-client`; desktop and web hosts obtain the Apps & Permissions
 * settings client through this module instead of depending on ai-client
 * directly.
 */
export { createLocalAgentIpcClient } from '@memoflow/ai-client';
