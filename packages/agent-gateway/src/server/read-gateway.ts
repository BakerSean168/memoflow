import { registerGoalPlanTools } from './register-goal-plan-tools';
import { registerWorkflowGuides } from './register-workflow-guides';
import { MEMOFLOW_WORKFLOW_INSTRUCTIONS } from '../workflow-guides';
import { registerWriteTools } from './register-write-tools';
import { createHash } from 'node:crypto';
import type { GatewayAssistedPort, GatewayWritePort } from '../ports';
import { registerReadTools, type ReadToolCall } from './register-read-tools';
import {
  gatewayToolAccess,
  gatewayToolNames,
  isGatewayTool,
  isGatewayWriteEffect,
} from '../tool-scope';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ExecutionContext, RequestContext } from '@memoflow/transport-contracts';
import {
  GatewayReadError,
  GatewayPermissionDeniedError,
  type GatewayAuditEvent,
  type GatewayDiagnostic,
  type GatewayCredentialPort,
  type GoalReadPort,
  type NotificationReadPort,
  type TaskReadPort,
  type LabelReadPort,
  type RoutineReadPort,
  type ScheduleReadPort,
  type RelationReadPort,
} from '../ports';

interface Options {
  readonly enabled: boolean;
  readonly toolCheckpoint: import('../ports').GatewayToolCheckpoint;
  readonly writes?: GatewayWritePort;
  readonly assisted?: GatewayAssistedPort;
  /** OAuth write/assisted calls; `EAG_OAUTH_WRITE_ENABLED=1` only. */
  readonly oauthWrites?: boolean;
  readonly audience: string;
  readonly trustedOrigins: readonly string[];
  readonly cursorSecret: string;
  readonly credentials: GatewayCredentialPort;
  readonly resourceMetadataUrl?: string;
  readonly goals: GoalReadPort;
  readonly tasks?: TaskReadPort;
  readonly labels?: LabelReadPort;
  readonly notifications?: NotificationReadPort;
  readonly assistantConversation?: import('../ports').AssistantConversationReadPort;
  readonly agents?: import('../ports').AgentArchiveReadPort;
  readonly routines?: RoutineReadPort;
  readonly schedules?: ScheduleReadPort;
  readonly relations?: RelationReadPort;
  readonly audit: (event: GatewayAuditEvent) => void;
  readonly timeoutMs?: number;
  readonly diagnose?: (event: GatewayDiagnostic) => void;
  readonly consumeOwnerQuota: (identityId: string) => Promise<boolean>;
}
/** Required scope metadata for the auth challenge, or a conservative default. */
function challengeScope(name: string): string {
  return (isGatewayTool(name) && gatewayToolAccess(name)?.scope) || 'goals:read tasks:read ai:read';
}
/** Effect class used by the write recheck and audit log. */
function toolEffectIsWrite(name: string): boolean {
  const access = isGatewayTool(name) ? gatewayToolAccess(name) : undefined;
  return access !== undefined && isGatewayWriteEffect(access.effect);
}
/**
 * Routine writes publish only when the host bound that owner operation. The
 * catalog owns scope/effect; this owns the port binding gate for routine
 * writes whose port is optional on {@link GatewayWritePort}.
 */
const ROUTINE_WRITE_METHODS: Readonly<Record<string, keyof GatewayWritePort>> = {
  routine_create: 'routineCreate',
  routine_update: 'routineUpdate',
  routine_delete: 'routineDelete',
  routine_pause: 'routinePause',
  routine_override: 'routineOverride',
};

/**
 * Whether the host has bound whatever owner port a tool needs. Scope and
 * effect come from the shared catalog; this only answers "can this deployment
 * serve the tool at all". Retired assisted tools are never available.
 */
function isHostedToolAvailable(name: string, options: Options, mayWrite: boolean): boolean {
  if (!isGatewayTool(name)) return false;
  const access = gatewayToolAccess(name);
  if (!access || access.effect === 'assisted') return false;
  const writeEffect = isGatewayWriteEffect(access.effect);
  if (writeEffect && (!options.writes || !mayWrite)) return false;
  const routineWrite = ROUTINE_WRITE_METHODS[name];
  if (routineWrite && !options.writes?.[routineWrite]) return false;
  if (!writeEffect) {
    if (name.startsWith('task_') && !options.tasks) return false;
    if (name.startsWith('label_') && !options.labels) return false;
    if (name.startsWith('ai_conversation_') && !options.assistantConversation) return false;
    if (name.startsWith('ai_agent_') && !options.agents) return false;
    if (name.startsWith('routine_') && !options.routines) return false;
    if (name.startsWith('notification_') && !options.notifications) return false;
    if (name.startsWith('schedule_') && !options.schedules) return false;
  }
  if (name === 'goal_plan_apply' && !options.writes) return false;
  return true;
}

