/**
 * Minimal browser-side entry for the pinned T3 Code client runtime used by the
 * MemoFlow mobile shell (issue #1690 C-a-1).
 *
 * It re-exports only the client contracts, reducers and connection factory the
 * mobile transport needs, plus `makeNativeWebSocketLayer` so a WebView
 * transport can be injected through the upstream `Socket.WebSocketConstructor`
 * service without touching `window.WebSocket`. No server code or full upstream
 * Web UI is part of this entry.
 *
 * Imports point at the pinned submodule sources directly. Bundling still needs
 * the pinned client's npm graph installed in the T3 checkout (effect 4,
 * gt-i18n, ...); see `build-mobile-client.mjs` for the version checks and
 * `dist/t3-tools` toolchain guard.
 */
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import * as Socket from 'effect/socket/Socket';
import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
} from '../../../vendor/t3code/packages/contracts/src/index.ts';
import { appendOrchestrationProtocol } from '../../../vendor/t3code/packages/client-runtime/src/connection/compatibility.ts';
import { PrimaryConnectionTarget } from '../../../vendor/t3code/packages/client-runtime/src/connection/model.ts';
import { layerRemoteHttpClient } from '../../../vendor/t3code/packages/client-runtime/src/rpc/http.ts';
import * as RpcSession from '../../../vendor/t3code/packages/client-runtime/src/rpc/session.ts';
import { applyServerConfigProjection } from '../../../vendor/t3code/packages/client-runtime/src/state/serverConfigProjection.ts';
import { applyShellStreamEvent } from '../../../vendor/t3code/packages/client-runtime/src/state/shellReducer.ts';
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from '../../../vendor/t3code/packages/client-runtime/src/state/threadStream.ts';
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
} from '../../../vendor/t3code/packages/client-runtime/src/state/threadWorkflows.ts';
import { derivePendingThreadRequests } from '../../../vendor/t3code/packages/client-runtime/src/state/threadRequests.ts';

export { Effect, Layer, Schema, Stream, Socket };

export const clientContracts = {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
};

export const clientConnection = {
  PrimaryConnectionTarget,
  appendOrchestrationProtocol,
  layerRemoteHttpClient,
  RpcSession,
};

export const clientReducers = {
  applyServerConfigProjection,
  applyShellStreamEvent,
  applyThreadStreamItem,
  initialThreadStreamState,
  deriveThreadQueueWorkflowState,
  derivePendingRunOrder: queuedRunMoves,
  derivePendingThreadRequests,
};

/**
 * Provide the pinned client runtime's RPC session layer with the supplied
 * WebSocket constructor (`Socket.WebSocketConstructor`). The caller owns the
 * returned Layer; no global `WebSocket` is replaced.
 */
export function makeNativeWebSocketLayer(webSocketConstructor) {
  return Layer.succeed(Socket.WebSocketConstructor, webSocketConstructor);
}
