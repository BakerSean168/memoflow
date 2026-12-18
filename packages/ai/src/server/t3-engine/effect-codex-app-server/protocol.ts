/**
 * Ported from pingdotgg/t3code at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5:
 * packages/effect-codex-app-server/src/protocol.ts and
 * packages/effect-codex-app-server/src/_generated/schema.gen.ts.
 *
 * MemoFlow keeps Codex's native app-server JSON-RPC framing and item semantics
 * but does not embed the generated Effect Schema validators or Effect runtime.
 * The bounded Node stdio transport lives in
 * `packages/ai/src/server/t3-engine/native-rpc-transport.ts`.
 */
export const CODEX_APP_SERVER_METHODS = {
  initialize: 'initialize',
  initialized: 'initialized',
  accountRead: 'account/read',
  modelList: 'model/list',
  threadStart: 'thread/start',
  threadResume: 'thread/resume',
  turnStart: 'turn/start',
  turnInterrupt: 'turn/interrupt',
} as const;

export const CODEX_APP_SERVER_NOTIFICATIONS = {
  turnStarted: 'turn/started',
  turnCompleted: 'turn/completed',
  itemStarted: 'item/started',
  itemCompleted: 'item/completed',
  agentMessageDelta: 'item/agentMessage/delta',
  commandExecutionApproval: 'item/commandExecution/requestApproval',
} as const;

export interface CodexRpcFrame {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}
