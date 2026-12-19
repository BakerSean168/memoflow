import type {
  LocalAgentExecutionFailure,
  LocalAgentRequestResponse,
  LocalGatewayAuditRecord,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  PermissionCommand,
  PermissionSnapshot,
} from '@memoflow/ai-contracts';
import { createLogger } from '@memoflow/utils/logger';
import { LocalAgentError } from '../../shared/local-agent-error';
import { AntigravityLoginManager } from './drivers/antigravity-login';
import type {
  ActiveRun,
  AdmissionQueue,
  Driver,
  LocalAgentRuntimeOptions,
  ObservedNativeCatalog,
  ProbeOutcome,
} from './runtime-types';

const logger = createLogger('LocalAgentRuntime');

/**
 * Bridge-level MCP controls, permission/approval responses, cancellation and
 * Profile disposal — the facade's inbound control surface.
 *
 * Split from the former local-agent runtime for #1677 Phase 3. State stays on
 * the runtime class; every function receives the same context object.
 */
export interface RuntimeControlContext {
  readonly options: LocalAgentRuntimeOptions;
  readonly runs: Map<string, ActiveRun>;
  readonly probes: Set<Pick<Driver, 'cancel' | 'close'>>;
  readonly probeFlights: Map<string, { promise: ProbeOutcome; full: boolean }>;
  readonly refreshQueue: Map<string, { identityId: string; connectionId: string }>;
  readonly nextAttemptAt: Map<string, number>;
  readonly failureStreak: Map<string, number>;
  readonly backgroundWork: Set<Promise<unknown>>;
  readonly probeSlots: AdmissionQueue;
  readonly runSlots: AdmissionQueue;
  readonly storageWork: Set<Promise<unknown>>;
  readonly executionFailures: Map<string, { context: string; failure: LocalAgentExecutionFailure }>;
  readonly nativeCatalogObservations: Map<string, ObservedNativeCatalog>;
  readonly conversationLocks: Map<string, Promise<void>>;
  readonly logins: AntigravityLoginManager;
  stopped: boolean;
  disposing?: Promise<void>;
  assertActive(): void;
  persist<T>(work: () => Promise<T>): Promise<T>;
  cancel(run: ActiveRun): void;
}

export async function permissions(
  ctx: RuntimeControlContext,
  owner: string,
  command: PermissionCommand,
): Promise<PermissionSnapshot> {
  ctx.assertActive();
  if (!ctx.options.bridge?.permissions) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return ctx.options.bridge.permissions(owner, command);
}

export async function start(ctx: RuntimeControlContext): Promise<void> {
  if (ctx.stopped) return;
  try {
    await ctx.options.bridge?.start?.();
  } catch (error) {
    // An unavailable loopback host must not take down built-in chat or the
    // local Agent list; the bridge reports itself as unavailable instead.
    logger.warn('Local MCP bridge failed to start', error);
  }
}

export async function mcpEndpoint(ctx: RuntimeControlContext): Promise<LocalMcpEndpoint | null> {
  ctx.assertActive();
  if (!ctx.options.bridge?.endpoint) return null;
  return ctx.options.bridge.endpoint();
}

export async function listMcpClients(
  ctx: RuntimeControlContext,
  owner: string,
): Promise<LocalMcpClient[]> {
  ctx.assertActive();
  if (!ctx.options.bridge?.listMcpClients) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return ctx.options.bridge.listMcpClients(owner);
}

export async function createMcpClient(
  ctx: RuntimeControlContext,
  owner: string,
  input: LocalMcpClientCreate,
): Promise<LocalMcpClientCredential> {
  ctx.assertActive();
  if (!ctx.options.bridge?.createMcpClient) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return ctx.options.bridge.createMcpClient(owner, input);
}

export async function revokeMcpClient(
  ctx: RuntimeControlContext,
  owner: string,
  id: string,
): Promise<LocalMcpClient> {
  ctx.assertActive();
  if (!ctx.options.bridge?.revokeMcpClient) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return ctx.options.bridge.revokeMcpClient(owner, id);
}