/**
 * The one admission decision shared by discovery, direct calls, plan steps and
 * the write recheck: a tool is served only when the host bound its port and the
 * credential carries its required scope.
 */
function isToolAdmitted(
  name: string,
  options: Options,
  scopes: readonly string[],
  mayWrite: boolean,
): boolean {
  if (!isHostedToolAvailable(name, options, mayWrite)) return false;
  const access = gatewayToolAccess(name);
  return !access?.scope || scopes.includes(access.scope);
}
const MAX_BYTES = 256 * 1024;
class ControlledError extends GatewayReadError {}
async function boundedBody(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
  code: 'REQUEST_TOO_LARGE' | 'RESPONSE_TOO_LARGE' = 'REQUEST_TOO_LARGE',
): Promise<string> {
  const reader = body?.getReader();
  if (!reader) return '';
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new ControlledError(code);
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function within<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new ControlledError('TIMEOUT');
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        cancel = () => reject(new ControlledError('TIMEOUT'));
        signal.addEventListener('abort', cancel, { once: true });
      }),
    ]);
  } finally {
    if (cancel) signal.removeEventListener('abort', cancel);
  }
}

/**
 * Creates the concrete Goal/Task hosted read MCP adapter. Credentials are checked on
 * every HTTP attempt and again immediately before each owner invocation.
 * @param options - Host bindings, durable authority and bounded read configuration.
 * @returns A fetch adapter accepting the host's canonical RequestContext.
 */
