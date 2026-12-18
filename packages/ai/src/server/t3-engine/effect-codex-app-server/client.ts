// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import type {
  LocalAgentAccountSummary,
  LocalAgentConnection,
  LocalAgentModel,
} from '@memoflow/ai-contracts';
import {
  LocalAgentAccountSummarySchema,
  LocalAgentModelOptionValueSchema,
} from '@memoflow/ai-contracts';
import {
  NativeRpcTransport,
  type NativeProcessOptions,
  type NativeServerRequest,
} from '../native-rpc-transport';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { resolveWslTarget, type WslTarget } from '../native-wsl';
import { nativeIdentity } from '../native-identity';
import { CODEX_APP_SERVER_METHODS } from './protocol';
import { createCodexAppServerTransport } from './stdio';

/**
 * Port of T3 `packages/effect-codex-app-server/src/client.ts`'s lifecycle
 * surface, reduced to the MemoFlow transport boundary.
 *
 * What is preserved: one app-server process per client, `initialize` +
 * `initialized` handshake, `account/read` gate, typed request/notify/respond
 * routing, server-request dispatch and the termination callback.
 *
 * What is deliberately not ported: the Effect RPC/schema registry. MemoFlow
 * already validates the confined stdio frames in `NativeRpcTransport`; this
 * client only adds the Codex-specific request schemas it consumes. The
 * generated full schema (`_generated/*`) would duplicate the official SDK's
 * job and pull Effect into the platform.
 */

const accountSchema = z.object({
  account: z
    .object({ type: z.string(), email: z.string().nullish(), planType: z.string().nullish() })
    .nullable(),
  requiresOpenaiAuth: z.boolean(),
});

const catalogSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string(),
        model: z.string(),
        displayName: z.string(),
        supportedReasoningEfforts: z
          .array(z.object({ reasoningEffort: z.string() }))
          .max(20)
          .optional(),
        defaultReasoningEffort: z.string().optional(),
        serviceTiers: z
          .array(z.object({ id: z.string(), name: z.string() }))
          .max(20)
          .optional(),
        additionalSpeedTiers: z.array(z.string()).max(20).optional(),
        defaultServiceTier: z.string().nullable().optional(),
      }),
    )
    .max(200),
  nextCursor: z.string().nullable().optional(),
});

const optionValue = LocalAgentModelOptionValueSchema;

function validOption(value: string): boolean {
  return optionValue.safeParse(value).success;
}

/** Handshake metadata is untrusted; expose only a recognized Codex CLI version. */
export function codexVersion(handshake: unknown): string | undefined {
  const parsed = z.object({ userAgent: z.string().max(240).optional() }).safeParse(handshake);
  if (!parsed.success) return undefined;
  return parsed.data.userAgent?.match(
    /\bcodex(?:[-_](?:cli|app[-_]?server))?[\/ ]v?(\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?)/iu,
  )?.[1];
}

export type CodexTransportFactory = (options: NativeProcessOptions) => NativeRpcTransport;

export interface CodexAppServerHandlers {
  onRequest?: (request: NativeServerRequest) => void;
  onNotification?: (method: string, params: unknown) => void;
  onFailure?: (error: LocalAgentError) => void;
}

