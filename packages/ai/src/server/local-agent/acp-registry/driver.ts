import type {
  LocalAgentConnection,
  LocalAgentRequestResponse,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../shared/local-agent-error';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';
import { nativeIdentity, nativeModelVisibilityContext } from '../native-identity';
import { NativeEventQueue } from '../native-event-queue';
import { AcpSessionRuntime, type AcpStreamOpener } from '../acp/session-runtime';
import { acpRegistryAdapter, applyAcpFlavor } from './adapter';
import { probeAcpProvider } from './probe';

/**
 * Port of T3 `provider-acp-registry/src/server/driver.ts`.
 *
 * The registry driver is the runtime factory for one validated ACP provider. It
 * owns only the turn lifecycle that MemoFlow's `Driver` port requires
 * (`probe/run/respond/cancel/close`); inference, models and native sessions stay
 * with the external Agent. Instance configuration remains with the existing
 * AgentInstanceRegistry, and no registry database is created here.
 *
 * One driver instance serves one turn; `close()` is final, matching the legacy
 * ACP driver's single-use fence.
 */
export class AcpRegistryDriver {
  private readonly queue = new NativeEventQueue();
  private runtime?: AcpSessionRuntime;
  private cancelled = false;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    private readonly openStream?: AcpStreamOpener,
  ) {}

  private get stopped(): boolean {
    return this.cancelled || this.closed;
  }

  async probe(): Promise<LocalAgentStatus> {
    const adapter = acpRegistryAdapter(this.connection.driver);
    if (!adapter)
      return {
        status: 'unavailable',
        message: new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
      };
    const status = await probeAcpProvider(this.connection, this.cwd, this.openStream, adapter.args);
    if (status.status !== 'ready') return status;
    const fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
    return {
      ...status,
      modelVisibilityContext: nativeModelVisibilityContext(this.connection, fingerprint),
    };
  }

  async *run(input: NativeAgentRunInput): AsyncGenerator<NativeAgentEvent> {
    const abort = () => this.cancel();
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (input.signal?.aborted || this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const adapter = acpRegistryAdapter(this.connection.driver);
      if (!adapter) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      const fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
      if (input.accountFingerprint && input.accountFingerprint !== fingerprint)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      if (this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const runtime = new AcpSessionRuntime({
        connection: this.connection,
        cwd: this.cwd,
        emit: (event) => this.queue.push(event),
        args: adapter.args,
        ...(this.openStream ? { openStream: this.openStream } : {}),
      });
      this.runtime = runtime;
      await runtime.connect();
      if (this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const prompt = {
        modelId: input.modelId,
        content: input.content,
        ...(input.additionalContext ? { additionalContext: input.additionalContext } : {}),
        ...(input.attachments ? { attachments: input.attachments } : {}),
        ...(input.mcp ? { mcp: input.mcp } : {}),
        ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
        ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}),
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      };
      const info = await runtime.openSession(prompt);
      applyAcpFlavor(adapter, info);
      await runtime.applyMode(info.modes, input.runtimeMode);
      await runtime.applyModel(info.config, input.modelId);
      if (input.modelOptions?.serviceTier)
        throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
      await runtime.applyEffort(info.config, input.modelId, input.modelOptions?.reasoningEffort);
      if (this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      yield {
        type: 'session',
        nativeSessionId: info.sessionId,
        accountFingerprint: fingerprint,
      };
      void runtime
        .prompt(prompt)
        .then((response) => {
          if (response.stopReason === 'end_turn') runtime.turnAdapter?.settle('completed');
          else if (response.stopReason === 'cancelled' && this.cancelled)
            runtime.turnAdapter?.settle('cancelled');
          else this.queue.fail(new LocalAgentError('LOCAL_AGENT_UNAVAILABLE'));
        })
        .catch((error: unknown) =>
          this.queue.fail(
            error instanceof LocalAgentError
              ? error
              : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'),
          ),
        );
      yield* this.queue;
    } catch (error) {
      if (this.stopped || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? new LocalAgentError(error.code, this.connection.driver)
          : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    } finally {
      input.signal?.removeEventListener('abort', abort);
      await this.close();
    }
  }

  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean {
    if (this.stopped || !this.runtime) return false;
    return this.runtime.respond(requestId, response);
  }

  cancel() {
    if (this.cancelled) return;
    this.cancelled = true;
    const runtime = this.runtime;
    if (runtime) {
      runtime.turnAdapter?.cancel();
      void runtime.cancel();
      return;
    }
    this.queue.push({ type: 'cancelled' });
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      try {
        await this.runtime?.close();
      } finally {
        this.runtime = undefined;
      }
    })();
    return this.closing;
  }
}
