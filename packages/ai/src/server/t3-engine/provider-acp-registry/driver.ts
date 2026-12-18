import type {
  LocalAgentConnection,
  LocalAgentRequestResponse,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgentError } from '../../../shared/local-agent-error';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';
import { nativeIdentity, nativeModelVisibilityContext } from '../native-identity';
import { NativeEventQueue } from '../native-event-queue';
import { nativeFailure } from '../native-failure';
import {
  AcpSessionRuntime,
  failureDetail,
  type AcpStreamOpener,
} from '../provider-acp/session-runtime';
import { acpRegistryAdapter, applyAcpFlavor, type AcpRegistryFlavor } from './adapter';
import { probeAcpProvider } from './probe';
import { customAcpLaunch } from '../drivers/custom-acp/launch';
import {
  antigravityEnvironment,
  antigravityExecutable,
  antigravityHasCachedAuth,
} from '../drivers/antigravity-native';

/**
 * Port of T3 `provider-acp-registry/src/server/driver.ts` at baseline
 * 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5.
 *
 * The registry driver is the unified runtime factory for every ACP provider:
 * validated stable-v1 registry entries (Gemini/OpenCode/Goose), DSH, the
 * Antigravity v2 profile and user-added Custom ACP Agents. It owns only the
 * turn lifecycle MemoFlow's `Driver` port requires (`probe/run/respond/cancel/
 * close`); inference, models and native sessions stay with the external Agent.
 * Instance configuration remains with the existing AgentInstanceRegistry, and
 * no registry database is created here.
 *
 * One driver instance serves one turn; `close()` is final.
 */
export interface AcpRegistryDriverLaunch {
  readonly args: readonly string[];
  /** Called once per process start; never cached in this object. */
  readonly environment?: () => Promise<Readonly<Record<string, string>>>;
  /** Provider-specific session validation; only built-in entries declare one. */
  readonly flavor?: AcpRegistryFlavor;
  /** Resolve the executable path (e.g. Antigravity's official ACP server). */
  readonly executable?: () => string;
  readonly protocolVersion?: 1 | 2;
  readonly authenticateMethodId?: string;
  readonly requestTimeoutMs?: number;
  readonly versionPrefix?: string;
  readonly isQuestion?: (toolCallId: string) => boolean;
  readonly allowLegacyModels?: boolean;
  /** Per-launch resources (for example Antigravity's temporary harness directory). */
  readonly prepare?: () => Promise<{
    readonly env?: Readonly<Record<string, string>>;
    readonly cleanup?: () => Promise<void>;
  }>;
}

/**
 * Built-in launch profiles (T3 `builtInDrivers.ts` + `provider-acp-registry`
 * metadata). Exported so tests can assert protocol/argument/env boundaries
 * without spawning a real provider.
 */
