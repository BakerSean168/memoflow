// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import type { LocalAgentConnection, LocalAgentStatus } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../../shared/local-agent-error';
import { nativeModelVisibilityContext } from '../../native-identity';
import type { NativeAgentEvent, NativeAgentRunInput } from '../../native-events';
import type { LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import {
  CodexAppServerClient,
  type CodexTransportFactory,
} from '../../effect-codex-app-server/client';
import { codexMcpServersFromSessionTools } from '../../mcp/session-injection';
import { CodexProtocolAdapter } from './adapter';

/**
 * Port of T3 `apps/server/src/provider/Drivers/CodexDriver.ts` for the
 * MemoFlow provider boundary.
 *
 * Upstream's `create` builds snapshot/maintenance/usage Effect services. That
 * platform already exists here (`AgentInstanceRegistry`, native probe,
 * LocalToolBridge); this factory only owns the Codex-native execution surface
 * and metadata, so no second registry or model loop is introduced.
 *
 * The native app-server path is kept instead of downgrading Codex to ACP: the
 * item/phase/approval fidelity this slice must preserve is exactly what ACP
 * would flatten.
 */

export const CODEX_DRIVER_KIND = 'codex' as const;

export const codexProviderMetadata = {
  kind: CODEX_DRIVER_KIND,
  displayName: 'Codex',
  /** Native app-server protocol; not an ACP provider. */
  transport: 'native-app-server' as const,
  supportsResume: true,
  supportsImages: true,
};

// Based on T3 CodexAdapterV2's policy/reviewer/sandbox triple. MemoFlow has no
// auto_review reviewer; unsupported auto falls back to approval-required.
const CODEX_RUNTIME_POLICY = {
  'approval-required': {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'read-only',
    sandboxType: 'readOnly',
  },
  'auto-accept-edits': {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandbox: 'workspace-write',
    sandboxType: 'workspaceWrite',
  },
  'full-access': {
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    sandbox: 'danger-full-access',
    sandboxType: 'dangerFullAccess',
  },
} as const;

const threadSchema = z.object({ thread: z.object({ id: z.string().min(1) }) });
const turnSchema = z.object({ turn: z.object({ id: z.string().min(1) }) });

type NativeResponse = LocalAgentRequestResponse['response'];

export class CodexDriver {
  private readonly client: CodexAppServerClient;
  private readonly adapter: CodexProtocolAdapter;
  private cancelTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    makeTransport?: CodexTransportFactory,
  ) {
    this.client = new CodexAppServerClient(connection, cwd, makeTransport);
    this.adapter = new CodexProtocolAdapter({
      respond: (id, value) => this.client.respond(id, value),
      rejectRequest: (id) => this.client.rejectRequest(id),
    });
  }

  async probe(): Promise<LocalAgentStatus> {
    try {
      const fingerprint = await this.client.connect();
      const models = await this.client.readModels();
      return {
        status: 'ready',
        models,
        ...(this.client.account?.type === 'chatgpt' && this.client.account.email
          ? {
              modelVisibilityContext: nativeModelVisibilityContext(this.connection, fingerprint),
            }
          : {}),
        ...(this.client.version ? { version: this.client.version } : {}),
        ...(this.client.account ? { account: this.client.account } : {}),
      };
    } catch (error) {
      const code = error instanceof LocalAgentError ? error.code : 'LOCAL_AGENT_PROTOCOL_ERROR';
      return {
        status:
          code === 'LOCAL_AGENT_NOT_INSTALLED'
            ? 'not_installed'
            : code === 'LOCAL_AGENT_LOGIN_REQUIRED'
              ? 'login_required'
              : 'unavailable',
        message: new LocalAgentError(code).message,
      };
    } finally {
      await this.close();
    }
  }

  async *run(input: NativeAgentRunInput): AsyncGenerator<NativeAgentEvent> {
    this.adapter.resetRun();
    const events: NativeAgentEvent[] = [];
    let wake: (() => void) | undefined;
    let failure: LocalAgentError | undefined;
    let terminal = false;
    const fail = (error: LocalAgentError) => {
      failure ??= error;
      wake?.();
    };
    const emit = (event: NativeAgentEvent) => {
      if (terminal || failure) return;
      if (events.length >= 256) {
        fail(new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'));
        return;
      }
      if (event.type === 'completed' || event.type === 'cancelled') terminal = true;
      events.push(event);
      wake?.();
    };
    const abort = () => this.cancel();
    input.signal?.addEventListener('abort', abort, { once: true });
    try {
      if (input.signal?.aborted) {
        yield { type: 'cancelled' };
        return;
      }
      const accountFingerprint = await this.client.connect();
      if (input.accountFingerprint && input.accountFingerprint !== accountFingerprint)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      this.client.setHandlers({ onFailure: fail });
      const config = {
        ...codexMcpServersFromSessionTools(input.sessionTools),
        ...(input.mcp
          ? {
              'mcp_servers.memoflow': {
                url: input.mcp.url,
                http_headers: { Authorization: `Bearer ${input.mcp.token}` },
              },
            }
          : {}),
      };
      // on-request plus MemoFlow's relay handles approvals; edits are accepted only in edits mode.
      const policy =
        CODEX_RUNTIME_POLICY[
          input.runtimeMode === 'auto'
            ? 'approval-required'
            : (input.runtimeMode ?? 'approval-required')
        ];
      const response = threadSchema.parse(
        await this.client.request(input.nativeSessionId ? 'thread/resume' : 'thread/start', {
          ...(input.nativeSessionId ? { threadId: input.nativeSessionId } : {}),
          model: input.modelId,
          cwd: this.client.wslTarget?.cwd ?? this.cwd,
          config,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandbox: policy.sandbox,
        }),
      );
      if (input.nativeSessionId && input.nativeSessionId !== response.thread.id)
        throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
      this.adapter.bindThread(response.thread.id);
      yield { type: 'session', nativeSessionId: response.thread.id, accountFingerprint };
      if (this.adapter.isCancelled) {
        yield { type: 'cancelled' };
        return;
      }
      this.client.setHandlers({
        onFailure: fail,
        onRequest: (request) => this.adapter.handleRequest(request, emit),
        onNotification: (method, params) => {
          try {
            this.adapter.handleNotification(method, params, emit);
          } catch (error) {
            fail(
              error instanceof LocalAgentError
                ? error
                : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR'),
            );
          }
        },
      });
      if (input.beforePrompt) await input.beforePrompt();
      const turn = turnSchema.parse(
        await this.client.request('turn/start', {
          threadId: response.thread.id,
          approvalPolicy: policy.approvalPolicy,
          approvalsReviewer: policy.approvalsReviewer,
          sandboxPolicy:
            policy.sandboxType === 'workspaceWrite'
              ? {
                  type: policy.sandboxType,
                  writableRoots: [this.client.wslTarget?.cwd ?? this.cwd],
                  networkAccess: false,
                }
              : { type: policy.sandboxType },
          model: input.modelId,
          ...(input.modelOptions?.reasoningEffort
            ? { effort: input.modelOptions.reasoningEffort }
            : {}),
          ...(input.modelOptions?.serviceTier
            ? { serviceTierForTurn: input.modelOptions.serviceTier }
            : {}),
          input: [
            { type: 'text', text: input.content },
            ...(input.attachments ?? [])
              .filter((attachment) => attachment.image)
              .map((attachment) => ({ type: 'localImage', path: attachment.path })),
          ],
          ...(input.additionalContext ? { additionalContext: input.additionalContext } : {}),
        }),
      );
      const bound = this.adapter.boundTurnId;
      if (bound && turn.turn.id !== bound) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
      this.adapter.bindTurn(turn.turn.id);
      while (true) {
        if (failure) throw failure;
        const event = events.shift();
        if (event) {
          yield event;
          if (event.type === 'completed' || event.type === 'cancelled') return;
        } else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
    } catch (error) {
      if (this.adapter.isCancelled || input.signal?.aborted) yield { type: 'cancelled' };
      else
        throw error instanceof LocalAgentError
          ? error
          : new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    } finally {
      input.signal?.removeEventListener('abort', abort);
      this.client.clearHandlers();
      await this.close();
    }
  }

  respond(requestId: string, response: NativeResponse): boolean {
    return this.adapter.respond(requestId, response);
  }

  cancel(): void {
    this.adapter.markCancelled();
    if (this.adapter.boundThreadId && this.adapter.boundTurnId) {
      void Promise.resolve(
        this.client.request('turn/interrupt', {
          threadId: this.adapter.boundThreadId,
          turnId: this.adapter.boundTurnId,
        }),
      ).catch(() => undefined);
      this.cancelTimer ??= setTimeout(() => {
        void this.close();
      }, 1000);
    } else void this.close();
  }

  async close(): Promise<void> {
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    await this.client.close();
  }

  diagnostics(): { ignoredEvents: number; duplicateDeltas: number } {
    return this.adapter.diagnostics();
  }
}

/** Provider factory: the runtime's Codex branch delegates here. */
export function createCodexDriver(
  connection: LocalAgentConnection,
  cwd: string,
  makeTransport?: CodexTransportFactory,
): CodexDriver {
  return new CodexDriver(connection, cwd, makeTransport);
}

export function isCodexConnection(connection: LocalAgentConnection): boolean {
  return connection.driver === CODEX_DRIVER_KIND;
}
