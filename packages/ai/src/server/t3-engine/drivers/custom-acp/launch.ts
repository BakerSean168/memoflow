// Adapted from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream acpRegistry provider model recorded in THIRD_PARTY_NOTICES.md.
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import type { AcpRegistryDriverLaunch } from '../../provider-acp-registry/driver';

/**
 * Launch configuration for a user-added ACP Agent (T3 `acpRegistry` driver).
 *
 * T3 stores a custom Agent as one `acpRegistry` provider instance whose config
 * carries the agent id, API type, base URL and write-only headers. MemoFlow keeps
 * the same split at its own boundary: the connection row owns the command, the
 * fixed ACP entry arguments and the *name* of the environment variable the
 * credential is injected as. The credential value itself lives only in
 * `IAIProviderSecretVault`; it is resolved at the spawn edge and never stored in
 * the connection record, a log line or a settings response.
 */
export type AcpCredentialResolver = (credentialRef: string) => Promise<string | null>;

export function customAcpLaunch(
  connection: LocalAgentConnection,
  resolveCredential?: AcpCredentialResolver,
): AcpRegistryDriverLaunch {
  if (connection.driver !== 'custom-acp') throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const launch = connection.acpLaunch;
  const credential = launch?.credential;
  return {
    args: launch?.args ?? [],
    // No flavor: a user-added Agent is generic stable ACP v1, exactly like the
    // validated Gemini/OpenCode/Goose entries without a provider-specific flavor.
    ...(credential
      ? {
          environment: async () => {
            if (!resolveCredential) throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
            const value = await resolveCredential(credential.credentialRef);
            // A missing or revoked handle is a login failure for this Agent; the
            // credential is never substituted with an empty or partial value.
            if (!value) throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
            return { [credential.envName]: value };
          },
        }
      : {}),
  };
}
