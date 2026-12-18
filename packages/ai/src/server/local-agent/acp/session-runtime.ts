import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, type ClientConnection, type Stream } from '@agentclientprotocol/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import type { NativeAgentEvent } from '../native-events';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { formatNativeAdditionalContext } from '../native-context';
import { nativeVersion, resolveNativeExecutable } from '../native-executable';
import { acpClientCapabilities, unsupportedClientRequest } from './client-policy';
import { AcpTurnAdapter } from './adapter';
import { acpMcpServers } from '../acp-registry/mcp-transport';
import type { McpProviderSessionTools } from '../../mcp/mcp-session';
import {
  readAcpConfigValue,
  readAcpSessionConfig,
  readAcpSessionModes,
  resolveAcpMode,
  type AcpSessionConfig,
  type AcpSessionModes,
} from './session-config';

/**
 * Port of T3 `provider-acp/src/server/AcpSessionRuntime.ts`.
 *
 * T3 owns the process and JSON-RPC framing through `effect-acp`. This port keeps
 * the same session/cancel state machine but delegates protocol encoding to
 * `@agentclientprotocol/sdk` stable v1, as the design requires. The SDK is
 * transport-agnostic, so the process boundary and the injected test stream stay
 * interchangeable without a second execution path.
 *
 * Stable v1 only: an Agent that answers with protocol version 2 is refused
 * before any session is opened. Antigravity's v2 flow remains in its own
 * isolated driver.
 */

const REQUEST_TIMEOUT = 30_000;
const PROMPT_TIMEOUT = 300_000;
const CLOSE_TIMEOUT = 2_000;

export interface AcpStreamOpener {
  (): Promise<Stream> | Stream;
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

export class AcpSessionRuntime {
  private child?: ChildProcessWithoutNullStreams;
  private connection?: ClientConnection;
  private adapter?: AcpTurnAdapter;
  private capabilities?: schema.AgentCapabilities;
  private sessionId?: string;
  private version?: string;
  private closed = false;
  private closing?: Promise<void>;

  constructor(
    private readonly options: {
      connection: LocalAgentConnection;
      cwd: string;
      emit: (event: NativeAgentEvent) => void;
      openStream?: AcpStreamOpener;
      args: readonly string[];
      /** Extra process environment for this Agent only (e.g. its own credential). */
      env?: Readonly<Record<string, string>>;
    },
  ) {}

  private openProcessStream(): Stream {
    const launch = resolveNativeExecutable(
      this.options.connection.executablePath,
      this.options.connection.driver,
    );
    const child = spawn(launch.executable, [...launch.args, ...this.options.args], {
      cwd: this.options.cwd,
      // A user-added Agent's credential is resolved immediately before this
      // spawn and merged here only; it is never logged or persisted.
      env: { ...process.env, ...launch.env, ...this.options.env },
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    // Provider stderr is drained, never surfaced or persisted: it can contain
    // credentials and raw protocol payloads.
    child.stderr.resume();
    return ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    );
  }

  private async openStream(): Promise<Stream> {
    if (this.options.openStream) return await this.options.openStream();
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
    const init = await timeout(
      this.connection.agent.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: acpClientCapabilities(),
        clientInfo: { name: 'memoflow', title: 'MemoFlow', version: '1' },
      }),
      REQUEST_TIMEOUT,
    );
    if (init.protocolVersion !== 1) {
      // Stable v2 is experimental and Antigravity-only. Never negotiate it here.
      this.connection.close();
      throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    }
    this.capabilities = init.agentCapabilities ?? {};
    this.version = nativeVersion(init.agentInfo?.version);
    return init;
  }

  get supportsImages(): boolean {
    return this.capabilities?.promptCapabilities?.image === true;
  }

  private mcpServers(input: AcpPromptInput) {
    return acpMcpServers(input.mcp, this.capabilities?.mcpCapabilities, input.sessionTools);
  }

  /** Open a new or resumed session, then start a turn-bound adapter. */
  async openSession(input: AcpPromptInput): Promise<AcpSessionInfo> {
    if (!this.connection) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    let response: schema.NewSessionResponse | schema.ResumeSessionResponse;
    let sessionId: string;
    if (input.nativeSessionId) {
      if (!this.capabilities?.sessionCapabilities?.resume)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      response = await timeout(
        this.connection.agent.request('session/resume', {
          sessionId: input.nativeSessionId,
          cwd: this.options.cwd,
          mcpServers: this.mcpServers(input),
        }),
        REQUEST_TIMEOUT,
      );
      sessionId = input.nativeSessionId;
    } else {
      const created: schema.NewSessionResponse = await timeout(
        this.connection.agent.request('session/new', {
          cwd: this.options.cwd,
          mcpServers: this.mcpServers(input),
        }),
        REQUEST_TIMEOUT,
      );
      response = created;
      sessionId = created.sessionId;
    }
    if (!sessionId) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    this.sessionId = sessionId;
    this.adapter = new AcpTurnAdapter(this.options.emit);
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
      REQUEST_TIMEOUT,
    );
  }

  /** Select a model through the advertised config option and verify the Agent applied it. */
  async applyModel(config: AcpSessionConfig, modelId: string) {
    if (!config.models.some((model) => model.id === modelId))
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
    if (config.currentModelId === modelId) return;
    if (config.selection !== 'config' || !config.modelConfigId)
      throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
    const updated = await timeout(
      this.connection!.agent.request('session/set_config_option', {
        sessionId: this.sessionId!,
        configId: config.modelConfigId,
        value: modelId,
      }),
      REQUEST_TIMEOUT,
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
      REQUEST_TIMEOUT,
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
