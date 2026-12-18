import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { client, type ClientConnection, type Stream } from '@agentclientprotocol/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import type { NativeAgentEvent } from '../native-events';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { formatNativeAdditionalContext } from '../native-context';
import { nativeVersion, resolveNativeExecutable } from '../native-executable';
import { nativeFailure } from '../native-failure';
import { acpStdioStream } from '../effect-acp/stdio';
import { acpFailureDetail } from '../effect-acp/errors';
import { ACP_PROTOCOL_VERSION_V1 } from '../effect-acp/protocol';
import { resolveWslTarget, wslLaunch } from '../native-wsl';
import { acpClientCapabilities, unsupportedClientRequest } from './client-policy';
import { AcpTurnAdapter } from './adapter';
import { acpMcpServers } from '../provider-acp-registry/mcp-transport';
import type { McpProviderSessionTools } from '../mcp/mcp-session';
import {
  readAcpConfigValue,
  readAcpSessionConfig,
  readAcpSessionModes,
  resolveAcpMode,
  type AcpSessionConfig,
  type AcpSessionModes,
} from './session-config';

/**
 * Port of T3 `provider-acp/src/server/AcpSessionRuntime.ts` at baseline
 * 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5.
 *
 * T3 owns the process and JSON-RPC framing through `effect-acp`. This port keeps
 * the upstream session/cancel state machine but delegates protocol encoding to
 * `@agentclientprotocol/sdk`, as the accepted Slice 3 architecture requires.
 * The SDK is transport-agnostic, so the process boundary and the injected test
 * stream stay interchangeable without a second execution path.
 *
 * Stable v1 is the default. Antigravity negotiates protocol version 2 through
 * its own launch profile (`protocolVersion: 2`) and authenticates with its
 * native cached OAuth before any session is opened.
 */

const REQUEST_TIMEOUT = 30_000;
const PROMPT_TIMEOUT = 300_000;
const CLOSE_TIMEOUT = 2_000;

export interface AcpStreamLaunch {
  env: NodeJS.ProcessEnv;
  cwd: string;
}

export interface AcpStreamOpener {
  (launch?: AcpStreamLaunch): Promise<Stream> | Stream;
}

export interface AcpSessionInfo {
  sessionId: string;
  config: AcpSessionConfig;
  modes?: AcpSessionModes;
  supportsImages: boolean;
  version?: string;
}

export interface AcpPromptInput {
  content: string;
  additionalContext?: unknown;
  attachments?: readonly { image?: { data: string; mediaType: string } }[];
  mcp?: { url: string; token: string };
  sessionTools?: McpProviderSessionTools;
  nativeSessionId?: string | null;
  modelId: string;
  modelOptions?: { reasoningEffort?: string; serviceTier?: string };
  runtimeMode?: string;
}

export interface AcpSessionRuntimeOptions {
  connection: LocalAgentConnection;
  cwd: string;
  emit: (event: NativeAgentEvent) => void;
  openStream?: AcpStreamOpener;
  args: readonly string[];
  /** Extra process environment for this Agent only (e.g. its own credential). */
  env?: Readonly<Record<string, string>>;
  /** Resolved executable path; defaults to the connection's configured command. */
  executable?: string;
  /** Negotiated protocol version. Stable v1 unless a launch profile chooses v2. */
  protocolVersion?: 1 | 2;
  /** Called after initialize, before any session is opened. */
  authenticateMethodId?: string;
  /** Startup ceiling for this Agent (large runtimes use 90s). */
  requestTimeoutMs?: number;
  /** Strip an executable-specific prefix from the reported agent version. */
  versionPrefix?: string;
  /** Interaction-style tool calls are questions, not tool approvals. */
  isQuestion?: (toolCallId: string) => boolean;
  /** Legacy ACP `models` capability allows `session/set_model`. */
  allowLegacyModels?: boolean;
}

function timeout<T>(
  work: Promise<T>,
  milliseconds: number,
  controller?: AbortController,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller?.abort();
        reject(new LocalAgentError('LOCAL_AGENT_UNAVAILABLE'));
      }, milliseconds);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Extract provider diagnostics from a JSON-RPC error without exposing raw secrets. */
