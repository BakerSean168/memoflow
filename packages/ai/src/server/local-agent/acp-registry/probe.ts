import { RequestError } from '@agentclientprotocol/sdk';
import type { LocalAgentConnection, LocalAgentStatus } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { AcpSessionRuntime, type AcpStreamOpener } from '../acp/session-runtime';

/**
 * Port of T3 `provider-acp-registry/src/server/probe.ts`.
 *
 * Probe is a handshake plus session setup: it reads the negotiated model catalog
 * and never sends an inference prompt. The session is closed before returning,
 * so a catalog refresh cannot start a turn or spend tokens.
 *
 * ACP error code -32000 is `auth_required`; it becomes `login_required` and the
 * user must run the Agent's own login command. The probe never attempts an
 * interactive authentication of its own.
 */
export async function probeAcpProvider(
  connection: LocalAgentConnection,
  cwd: string,
  openStream?: AcpStreamOpener,
  args: readonly string[] = [],
  env?: Readonly<Record<string, string>>,
): Promise<LocalAgentStatus> {
  const runtime = new AcpSessionRuntime({
    connection,
    cwd,
    emit: () => undefined,
    args,
    ...(env ? { env } : {}),
    ...(openStream ? { openStream } : {}),
  });
  try {
    await runtime.connect();
    const info = await runtime.openSession({ modelId: '', content: '' });
    if (info.config.models.length === 0)
      return {
        status: 'unavailable',
        message: new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
      };
    return {
      status: 'ready',
      models: info.config.models,
      ...(info.version ? { version: info.version } : {}),
    };
  } catch (error) {
    if (error instanceof LocalAgentError) {
      return {
        status:
          error.code === 'LOCAL_AGENT_NOT_INSTALLED'
            ? 'not_installed'
            : error.code === 'LOCAL_AGENT_LOGIN_REQUIRED'
              ? 'login_required'
              : 'unavailable',
        message: error.message.slice(0, 500),
      };
    }
    if (error instanceof RequestError && error.code === -32000)
      return {
        status: 'login_required',
        message: new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED', connection.driver).message,
      };
    return {
      status: 'unavailable',
      message: new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
    };
  } finally {
    await runtime.close();
  }
}
