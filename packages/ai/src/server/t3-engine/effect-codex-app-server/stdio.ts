/**
 * Ported from pingdotgg/t3code at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5:
 * packages/effect-codex-app-server/src/_internal/stdio.ts.
 *
 * The upstream Effect Queue/Stdio framing is replaced by MemoFlow's bounded
 * Node JSON-lines transport (`native-rpc-transport.ts`), which enforces frame
 * byte caps and drains provider stderr without exposing diagnostics.
 */
import { NativeRpcTransport, type NativeProcessOptions } from '../native-rpc-transport';

export function createCodexAppServerTransport(options: NativeProcessOptions): NativeRpcTransport {
  return new NativeRpcTransport({ protocol: 'codex', ...options });
}
