// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import { createLogger } from '@memoflow/utils/logger';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  AIChatPermissionMode,
  LocalAgentConnection,
  LocalAgentRequestResponse,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import { LocalAgentModelOptionValueSchema } from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../../native-events';
import { claudeMcpServersFromSessionTools } from '../../mcp/session-injection';
import { formatNativeAdditionalContext } from '../../native-context';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import { probeNativeVersion, resolveNativeExecutable } from '../../native-executable';
import { nativeFailure } from '../../native-failure';
import { nativeIdentity, nativeModelVisibilityContext } from '../../native-identity';
import { ClaudeTurnAdapter } from './adapter';

const logger = createLogger('ClaudeLocalDriver');

/**
 * Port of T3 `apps/server/src/provider/Drivers/ClaudeDriver.ts` for the
 * MemoFlow provider boundary.
 *
 * Preserved: the user-installed Claude CLI through the official Agent SDK,
 * per-run process, `settingSources`, identity/resume validation, model/effort
 * discovery and the scoped MemoFlow MCP declaration with a runtime bearer.
 *
 * Not ported: T3's provider snapshot/usage/maintenance Effect services and
 * orchestration DB. Those are platform concerns already owned by
 * AgentInstanceRegistry and LocalToolBridge.
 */

export const CLAUDE_DRIVER_KIND = 'claude' as const;

export const claudeProviderMetadata = {
  kind: CLAUDE_DRIVER_KIND,
  displayName: 'Claude Code',
  transport: 'official-agent-sdk' as const,
  supportsResume: true,
  supportsImages: true,
};

const CLAUDE_RUNTIME_POLICY = {
  'approval-required': 'default',
  'auto-accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions',
} as const satisfies Record<AIChatPermissionMode, Options['permissionMode']>;

const memoFlowToolPrefix = 'mcp__memoflow__';

const initialization = z.object({
  account: z.object({
    email: z.string().optional(),
    organization: z.string().optional(),
    tokenSource: z.string().optional(),
    apiKeySource: z.string().optional(),
    apiProvider: z.string().optional(),
  }),
  models: z
    .array(
      z.object({
        value: z.string().min(1).max(512),
        displayName: z.string().max(240),
        supportsEffort: z.boolean().optional(),
        supportedEffortLevels: z
          .array(z.enum(['low', 'medium', 'high', 'xhigh', 'max']))
          .max(10)
          .optional(),
      }),
    )
    .max(2000),
});