export class CodexAppServerClient {
  private transport?: NativeRpcTransport;
  private closing = false;
  wslTarget?: WslTarget;
  version?: string;
  account?: LocalAgentAccountSummary;

  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    private readonly makeTransport: CodexTransportFactory = createCodexAppServerTransport,
  ) {}

  async connect(): Promise<string> {
    const wsl = await resolveWslTarget(this.connection, this.cwd);
    if (this.closing) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
    this.wslTarget = wsl;
    const transport = this.makeTransport({
      executable: this.connection.executablePath,
      args: ['app-server', '--listen', 'stdio://'],
      cwd: this.cwd,
      ...(wsl ? { wsl } : {}),
      env: {
        ...process.env,
        ...(this.connection.homePath ? { CODEX_HOME: this.connection.homePath } : {}),
      },
    });
    this.transport = transport;
    this.account = undefined;
    this.version = codexVersion(
      await transport.request(CODEX_APP_SERVER_METHODS.initialize, {
        clientInfo: { name: 'memoflow', title: 'MemoFlow', version: '1' },
        capabilities: { experimentalApi: true },
      }),
    );
    transport.notify(CODEX_APP_SERVER_METHODS.initialized);
    const account = accountSchema.parse(
      await transport.request(CODEX_APP_SERVER_METHODS.accountRead, { refreshToken: false }),
    );
    if (account.requiresOpenaiAuth && !account.account)
      throw new LocalAgentError('LOCAL_AGENT_LOGIN_REQUIRED');
    if (account.account) {
      const { type, email, planType } = account.account;
      const safeType: LocalAgentAccountSummary['type'] =
        type === 'chatgpt' ? 'chatgpt' : type === 'apiKey' ? 'api_key' : 'other';
      const summary: LocalAgentAccountSummary = { type: safeType };
      const verifiedEmail = LocalAgentAccountSummarySchema.shape.email.safeParse(email);
      if (verifiedEmail.success && verifiedEmail.data) summary.email = verifiedEmail.data;
      const verifiedPlan = LocalAgentAccountSummarySchema.shape.planType.safeParse(
        planType?.toLowerCase(),
      );
      if (safeType === 'chatgpt' && verifiedPlan.success && verifiedPlan.data)
        summary.planType = verifiedPlan.data;
      this.account = summary;
    }
    // Display-only plan metadata must not change an existing session identity fingerprint.
    return nativeIdentity(
      'codex',
      this.connection.homePath,
      account.account
        ? {
            type: account.account.type,
            ...(account.account.email ? { email: account.account.email } : {}),
          }
        : null,
      wsl?.distribution,
    );
  }

  /** Read the live model catalog; pagination is bounded and cycle-checked. */
  async readModels(): Promise<LocalAgentModel[]> {
    const models: LocalAgentModel[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const result = catalogSchema.parse(
        await this.request(CODEX_APP_SERVER_METHODS.modelList, {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        }),
      );
      models.push(
        ...result.data.map((model) => {
          const reasoningEfforts = [
            ...new Set(
              (model.supportedReasoningEfforts ?? [])
                .map((option) => option.reasoningEffort)
                .filter(validOption),
            ),
          ];
          const serviceTiers = (
            model.serviceTiers ?? (model.additionalSpeedTiers ?? []).map((id) => ({ id, name: id }))
          ).filter((tier) => validOption(tier.id) && tier.name.length <= 100);
          return {
            id: model.model,
            name: model.displayName,
            ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
            ...(model.defaultReasoningEffort &&
            reasoningEfforts.includes(model.defaultReasoningEffort)
              ? { defaultReasoningEffort: model.defaultReasoningEffort }
              : {}),
            ...(serviceTiers.length ? { serviceTiers } : {}),
            ...(model.defaultServiceTier &&
            serviceTiers.some((tier) => tier.id === model.defaultServiceTier)
              ? { defaultServiceTier: model.defaultServiceTier }
              : {}),
          };
        }),
      );
      cursor = result.nextCursor ?? undefined;
      if (models.length > 2000 || (cursor && cursors.has(cursor)))
        throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  }

  request(method: string, params: unknown): Promise<unknown> {
    return this.transport!.request(method, params);
  }

  notify(method: string, params?: unknown): void {
    this.transport?.notify(method, params);
  }

  respond(id: string | number, value: unknown): void {
    this.transport?.respond(id, value);
  }

  rejectRequest(id: string | number): void {
    this.transport?.rejectRequest(id);
  }

  setHandlers(handlers: CodexAppServerHandlers): void {
    if (!this.transport) return;
    this.transport.onRequest = handlers.onRequest
      ? (request) => handlers.onRequest?.(request)
      : undefined;
    this.transport.onNotification = handlers.onNotification;
    this.transport.onFailure = handlers.onFailure;
  }

  clearHandlers(): void {
    if (!this.transport) return;
    this.transport.onRequest = undefined;
    this.transport.onNotification = undefined;
    this.transport.onFailure = undefined;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.transport?.close();
  }
}