export async function callOwnerDraftTool(
  ctx: RuntimeControlContext,
  identityId: string,
  input: { conversationId: string; runId: string; connectionId: string },
  name: 'task_draft_list' | 'task_draft_apply' | 'task_draft_discard',
  args: Record<string, unknown>,
): Promise<unknown> {
  ctx.assertActive();
  const run = ctx.runs.get(input.runId);
  if (
    !run ||
    run.identityId !== identityId ||
    run.conversationId !== input.conversationId ||
    run.connectionId !== input.connectionId ||
    run.abort.signal.aborted ||
    !run.grant
  )
    throw new LocalAgentError('LOCAL_AGENT_PERMISSION_DENIED');
  if (!ctx.options.bridge?.callOwnerDraftTool) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return ctx.options.bridge.callOwnerDraftTool(run.grant, name, args, run.abort.signal);
}

export async function listGatewayAudit(
  ctx: RuntimeControlContext,
  owner: string,
  limit?: number,
): Promise<LocalGatewayAuditRecord[]> {
  ctx.assertActive();
  if (!ctx.options.bridge?.listGatewayAudit) return [];
  return ctx.options.bridge.listGatewayAudit(owner, limit);
}

export function respond(
  ctx: RuntimeControlContext,
  identityId: string,
  input: LocalAgentRequestResponse,
): boolean {
  ctx.assertActive();
  const run = ctx.runs.get(input.runId);
  if (
    run &&
    run.identityId === identityId &&
    run.conversationId === input.conversationId &&
    !run.abort.signal.aborted &&
    input.response.type === 'permission'
  ) {
    const approval = run.businessApprovals?.get(input.requestId);
    if (approval) {
      approval(input.response.decision);
      return true;
    }
  }
  if (
    !run ||
    run.identityId !== identityId ||
    run.conversationId !== input.conversationId ||
    run.abort.signal.aborted ||
    (input.response.type === 'permission' &&
      !['approve_once', 'decline'].includes(input.response.decision)) ||
    !run.driver?.respond(input.requestId, input.response)
  )
    return false;
  return true;
}

export function cancelRun(
  ctx: RuntimeControlContext,
  input: { identityId: string; runId: string },
): boolean {
  const run = ctx.runs.get(input.runId);
  if (!run || run.identityId !== input.identityId) return false;
  cancel(ctx, run);
  return true;
}

export function cancel(ctx: RuntimeControlContext, run: ActiveRun) {
  run.grant?.revoke();
  run.abort.abort();
  run.driver?.cancel();
}

export function dispose(ctx: RuntimeControlContext): Promise<void> {
  ctx.stopped = true;
  ctx.executionFailures.clear();
  ctx.nativeCatalogObservations.clear();
  ctx.refreshQueue.clear();
  ctx.nextAttemptAt.clear();
  ctx.failureStreak.clear();
  // Waiting discovery and turns must observe the closed Profile instead of hanging.
  ctx.probeSlots.wakeAll();
  ctx.runSlots.wakeAll();
  ctx.disposing ??= (async () => {
    const runs = [...ctx.runs.values()];
    for (const run of runs) cancel(ctx, run);
    for (const probe of ctx.probes) probe.cancel();
    await ctx.logins.dispose();
    await ctx.options.bridge?.dispose();
    await Promise.allSettled(
      [...ctx.probes, ...runs.flatMap((run) => (run.driver ? [run.driver] : []))].map((driver) =>
        driver.close(),
      ),
    );
    // A UI consumer may stop advancing its generator at any yield. Resource
    // disposal must not depend on it requesting another event. The stopped
    // fence rejects resumed generators before they touch the Profile database.
    await Promise.allSettled(runs.map((run) => run.cleanupAttachments?.()));
    await Promise.allSettled([...ctx.storageWork, ...ctx.backgroundWork]);
    ctx.runs.clear();
  })();
  return ctx.disposing;
}