interface ClaudeQuery extends AsyncIterable<unknown> {
  initializationResult(): Promise<unknown>;
  interrupt(): Promise<unknown>;
  close(): void;
}
export type ClaudeQueryFactory = (args: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => ClaudeQuery | Promise<ClaudeQuery>;

/** Claude's SDK owns tools, history and inference; this adapter only translates its protocol. */
export class ClaudeDriver {
  private query?: ClaudeQuery;
  private readonly abort = new AbortController();
  private readonly adapter = new ClaudeTurnAdapter();
  private releasePrompt?: () => void;
  private cancelled = false;
  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    private readonly factory: ClaudeQueryFactory = async (args) =>
      (await import('@anthropic-ai/claude-agent-sdk')).query(args),
  ) {}

  private async connect(input?: NativeAgentRunInput) {
    const launch = resolveNativeExecutable(this.connection.executablePath, 'claude');
    let release!: () => void;
    const start = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.releasePrompt = release;
    const signal = this.abort.signal;
    signal.addEventListener('abort', release, { once: true });
    const contextText = formatNativeAdditionalContext(input?.additionalContext);
    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      await start;
      if (!signal.aborted && input)
        yield {
          type: 'user',
          message: {
            role: 'user',
            content:
              input.attachments?.some((attachment) => attachment.image) || contextText
                ? [
                    ...(contextText ? [{ type: 'text' as const, text: contextText }] : []),
                    { type: 'text' as const, text: input.content },
                    ...(input.attachments ?? []).flatMap((attachment) =>
                      attachment.image
                        ? [
                            {
                              type: 'image' as const,
                              source: {
                                type: 'base64' as const,
                                media_type: attachment.image.mediaType,
                                data: attachment.image.data,
                              },
                            },
                          ]
                        : [],
                    ),
                  ]
                : input.content,
          },
          parent_tool_use_id: null,
          session_id: input.nativeSessionId ?? '',
        };
      // The SDK waits for run completion before closing bidirectional input.
    })();
    this.query = await this.factory({
      prompt,
      options: {
        cwd: this.cwd,
        pathToClaudeCodeExecutable: launch.sdkPath,
        abortController: this.abort,
        settingSources: ['user'],
        env: {
          ...process.env,
          ...launch.env,
          ...(this.connection.homePath ? { CLAUDE_CONFIG_DIR: this.connection.homePath } : {}),
          ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
          CLAUDE_CODE_AUTO_CONNECT_IDE: '0',
          // Claude Agent SDK serializes MCP server declarations into a child
          // process argument. Resolve the bearer at execution time instead of
          // putting the session credential into that process argument.
          ...(input?.mcp ? { MEMOFLOW_MCP_AUTHORIZATION: `Bearer ${input.mcp.token}` } : {}),
        },
        strictMcpConfig: true,
        mcpServers: {
          ...claudeMcpServersFromSessionTools(input?.sessionTools),
          ...(input?.mcp
            ? {
                memoflow: {
                  type: 'http',
                  url: input.mcp.url,
                  headers: { Authorization: '${MEMOFLOW_MCP_AUTHORIZATION}' },
                },
              }
            : {}),
        },
        // The SDK treats bare allowedTools rules as unconditional grants and
        // skips canUseTool. Gate our MCP tools before native allow rules instead.
        allowedTools: [],
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (event) => {
                  if (event.hook_event_name !== 'PreToolUse') return {};
                  if (!event.tool_name.startsWith(memoFlowToolPrefix)) return {};
                  const name = event.tool_name.slice(memoFlowToolPrefix.length);
                  // Names come from the authenticated bridge's actual tools/list registry.
                  // Business writes are approved by the bridge, not twice by the Provider.
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: input?.mcp?.toolNames?.includes(name) ? 'allow' : 'deny',
                      permissionDecisionReason: 'MemoFlow bridge authorizes registered tools',
                    },
                  };
                },
              ],
            },
          ],
        },
        permissionMode: CLAUDE_RUNTIME_POLICY[input?.runtimeMode ?? 'approval-required'],
        allowDangerouslySkipPermissions: input?.runtimeMode === 'full-access',
        persistSession: Boolean(input),
        includePartialMessages: true,
        ...(input
          ? {
              model: input.modelId,
              ...(input.modelOptions?.reasoningEffort &&
              LocalAgentModelOptionValueSchema.safeParse(input.modelOptions.reasoningEffort).success
                ? { effort: input.modelOptions.reasoningEffort as Options['effort'] }
                : {}),
              ...(input.nativeSessionId ? { resume: input.nativeSessionId } : {}),
            }
          : { settings: { disableAllHooks: true } }),
        canUseTool: (name, args, options) => this.adapter.permission(name, args, options.signal),
        stderr: () => {},
      },
    });
    if (signal.aborted) {
      this.query.close();
      throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const init = initialization.parse(
        await Promise.race([
          this.query.initializationResult(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              this.abort.abort();
              reject(new LocalAgentError('LOCAL_AGENT_UNAVAILABLE'));
            }, 25_000);
          }),
        ]),
      );
      const account = init.account;
      if (
        (!account.apiProvider || account.apiProvider === 'firstParty') &&
        !account.email &&
        (!account.tokenSource || account.tokenSource === 'none') &&
        (!account.apiKeySource || account.apiKeySource === 'none')
      )
        throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
      return {
        models: init.models.map((model) => ({
          id: model.value,
          name: model.displayName,
          ...(model.supportsEffort !== false && model.supportedEffortLevels?.length
            ? { reasoningEfforts: model.supportedEffortLevels }
            : {}),
        })),
        fingerprint: await nativeIdentity('claude', this.connection.homePath, account),
        hasAccountIdentity: z.email().safeParse(account.email).success,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async probe(): Promise<LocalAgentStatus> {
    try {
      const init = await this.connect();
      if (!init.models.length && !this.connection.customModels?.length)
        throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
      const version = await probeNativeVersion(this.connection, this.cwd);
      return {
        status: 'ready',
        models: init.models,
        ...(init.hasAccountIdentity
          ? {
              modelVisibilityContext: nativeModelVisibilityContext(
                this.connection,
                init.fingerprint,
              ),
            }
          : {}),
        ...(version ? { version } : {}),
      };
    } catch (error) {
      const failure =
        error instanceof LocalAgentError
          ? error
          : nativeFailure(error instanceof Error ? error.message : undefined);
      return {
        status:
          failure.code === 'LOCAL_AGENT_LOGIN_REQUIRED'
            ? 'login_required'
            : failure.code === 'LOCAL_AGENT_NOT_INSTALLED'
              ? 'not_installed'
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
      if (input.signal?.aborted || this.cancelled) {
        yield { type: 'cancelled' };
        return;
      }
      if (input.nativeSessionId && input.accountFingerprint) {
        // SDK query options already initiate resume. Inspect identity in a
        // separate, prompt-free query before giving any process the old ID.
        const probe = new ClaudeDriver(this.connection, this.cwd, this.factory);
        const cancelProbe = () => probe.cancel();
        input.signal?.addEventListener('abort', cancelProbe, { once: true });
        try {
          const identity = await probe.connect();
          if (identity.fingerprint !== input.accountFingerprint)
            throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
        } finally {
          input.signal?.removeEventListener('abort', cancelProbe);
          await probe.close();
        }
        if (this.cancelled) {
          yield { type: 'cancelled' };
          return;
        }
      }
      const init = await this.connect(input);
      if (input.accountFingerprint && input.accountFingerprint !== init.fingerprint)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      if (
        !init.models.some((model) => model.id === input.modelId) &&
        !this.connection.customModels?.some((model) => model.slug === input.modelId)
      )
        throw new LocalAgentError('LOCAL_AGENT_MODEL_UNSUPPORTED');
      if (this.cancelled) {
        yield { type: 'cancelled' };
        return;
      }
      if (input.beforePrompt) await input.beforePrompt();
      this.releasePrompt?.();
      void this.adapter.consume(this.query!, input, init.fingerprint).catch((error) => {
        if (error instanceof z.ZodError)
          logger.warn('Native protocol shape rejected', {
            issues: error.issues.map((issue) => ({ path: issue.path, code: issue.code })),
          });
        this.adapter.queue.fail(
          error instanceof LocalAgentError
            ? error
            : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'),
        );
      });
      yield* this.adapter.queue;
    } catch (error) {
      if (this.cancelled || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? error
          : nativeFailure(error instanceof Error ? error.message : undefined);
    } finally {
      input.signal?.removeEventListener('abort', cancel);
      await this.close();
    }
  }
  respond(id: string, response: LocalAgentRequestResponse['response']): boolean {
    return this.adapter.respond(id, response);
  }
  cancel() {
    this.cancelled = true;
    this.adapter.cancel();
    void this.query?.interrupt().catch(() => undefined);
    this.abort.abort();
    this.query?.close();
  }
  async close() {
    this.adapter.close();
    this.abort.abort();
    this.releasePrompt?.();
    this.query?.close();
  }
}

/** Provider factory: the runtime's Claude branch delegates here. */
export function createClaudeDriver(
  connection: LocalAgentConnection,
  cwd: string,
  factory?: ClaudeQueryFactory,
): ClaudeDriver {
  return new ClaudeDriver(connection, cwd, factory);
}
