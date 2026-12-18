// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { LocalAgentError } from '../../../shared/local-agent-error';
import type { AcpRegistryFlavor } from './adapter';

/**
 * Port of T3 `provider-acp-registry/src/server/opencodeAcp.ts` at the stable v1
 * boundary.
 *
 * OpenCode exposes its models through a grouped `configOptions` select. A flat
 * `models` list would need the non-standard `session/set_model` method, which
 * stable v1 does not define. Rather than prompt with the default model while
 * claiming the requested one, the flavor refuses that session. OpenCode's
 * native HTTP surface is deliberately not imported in this slice.
 */
export const opencodeAcpFlavor: AcpRegistryFlavor = {
  afterSession(info) {
    if (info.config.selection !== 'config')
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
  },
};