export function createReadGateway(options: Options) {
  if (options.enabled && Buffer.byteLength(options.cursorSecret) < 32)
    throw new Error('Cursor secret must be at least 32 bytes');

  return {
    async fetch(request: Request, requestContext: RequestContext): Promise<Response> {
      const started = Date.now();
      const deadlineAt = requestContext.startedAt + (options.timeoutMs ?? 30000);
      const controller = new AbortController();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
      const budget = { deadlineAt, signal };
      let receiptId: string | undefined;
      let replayed: boolean | undefined;
      let tool: GatewayAuditEvent['tool'] = 'transport';
      let identityId: string | undefined;
      let credentialId: string | undefined;
      let credentialType: 'pat' | 'oauth' | undefined;
      let clientId: string | undefined;
      let consentScopesHash: string | undefined;
      let outcome = 'TRANSPORT_PENDING';
      let scopeDecision: GatewayAuditEvent['scopeDecision'] = 'denied';
      const reject = (status: number, code: string) => {
        outcome = code;
        return Response.json(
          { error: code },
          {
            status,
            headers: {
              'Cache-Control': 'no-store',
              ...(options.resourceMetadataUrl && (status === 401 || code === 'INSUFFICIENT_SCOPE')
                ? {
                    'WWW-Authenticate': `Bearer resource_metadata="${options.resourceMetadataUrl}"${code === 'INSUFFICIENT_SCOPE' ? ', error="insufficient_scope", scope="' + challengeScope(tool) + '"' : ''}`,
                  }
                : {}),
              ...(status === 429 ? { 'Retry-After': '60' } : {}),
            },
          },
        );
      };
      function diagnose(cause: unknown) {
        try {
          options.diagnose?.({
            requestId: requestContext.requestId,
            traceId: requestContext.traceId,
            cause,
          });
        } catch {
          /* Observer failure does not alter a safe public response. */
        }
      }
      try {
        if (!options.enabled) return reject(404, 'DISABLED');
        const origin = request.headers.get('origin');
        if (origin && !options.trustedOrigins.includes(origin)) return reject(403, 'ORIGIN_DENIED');
        if (request.method !== 'POST') return reject(405, 'METHOD_NOT_ALLOWED');
        const auth = request.headers.get('authorization') ?? undefined;
        const principal = await within(
          () => options.credentials.authenticate(auth, requestContext),
          signal,
        );
        if (!principal) return reject(401, 'INVALID_CREDENTIAL');
        identityId = principal.identityId;
        credentialId = principal.credentialId;
        credentialType = principal.credentialType;
        clientId = principal.clientId;
        if (principal.consentScopes)
          consentScopesHash = createHash('sha256')
            .update([...principal.consentScopes].sort().join(' '))
            .digest('hex');
        const oauthWrites = options.oauthWrites === true && principal.credentialType === 'oauth';
        const mayWrite = principal.credentialType === 'pat' || oauthWrites;
        // Admission requires at least one served tool for this principal.
        // The catalog decides which tools exist and their scopes; here we only
        // prove the credential can reach the surface at all.
        const admittedAnyTool = gatewayToolNames().some((name) =>
          isToolAdmitted(name, options, principal.scopes, mayWrite),
        );
        if (!admittedAnyTool) return reject(403, 'INSUFFICIENT_SCOPE');
        scopeDecision = 'allowed';
        if (!(await within(() => options.consumeOwnerQuota(principal.identityId), signal)))
          return reject(429, 'RATE_LIMITED');
        if (
          !(await within(
            () =>
              options.credentials.consumeReadQuota(
                principal.credentialId,
                principal.credentialType,
              ),
            signal,
          ))
        )
          return reject(429, 'RATE_LIMITED');
        const body = await within(() => boundedBody(request.body, signal), signal);
        let invocation = false;
        try {
          const probe = z
            .object({
              method: z.literal('tools/call'),
              params: z.object({ name: z.string() }),
            })
            .safeParse(JSON.parse(body));
          if (probe.success) {
            invocation = true;
            const name = probe.data.params.name;
            if (isGatewayTool(name)) {
              tool = name;
              const access = gatewayToolAccess(name)!;
              // Catalog scope first: a missing scope is a stable 403 with a
              // challenge, regardless of host binding.
              if (access.scope && !principal.scopes.includes(access.scope)) {
                scopeDecision = 'denied';
                return reject(403, 'INSUFFICIENT_SCOPE');
              }
              // Then host binding and credential lane: a tool this deployment
              // cannot serve (retired, unbound port, OAuth writes off) is 404,
              // matching discovery so a hidden tool never executes.
              if (!isHostedToolAvailable(name, options, mayWrite)) {
                scopeDecision = 'denied';
                return reject(404, 'DISABLED');
              }
            }
          }
        } catch {
          /* The SDK owns malformed protocol input. */
        }

        const context: ExecutionContext = {
          ...requestContext,
          identityId: principal.identityId,
        };
        async function call<T>(
          name: Parameters<ReadToolCall>[0],
          requiredScope: Parameters<ReadToolCall>[1],
          operation: () => Promise<T>,
        ) {
          tool = name;
          const planApply = (name as string) === 'goal_plan_apply';
          try {
            // Writes revalidate in the write authority immediately before the
            // receipt transaction; doing it twice would open two pool
            // connections back-to-back for the same call. Read-side tools and
            // the composed plan apply share the permission checkpoint instead
            // (the plan applies its own per-step scope and owner mapping).
            if (!toolEffectIsWrite(name) || planApply) {
              const current = await within(
                () => options.credentials.authenticate(auth, requestContext),
                signal,
              );
              if (
                !current ||
                current.identityId !== context.identityId ||
                current.credentialId !== principal!.credentialId ||
                !current.scopes.includes(requiredScope)
              ) {
                scopeDecision = 'denied';
                throw new ControlledError('FORBIDDEN');
              }
            }
            // The composed plan re-authorizes every step through the
            // credential scopes and the owner's version chain; the shared
            // checkpoint would evaluate the plan tool itself as an
            // unregistered operation and deny every hosted plan.
            const result = await within(
              () =>
                planApply
                  ? operation()
                  : options.toolCheckpoint(principal!, name, operation, {
                      requestId: requestContext.requestId,
                    }),
              signal,
            );
            const serialized = JSON.stringify(result);
            if (Buffer.byteLength(serialized) > MAX_BYTES)
              throw new ControlledError('RESPONSE_TOO_LARGE');
            if (toolEffectIsWrite(name) && result && typeof result === 'object') {
              if ('receiptId' in result && typeof result.receiptId === 'string')
                receiptId = result.receiptId;
              if ('replayed' in result && typeof result.replayed === 'boolean')
                replayed = result.replayed;
            }
            outcome = 'OK';
            return {
              content: [
                {
                  type: 'text' as const,
                  text: toolEffectIsWrite(name)
                    ? 'Owned write completed.'
                    : 'Owned read completed.',
                },
              ],
              structuredContent: result as Record<string, unknown>,
            };
          } catch (error) {
            outcome = error instanceof GatewayReadError ? error.code : 'INTERNAL_ERROR';
            if (outcome === 'FORBIDDEN' || outcome === 'INSUFFICIENT_SCOPE')
              scopeDecision = 'denied';
            if (!(error instanceof GatewayReadError)) diagnose(error);
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text:
                    outcome === 'PERMISSION_DENIED'
                      ? `PERMISSION_DENIED: ${error instanceof GatewayPermissionDeniedError && error.decision === 'ask' ? '此操作需要批准 / This operation requires approval.' : '此操作已被禁止 / This operation is prohibited.'} 请在 MemoFlow 设置 → 应用与访问权限里授权。Authorize this operation in MemoFlow Settings → Apps & Permissions.`
                      : outcome,
                },
              ],
            };
          }
        }
        const handler = createMcpHandler(
          async () => {
            const server = new McpServer(
              { name: 'memoflow-agent-gateway', version: '0.1.0' },
              { capabilities: { tools: {} }, instructions: MEMOFLOW_WORKFLOW_INSTRUCTIONS },
            );
            // One admission filter backs both discovery and direct calls: a
            // tool registers (and therefore is advertised) only when the host
            // bound its port and the credential carries its required scope.
            const admissions: Pick<McpServer, 'registerTool'> = {
              registerTool: ((
                name: string,
                ...rest: Parameters<McpServer['registerTool']>[1][]
              ) => {
                if (!isToolAdmitted(name, options, principal.scopes, mayWrite)) return undefined;
                return (server.registerTool as (n: string, ...args: unknown[]) => unknown)(
                  name,
                  ...rest,
                );
              }) as unknown as McpServer['registerTool'],
            };
            await registerWorkflowGuides(server, () => {
              outcome = 'OK';
            });
            registerReadTools(admissions, options, context, budget, call);
            const authority: import('../ports').GatewayWriteAuthority = {
              connectionId: principal.credentialId,
              credentialType: principal.credentialType,
              clientId: principal.clientId,
              consentScopesHash,
              scopes: principal.scopes,
              authorize: async () => {
                const current = await within(
                  () => options.credentials.authenticate(auth, requestContext),
                  signal,
                );
                const required = isGatewayTool(tool) ? gatewayToolAccess(tool)?.scope : undefined;
                if (
                  !current ||
                  current.identityId !== principal.identityId ||
                  current.credentialId !== principal.credentialId ||
                  current.credentialType !== principal.credentialType ||
                  !required ||
                  !current.scopes.includes(required) ||
                  principal.scopes.some((scope) => !current.scopes.includes(scope))
                )
                  throw new ControlledError('FORBIDDEN');
              },
            };
            if (options.writes && mayWrite)
              registerWriteTools(admissions, options.writes, context, authority, call);
            registerGoalPlanTools(
              admissions,
              options.writes && mayWrite
                ? {
                    writes: options.writes,
                    context,
                    authority,
                    call,
                    signal,
                    deadlineAt,
                  }
                : undefined,
              (name, status) => {
                tool = name;
                outcome = status;
                if (status === 'FORBIDDEN' || status === 'INSUFFICIENT_SCOPE')
                  scopeDecision = 'denied';
              },
            );

            return server;
          },
          { legacy: 'stateless' },
        );
        const response = await within(
          () =>
            handler.fetch(
              new Request(options.audience, {
                method: 'POST',
                headers: request.headers,
                body,
                signal,
              }),
            ),
          signal,
        );
        const responseBody = await within(
          () => boundedBody(response.body, signal, 'RESPONSE_TOO_LARGE'),
          signal,
        );
        if (outcome === 'TRANSPORT_PENDING') {
          if (invocation) {
            outcome = tool === 'transport' ? 'UNKNOWN_TOOL' : 'INVALID_INPUT';
            scopeDecision = 'denied';
          } else outcome = response.ok ? 'PROTOCOL_OK' : 'PROTOCOL_REJECTED';
        }
        response.headers.set('Cache-Control', 'no-store');
        return new Response(responseBody || null, {
          status: response.status,
          headers: response.headers,
        });
      } catch (error) {
        if (error instanceof GatewayReadError && error.code === 'TIMEOUT')
          return reject(504, 'TIMEOUT');
        if (error instanceof ControlledError && error.code === 'REQUEST_TOO_LARGE')
          return reject(413, error.code);
        if (error instanceof ControlledError && error.code === 'RESPONSE_TOO_LARGE')
          return reject(502, error.code);
        diagnose(error);
        return reject(500, 'INTERNAL_ERROR');
      } finally {
        clearTimeout(timer);
        controller.abort();
        try {
          options.audit({
            version: '1',
            effect: toolEffectIsWrite(tool) ? 'write' : 'read',
            receiptId,
            replayed,
            scopeDecision,
            requestId: requestContext.requestId,
            traceId: requestContext.traceId,
            identityId,
            credentialId,
            credentialType,
            clientId,
            consentScopesHash,
            tool,
            outcome,
            durationMs: Date.now() - started,
          });
        } catch {
          /* Audit collection cannot leak input or change response. */
        }
      }
    },
  };
}
