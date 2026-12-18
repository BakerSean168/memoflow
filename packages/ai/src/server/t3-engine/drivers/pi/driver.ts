// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import type {
  LocalAgentConnection,
  LocalAgentRequestResponse,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../../native-events';
import { formatNativeAdditionalContext } from '../../native-context';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import { probeNativeVersion } from '../../native-executable';
import { PiTurnAdapter } from './adapter';
import { findPiModel, piModelCatalog } from './model-capabilities';
import { PiRpcSession, type PiTransportFactory } from './rpc';

/**
 * Port of T3 `packages/provider-pi/src/server/driver.ts` for the MemoFlow
 * provider boundary.
 *
 * Preserved: `--mode rpc` with extensions disabled, temporary session
 * extension, `get_state`/`get_available_models`/`set_model`/`prompt`, native
 * JSONL session identity, abort, and cleanup of the temporary extension.
 * Excluded: T3 provider snapshots/usage/maintenance and its own orchestration
 * DB; MemoFlow's registry and bridge remain authoritative.
 */

export const PI_DRIVER_KIND = 'pi' as const;

export const piProviderMetadata = {
  kind: PI_DRIVER_KIND,
  displayName: 'Pi',
  transport: 'native-rpc' as const,
  supportsResume: true,
  supportsImages: true,
};

/** Pi owns its JSONL sessions and inference; MemoFlow owns only this process and grant. */
export class PiDriver {
  private readonly rpc: PiRpcSession;
  private readonly adapter = new PiTurnAdapter();
  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    makeTransport?: PiTransportFactory,
  ) {
    this.rpc = new PiRpcSession(connection, cwd, makeTransport);
  }

  private handlers() {
    return {
      onFailure: (error: LocalAgentError) => this.adapter.queue.fail(error),
      onNotification: (type: string, value: unknown) => {
        try {
          this.adapter.notification(type, value, this.rpc);
        } catch {
          this.adapter.queue.fail(new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'));
        }
      },
    };
  }

  async probe(): Promise<LocalAgentStatus> {
    try {
      const { models } = await this.rpc.connect(undefined, this.handlers());
      const version = models.length
        ? await probeNativeVersion(this.connection, this.cwd)
        : undefined;
      return models.length
        ? {
            status: 'ready',
            ...(version ? { version } : {}),
            models: piModelCatalog(models),
          }
        : {
            status: 'unavailable',
            message: new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
          };
    } catch (error) {
      const failure =
        error instanceof LocalAgentError ? error : new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      return {
        status:
          failure.code === 'LOCAL_AGENT_NOT_INSTALLED'
            ? 'not_installed'
            : failure.code === 'LOCAL_AGENT_LOGIN_REQUIRED'
              ? 'login_required'
              : 'unavailable',
        message: failure.message,
      };
    } finally {
      await this.close();
    }
  }

  async *run(input: NativeAgentRunInput): AsyncGenerator<NativeAgentEvent> {
    const cancel = () => this.cancel();
    input.signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (input.signal?.aborted) {
        yield { type: 'cancelled' };
        return;
      }
      const { state, models, fingerprint } = await this.rpc.connect(input, this.handlers());
      const model = findPiModel(models, input.modelId);
      if (!model) throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
      await this.rpc.request('set_model', { provider: model.provider, modelId: model.id });
      yield { type: 'session', nativeSessionId: state.sessionId, accountFingerprint: fingerprint };
      if (this.adapter.isCancelled) {
        yield { type: 'cancelled' };
        return;
      }
      if (input.beforePrompt) await input.beforePrompt();
      const contextText = formatNativeAdditionalContext(input.additionalContext);
      const response = z.object({ disposition: z.string().optional() }).parse(
        await this.rpc.request('prompt', {
          message: contextText ? `${contextText}\n\n${input.content}` : input.content,
          ...(input.attachments?.some((attachment) => attachment.image)
            ? {
                images: input.attachments.flatMap((attachment) =>
                  attachment.image
                    ? [
                        {
                          type: 'image',
                          data: attachment.image.data,
                          mimeType: attachment.image.mediaType,
                        },
                      ]
                    : [],
                ),
              }
            : {}),
        }),
      );
      if (response.disposition === 'handled')
        throw new LocalAgentError('LOCAL_AGENT_UNSUPPORTED_INPUT');
      yield* this.adapter.queue;
    } catch (error) {
      if (this.adapter.isCancelled || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? error
          : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    } finally {
      input.signal?.removeEventListener('abort', cancel);
      await this.close();
    }
  }

  respond(id: string, response: LocalAgentRequestResponse['response']): boolean {
    return this.adapter.respond(id, response, this.rpc);
  }

  cancel() {
    this.adapter.cancel();
    void Promise.resolve(this.rpc.request('abort', {})).catch(() => undefined);
    void this.close();
  }

  async close() {
    this.adapter.close();
    await this.rpc.close();
  }
}

/** Provider factory: the runtime's Pi branch delegates here. */
export function createPiDriver(
  connection: LocalAgentConnection,
  cwd: string,
  makeTransport?: PiTransportFactory,
): PiDriver {
  return new PiDriver(connection, cwd, makeTransport);
}