export function failureDetail(error: unknown): string {
  return acpFailureDetail(error);
}

export class AcpSessionRuntime {
  private child?: ChildProcessWithoutNullStreams;
  private connection?: ClientConnection;
  private adapter?: AcpTurnAdapter;
  private capabilities?: schema.AgentCapabilities;
  private sessionId?: string;
  private version?: string;
  private closed = false;
  private closing?: Promise<void>;
  private spawnFailure?: LocalAgentError;

  constructor(private readonly options: AcpSessionRuntimeOptions) {}

  private requestTimeout() {
    return this.options.requestTimeoutMs ?? REQUEST_TIMEOUT;
  }

  private async openProcessStream(): Promise<Stream> {
    const connection = this.options.connection;
    const wsl =
      connection.driver === 'dsh'
        ? await resolveWslTarget(connection, this.options.cwd)
        : undefined;
    const baseEnv = { ...process.env, ...this.options.env };
    let executable: string;
    let args: readonly string[];
    let env: NodeJS.ProcessEnv;
    if (wsl) {
      const launch = wslLaunch(wsl, 'dsh', connection.executablePath, this.options.args);
      executable = launch.executable;
      args = launch.args;
      env = launch.env;
    } else {
      const launch = resolveNativeExecutable(
        this.options.executable ?? connection.executablePath,
        connection.driver,
        { env: baseEnv },
      );
      executable = launch.executable;
      args = [...launch.args, ...this.options.args];
      env = { ...baseEnv, ...launch.env };
    }
    const child = spawn(executable, [...args], {
      cwd: this.options.cwd,
      // A user-added Agent's credential is resolved immediately before this
      // spawn and merged here only; it is never logged or persisted.
      env,
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    child.once('error', (error: NodeJS.ErrnoException) => {
      const missing = error.code === 'ENOENT' || error.code === 'ENOTDIR';
      this.spawnFailure = new LocalAgentError(
        missing ? 'LOCAL_AGENT_NOT_INSTALLED' : 'LOCAL_AGENT_UNAVAILABLE',
      );
      child.stdin.destroy();
      child.stdout.destroy();
    });
    // Provider stderr is drained, never surfaced or persisted: it can contain
    // credentials and raw protocol payloads.
    child.stderr.resume();
    return acpStdioStream(child.stdout, child.stdin);
  }

  private async openStream(): Promise<Stream> {
    if (this.options.openStream)
      return await this.options.openStream({
        env: { ...process.env, ...this.options.env },
        cwd: this.options.cwd,
      });
    return this.openProcessStream();
  }

  async connect(): Promise<schema.InitializeResponse> {
    if (this.closed) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    const stream = await this.openStream();
    const app = client({ name: 'memoflow' })
      .onNotification('session/update', (context) => this.adapter?.sessionUpdate(context.params))
      .onRequest('session/request_permission', (context) =>
        this.adapter
          ? this.adapter.requestPermission(context.params)
          : Promise.resolve({ outcome: { outcome: 'cancelled' as const } }),
      )
      .onRequest('elicitation/create', (context) =>
        this.adapter
          ? this.adapter.createElicitation(context.params)
          : Promise.resolve({ action: 'cancel' as const }),
      )
      .onRequest('fs/read_text_file', () => unsupportedClientRequest())
      .onRequest('fs/write_text_file', () => unsupportedClientRequest());
    this.connection = app.connect(stream);
    this.closed = false;
    const expectedVersion = this.options.protocolVersion ?? ACP_PROTOCOL_VERSION_V1;
    let init: schema.InitializeResponse;
    try {
      init = await timeout(
        this.connection.agent.request('initialize', {
          protocolVersion: expectedVersion,
          clientCapabilities: acpClientCapabilities(),
          clientInfo: { name: 'memoflow', title: 'MemoFlow', version: '1' },
        }),
        this.requestTimeout(),
      );
    } catch (error) {
      if (this.spawnFailure) throw this.spawnFailure;
      throw nativeFailure(failureDetail(error));
    }
    if (init.protocolVersion !== expectedVersion) {
      // A provider may not downgrade or upgrade the negotiated protocol silently.
      this.connection.close();
      throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    }
    this.capabilities = init.agentCapabilities ?? {};
    const reportedVersion = init.agentInfo?.version;
    const stripped =
      this.options.versionPrefix && reportedVersion?.startsWith(this.options.versionPrefix)
        ? reportedVersion.slice(this.options.versionPrefix.length)
        : reportedVersion;
    this.version = nativeVersion(stripped);
    if (this.options.authenticateMethodId) {
      // Only native cached authentication is used. Missing/expired login fails
      // closed; discovery never opens a browser or sends a model prompt.
      try {
        await timeout(
          this.connection.agent.request('authenticate', {
            methodId: this.options.authenticateMethodId,
          }),
          this.requestTimeout(),
        );
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        throw nativeFailure(failureDetail(error));
      }
    }
    return init;
  }

  get supportsImages(): boolean {
    return this.capabilities?.promptCapabilities?.image === true;
  }

  private mcpServers(input: AcpPromptInput) {
    return acpMcpServers(input.mcp, this.capabilities?.mcpCapabilities, input.sessionTools);
  }

  /**
   * Open a new or resumed session. A single failing external MCP server is
   * dropped and reported as a failed activity; the host MemoFlow MCP and the
   * session itself must never be discarded because one external server failed.
   */
  async openSession(input: AcpPromptInput): Promise<AcpSessionInfo> {
    if (!this.connection) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    let remaining = input.sessionTools
      ? { ...input.sessionTools, servers: [...input.sessionTools.servers] }
      : undefined;
    const failedExternalMcps: string[] = [];
    let response: schema.NewSessionResponse | schema.ResumeSessionResponse | undefined;
    let sessionId = input.nativeSessionId ?? '';
    for (;;) {
      const mcpServers = this.mcpServers({
        ...input,
        ...(remaining ? { sessionTools: remaining } : {}),
      });
      try {
        if (input.nativeSessionId) {
          if (!this.capabilities?.sessionCapabilities?.resume)
            throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
          response = await timeout(
            this.connection.agent.request('session/resume', {
              sessionId: input.nativeSessionId,
              cwd: this.options.cwd,
              mcpServers,
            }),
            this.requestTimeout(),
          );
          sessionId = input.nativeSessionId;
        } else {
          const created: schema.NewSessionResponse = await timeout(
            this.connection.agent.request('session/new', {
              cwd: this.options.cwd,
              mcpServers,
            }),
            this.requestTimeout(),
          );
          response = created;
          sessionId = created.sessionId;
        }
        break;
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        const detail = failureDetail(error);
        const failedName = /mcp-client\(([^)]+)\):/i.exec(detail)?.[1]?.trim();
        if (
          failedName &&
          failedName !== 'memoflow' &&
          remaining?.servers.some((server) => server.name === failedName)
        ) {
          failedExternalMcps.push(failedName);
          remaining = {
            ...remaining,
            servers: remaining.servers.filter((server) => server.name !== failedName),
          };
          continue;
        }
        throw nativeFailure(detail);
      }
    }
    for (const failedName of failedExternalMcps) {
      const safeName = failedName.slice(0, 64);
      this.options.emit({
        type: 'activity',
        toolCallId: `mcp-startup:${safeName}`,
        label: `mcp:${safeName}`,
        state: 'failed',
      });
    }
    if (!sessionId) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    this.sessionId = sessionId;
    this.adapter = new AcpTurnAdapter(
      this.options.emit,
      this.options.isQuestion ? { isQuestion: this.options.isQuestion } : {},
    );
    this.adapter.beginTurn(sessionId);
    const config = readAcpSessionConfig(response);
    const modes = readAcpSessionModes(response);
    return {
      sessionId,
      config,
      ...(modes ? { modes } : {}),
      supportsImages: this.supportsImages,
      ...(this.version ? { version: this.version } : {}),
    };
  }

  /** Apply a negotiated mode. Unknown modes fail closed rather than imply permission strength. */
  async applyMode(modes: AcpSessionModes | undefined, runtimeMode: string | undefined) {
    if (!modes) return;
    const modeId = resolveAcpMode(modes, runtimeMode);
    if (!modeId) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    if (modes.currentModeId === modeId) return;
    await timeout(
      this.connection!.agent.request('session/set_mode', {
        sessionId: this.sessionId!,
        modeId,
      }),
      this.requestTimeout(),
    );
  }

  /** Select a model through the advertised config option and verify the Agent applied it. */
  async applyModel(config: AcpSessionConfig, modelId: string) {
    if (!config.models.some((model) => model.id === modelId))
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
    if (config.currentModelId === modelId) return;
    if (config.selection === 'models' && this.options.allowLegacyModels) {
      await timeout(
        this.connection!.agent.request('session/set_model', {
          sessionId: this.sessionId!,
          modelId,
        }),
        this.requestTimeout(),
      );
      return;
    }
    if (config.selection !== 'config' || !config.modelConfigId)
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
    const updated = await timeout(
      this.connection!.agent.request('session/set_config_option', {
        sessionId: this.sessionId!,
        configId: config.modelConfigId,
        value: modelId,
      }),
      this.requestTimeout(),
    );
    if (readAcpConfigValue(updated, config.modelConfigId) !== modelId)
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
  }

  async applyEffort(config: AcpSessionConfig, modelId: string, effort: string | undefined) {
    if (!effort) return;
    const model = config.models.find((candidate) => candidate.id === modelId);
    if (!config.thinkingConfigId || !model?.reasoningEfforts?.includes(effort))
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
    if (effort === config.currentReasoningEffort) return;
    const updated = await timeout(
      this.connection!.agent.request('session/set_config_option', {
        sessionId: this.sessionId!,
        configId: config.thinkingConfigId,
        value: effort,
      }),
      this.requestTimeout(),
    );
    if (readAcpConfigValue(updated, config.thinkingConfigId) !== effort)
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
  }

  prompt(input: AcpPromptInput): Promise<schema.PromptResponse> {
    if (!this.connection || !this.adapter || !this.sessionId)
      throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    const contextText = formatNativeAdditionalContext(
      input.additionalContext as Parameters<typeof formatNativeAdditionalContext>[0],
    );
    const controller = new AbortController();
    return timeout(
      this.connection.agent.request(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [
            ...(contextText ? [{ type: 'text' as const, text: contextText }] : []),
            { type: 'text' as const, text: input.content },
            ...(this.supportsImages
              ? (input.attachments ?? []).flatMap((attachment) =>
                  attachment.image
                    ? [
                        {
                          type: 'image' as const,
                          data: attachment.image.data,
                          mimeType: attachment.image.mediaType,
                        },
                      ]
                    : [],
                )
              : []),
          ],
        },
        { cancellationSignal: controller.signal },
      ),
      PROMPT_TIMEOUT,
      controller,
    );
  }

  get turnAdapter(): AcpTurnAdapter | undefined {
    return this.adapter;
  }

  async cancel() {
    if (this.adapter) this.adapter.cancel();
    if (this.connection && this.sessionId) {
      await this.connection.agent
        .notify('session/cancel', { sessionId: this.sessionId })
        .catch(() => undefined);
    }
  }

  respond(requestId: string, response: Parameters<AcpTurnAdapter['respond']>[1]): boolean {
    return this.adapter?.respond(requestId, response) ?? false;
  }

  close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      const connection = this.connection;
      const adapter = this.adapter;
      const sessionId = this.sessionId;
      try {
        if (adapter) adapter.cancel();
        if (connection && sessionId && this.capabilities?.sessionCapabilities?.close) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              connection.agent
                .request('session/close', { sessionId })
                .then(() => undefined)
                .catch(() => undefined),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, CLOSE_TIMEOUT);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        connection?.close();
        if (this.child) {
          this.child.kill('SIGTERM');
          const child = this.child;
          setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
          }, 1_000).unref();
        }
      } finally {
        this.connection = undefined;
        this.adapter = undefined;
      }
    })();
    return this.closing;
  }
}
