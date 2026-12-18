// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type * as schema from '@agentclientprotocol/sdk';
import { LocalAgentError } from '../../../shared/local-agent-error';

/**
 * Port of T3 `provider-acp/src/server/clientPolicy.ts` reduced to the first
 * release boundary: MemoFlow advertises no filesystem or terminal capability.
 *
 * The ACP client can answer permission and elicitation requests; it cannot read
 * files, write files or own terminals for an Agent. Those capabilities need a
 * dedicated security review before a provider may rely on them, so the only
 * truthful advertisement is `false`. Handlers for them are not registered, and
 * the SDK rejects the request instead of forwarding provider input to MemoFlow.
 */
export function acpClientCapabilities(): schema.ClientCapabilities {
  return {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  };
}

/** Fail closed for any client-side capability MemoFlow does not advertise. */
export function unsupportedClientRequest(): never {
  throw new LocalAgentError('LOCAL_AGENT_PERMISSION_DENIED');
}