export function builtInAcpRegistryLaunch(
  connection: LocalAgentConnection,
): AcpRegistryDriverLaunch | undefined {
  const driver = connection.driver;
  if (driver === 'custom-acp') return customAcpLaunch(connection);
  if (driver === 'dsh') {
    const homePath = connection.homePath;
    return {
      args: ['--profile', 'acp'],
      ...(homePath ? { environment: async () => ({ DSH_HOME: homePath }) } : {}),
    };
  }
  if (driver === 'antigravity') {
    return {
      args: process.platform === 'linux' ? ['--uid='] : [],
      protocolVersion: 2,
      authenticateMethodId: 'oauth-personal',
      requestTimeoutMs: 90_000,
      versionPrefix: 'agy_acp_server_',
      executable: () => {
        if (!antigravityHasCachedAuth(connection.homePath))
          throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED', driver);
        return antigravityExecutable(connection.executablePath);
      },
      isQuestion: (toolCallId) => toolCallId.startsWith('interaction_'),
      allowLegacyModels: true,
      prepare: async () => {
        const executable = antigravityExecutable(connection.executablePath);
        const temporaryDirectory = await mkdtemp(join(tmpdir(), 'mf-agy-'));
        const env = Object.fromEntries(
          Object.entries(antigravityEnvironment(connection, executable, temporaryDirectory)).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        );
        return {
          env,
          cleanup: async () => {
            await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
          },
        };
      },
    };
  }
  const adapter = acpRegistryAdapter(driver);
  return adapter ? { args: adapter.args, flavor: adapter.flavor } : undefined;
}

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
    private readonly launch?: AcpRegistryDriverLaunch,
  ) {}

  private get stopped(): boolean {
    return this.cancelled || this.closed;
  }

  /**
   * Explicit launch data wins; otherwise a built-in profile or validated
   * registry entry supplies the fixed arguments and protocol settings. An
   * unknown kind has no launch at all.
   */
  private resolvedLaunch(): AcpRegistryDriverLaunch | undefined {
    if (this.launch) return this.launch;
    return builtInAcpRegistryLaunch(this.connection);
  }

  private async environmentFor(launch: AcpRegistryDriverLaunch): Promise<{
    env?: Readonly<Record<string, string>>;
    cleanup?: () => Promise<void>;
  }> {
    const base = launch.environment ? await launch.environment() : undefined;
    const prepared = launch.prepare ? await launch.prepare() : undefined;
    const env = base || prepared?.env ? { ...(base ?? {}), ...(prepared?.env ?? {}) } : undefined;
    return { ...(env ? { env } : {}), ...(prepared?.cleanup ? { cleanup: prepared.cleanup } : {}) };
  }

  async probe(): Promise<LocalAgentStatus> {
    const launch = this.resolvedLaunch();
    if (!launch)
      return {
        status: 'unavailable',
        message: new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
      };
    let prepared: Awaited<ReturnType<AcpRegistryDriver['environmentFor']>> | undefined;
    try {
      if (launch.executable) launch.executable();
      prepared = await this.environmentFor(launch);
    } catch (error) {
      return {
        status:
          error instanceof LocalAgentError && error.code === 'LOCAL_AGENT_LOGIN_REQUIRED'
            ? 'login_required'
            : error instanceof LocalAgentError && error.code === 'LOCAL_AGENT_NOT_INSTALLED'
              ? 'not_installed'
              : 'unavailable',
        message:
          error instanceof LocalAgentError
            ? error.message.slice(0, 500)
            : new LocalAgentError('LOCAL_AGENT_UNAVAILABLE').message,
      };
    }
    try {
      const status = await probeAcpProvider(
        this.connection,
        this.cwd,
        this.openStream,
        launch.args,
        prepared.env,
        {
          ...(launch.executable ? { executable: launch.executable() } : {}),
          ...(launch.protocolVersion ? { protocolVersion: launch.protocolVersion } : {}),
          ...(launch.authenticateMethodId
            ? { authenticateMethodId: launch.authenticateMethodId }
            : {}),
          ...(launch.requestTimeoutMs ? { requestTimeoutMs: launch.requestTimeoutMs } : {}),
          ...(launch.versionPrefix ? { versionPrefix: launch.versionPrefix } : {}),
          ...(launch.isQuestion ? { isQuestion: launch.isQuestion } : {}),
          ...(launch.allowLegacyModels ? { allowLegacyModels: true } : {}),
        },
      );
      if (status.status !== 'ready') return status;
      const fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
      return {
        ...status,
        modelVisibilityContext: nativeModelVisibilityContext(this.connection, fingerprint),
      };
    } finally {
      await prepared.cleanup?.();
    }
  }

  async *run(input: NativeAgentRunInput): AsyncGenerator<NativeAgentEvent> {
    const abort = () => this.cancel();
    input.signal?.addEventListener('abort', abort, { once: true });
    let cleanup: (() => Promise<void>) | undefined;
    try {
      if (input.signal?.aborted || this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const launch = this.resolvedLaunch();
      if (!launch) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      const executable = launch.executable?.();
      if (this.connection.driver !== 'antigravity') {
        const fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
        if (input.accountFingerprint && input.accountFingerprint !== fingerprint)
          throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      }
      if (this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const prepared = await this.environmentFor(launch);
      cleanup = prepared.cleanup;
      if (this.stopped) {
        yield { type: 'cancelled' };
        return;
      }
      const runtime = new AcpSessionRuntime({
        connection: this.connection,
        cwd: this.cwd,
        emit: (event) => this.queue.push(event),
        args: launch.args,
        ...(prepared.env ? { env: prepared.env } : {}),
        ...(executable ? { executable } : {}),
        ...(launch.protocolVersion ? { protocolVersion: launch.protocolVersion } : {}),
        ...(launch.authenticateMethodId
          ? { authenticateMethodId: launch.authenticateMethodId }
          : {}),
        ...(launch.requestTimeoutMs ? { requestTimeoutMs: launch.requestTimeoutMs } : {}),
        ...(launch.versionPrefix ? { versionPrefix: launch.versionPrefix } : {}),
        ...(launch.isQuestion ? { isQuestion: launch.isQuestion } : {}),
        ...(launch.allowLegacyModels ? { allowLegacyModels: true } : {}),
        ...(this.openStream ? { openStream: this.openStream } : {}),
      });
      this.runtime = runtime;
      await runtime.connect();
      let fingerprint: string;
      if (this.connection.driver === 'antigravity') {
        fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
        if (input.accountFingerprint && input.accountFingerprint !== fingerprint)
          throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      } else {
        fingerprint = await nativeIdentity(this.connection.driver, this.connection.homePath);
        if (input.accountFingerprint && input.accountFingerprint !== fingerprint)
          throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      }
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
        ...(input.sessionTools ? { sessionTools: input.sessionTools } : {}),
        ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
        ...(input.modelOptions ? { modelOptions: input.modelOptions } : {}),
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      };
      const info = await runtime.openSession(prompt);
      if (launch.flavor) applyAcpFlavor({ flavor: launch.flavor }, info);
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
      if (input.beforePrompt) await input.beforePrompt();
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
            error instanceof LocalAgentError ? error : nativeFailure(failureDetail(error)),
          ),
        );
      yield* this.queue;
    } catch (error) {
      if (this.stopped || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? new LocalAgentError(error.code, this.connection.driver)
          : new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    } finally {
      input.signal?.removeEventListener('abort', abort);
      await this.close();
      await cleanup?.();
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
      void this.close();
      return;
    }
    this.queue.push({ type: 'cancelled' });
    void this.close();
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
