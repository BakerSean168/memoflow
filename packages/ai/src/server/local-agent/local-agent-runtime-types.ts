import type {
  MemoryContextSection,
  MemoryDeliveryReceipt,
  MemoryFailure,
  MemoryRef,
  BusinessApproval,
  BusinessApprovalDecision,
  PermissionCommand,
  PermissionSnapshot,
  AssistantRuntimeItemView,
  AssistantRuntimeMessageView,
  AIChatPermissionMode,
  LocalAgentConnection,
  LocalAgentDriver,
  LocalAgentStatus,
  LocalAgentModelOptions,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  LocalGatewayAuditRecord,
  AssistantRuntimeSelectedEntity,
  AssistantRuntimeAttachment,
} from '@memoflow/ai-contracts';
import type {
  MemoryTurnContext,
  MemoryTurnItem,
  MemoryTurnPort,
} from '../application/ports/memory.port';
import type { LocalAgentRepository } from '../infrastructure/adapters/powersync/local-agent.repository';
import {
  MemoryContextSectionSchema,
  MemoryFailureSchema,
  MemorySourceDescriptorSchema,
  LocalAgentDriverSchema,
  LocalAgentStatusSchema,
} from '@memoflow/ai-contracts';
import { z } from 'zod';
import type { NativeAgentEvent, NativeAgentItem } from './native-events';
import { omittedMemoryReceipt } from './native-context';
import type { LocalAgentDriverRuntime } from './agent-driver-catalog';
import type { AgentProviderRegistry } from './provider-core/provider-registry';
import type { HandoffItem } from './native-handoff';
import { buildContextHandoff } from './native-handoff';
import { LocalAgentError } from '../../shared/local-agent-error';
import { nativeIdentity } from './native-identity';

/**
 * Local-agent runtime types, host options, policy constants and shared
 * admission/catalog primitives.
 *
 * Split from `local-agent-runtime.ts` for #1677 Phase 3. The facade
 * re-exports the public surface unchanged; lifecycle and catalog modules
 * import these declarations instead of the runtime class module.
 */

// Discovery, persistence, readback and handoff must hash the same provider Home.
export function connectionIdentity(connection: LocalAgentConnection) {
  return nativeIdentity(connection.driver, connection.homePath, null, connection.wslDistribution);
}

/** Keep Provider backpressure while accepting MCP requests during a pending native next(). */
export async function* mergeRunEvents(
  native: AsyncIterable<NativeAgentEvent>,
  business: AsyncIterable<NativeAgentEvent>,
): AsyncGenerator<NativeAgentEvent> {
  const provider = native[Symbol.asyncIterator]();
  const approvals = business[Symbol.asyncIterator]();
  const nextProvider = () =>
    provider.next().then((result) => ({ source: 'provider' as const, result }));
  const nextApproval = () =>
    approvals.next().then((result) => ({ source: 'approval' as const, result }));
  let providerEvent = nextProvider();
  let approvalEvent = nextApproval();
  for (;;) {
    const { source, result } = await Promise.race([providerEvent, approvalEvent]);
    if (result.done) return;
    yield result.value;
    if (source === 'provider') providerEvent = nextProvider();
    else approvalEvent = nextApproval();
  }
}

/** Every driver the runtime hosts; see `agent-driver-catalog.ts`. */
export type Driver = LocalAgentDriverRuntime;

export const RUNTIME_ITEM_MAX = 256;
export const RUNTIME_ITEM_TEXT_MAX = 200_000;

/** Stable local item identity: the same persisted run always yields the same id. */
export function runtimeItemId(runId: string, providerItemId: string): string {
  return `${runId}:${providerItemId}`.slice(0, 512);
}

export function nativeItemView(runId: string, item: NativeAgentItem): AssistantRuntimeItemView {
  return {
    itemId: runtimeItemId(runId, item.itemId),
    runId,
    providerItemId: item.itemId,
    ...(item.turnId ? { turnId: item.turnId } : {}),
    ordinal: item.ordinal,
    kind: item.kind,
    phase: item.phase,
    status: item.status,
    content: item.text ?? '',
    ...(item.detail ? { detail: item.detail } : {}),
  };
}

export function orderedItems(assistant: AssistantRuntimeMessageView): AssistantRuntimeItemView[] {
  return (assistant.items ??= []).sort(
    (left, right) => left.ordinal - right.ordinal || left.itemId.localeCompare(right.itemId),
  );
}

/** Insert or merge one item, keeping a single entry per stable id. */
export function upsertRuntimeItem(
  assistant: AssistantRuntimeMessageView,
  view: AssistantRuntimeItemView,
  authoritative: boolean,
): AssistantRuntimeItemView {
  const items = assistant.items ?? (assistant.items = []);
  const existing = items.findIndex((item) => item.itemId === view.itemId);
  if (existing >= 0) {
    const previous = items[existing]!;
    items[existing] = {
      ...previous,
      ...view,
      // A running frame never clears text already streamed for this item.
      content: authoritative || view.content ? view.content : previous.content,
    };
  } else {
    if (items.length >= RUNTIME_ITEM_MAX) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    items.push(view);
  }
  orderedItems(assistant);
  return items.find((item) => item.itemId === view.itemId)!;
}

export function appendRuntimeItemDelta(
  assistant: AssistantRuntimeMessageView,
  runId: string,
  native: {
    itemId: string;
    kind: AssistantRuntimeItemView['kind'];
    phase: AssistantRuntimeItemView['phase'];
    ordinal: number;
    turnId?: string;
  },
  delta: string,
): AssistantRuntimeItemView {
  const view: AssistantRuntimeItemView = {
    itemId: runtimeItemId(runId, native.itemId),
    runId,
    providerItemId: native.itemId,
    ...(native.turnId ? { turnId: native.turnId } : {}),
    ordinal: native.ordinal,
    kind: native.kind,
    phase: native.phase,
    status: 'running',
    content: '',
  };
  const item = upsertRuntimeItem(assistant, view, false);
  item.content += delta;
  if (item.content.length > RUNTIME_ITEM_TEXT_MAX)
    throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
  return item;
}

/** Legacy `content` mirrors ordered assistant text so old consumers stay correct. */
export function syncAssistantContent(assistant: AssistantRuntimeMessageView) {
  if (!assistant.items?.length) return;
  const content = orderedItems(assistant)
    .filter((item) => item.kind === 'assistant_text')
    .map((item) => item.content)
    .join('');
  if (content.length > 200_000) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
  assistant.content = content;
}

export interface LocalAgentToolGrant {
  url: string;
  token: string;
  toolNames?: readonly string[];
  revoke(): void;
}
export interface LocalAgentToolBridgePort {
  open(input: {
    identityId: string;
    connectionId: string;
    conversationId: string;
    runId: string;
    handoffItems?: ReadonlyMap<string, HandoffItem>;
    goalIntent?: string;
    permissionMode?: AIChatPermissionMode;
    requestApproval?: (
      toolName: string,
      signal: AbortSignal,
      business?: BusinessApproval,
    ) => Promise<boolean | BusinessApprovalDecision>;
  }): Promise<LocalAgentToolGrant>;
  permissions?(owner: string, command: PermissionCommand): Promise<PermissionSnapshot>;
  /** Bind the Profile-local MCP host (not tied to a run). */
  start?(): Promise<void>;
  endpoint?(): Promise<LocalMcpEndpoint>;
  listMcpClients?(owner: string): Promise<LocalMcpClient[]>;
  createMcpClient?(owner: string, input: LocalMcpClientCreate): Promise<LocalMcpClientCredential>;
  revokeMcpClient?(owner: string, id: string): Promise<LocalMcpClient>;
  listGatewayAudit?(owner: string, limit?: number): Promise<LocalGatewayAuditRecord[]>;
  dispose(): Promise<void>;
}

export interface ActiveRun {
  cleanupAttachments?: () => Promise<void>;
  identityId: string;
  conversationId: string;
  connectionId?: string;
  modelId?: string;
  accountContext?: string;
  runId: string;
  driver?: Driver;
  grant?: LocalAgentToolGrant;
  abort: AbortController;
  businessApprovals?: Map<string, (approved: BusinessApprovalDecision) => void>;
}

export interface LocalAgentRuntimeOptions {
  store: LocalAgentRepository;
  cwd: string;
  isActive?: () => boolean;
  bridge?: LocalAgentToolBridgePort;
  memoryTurn?: MemoryTurnPort;
  /** Resolve the active Profile and registered instance for this owner and native connection. */
  resolveMemoryScope?: (
    identityId: string,
    connectionId: string,
  ) => Promise<Pick<MemoryTurnContext, 'profileId' | 'agentInstanceId' | 'agentKey'> | undefined>;
  createDriver?: (connection: LocalAgentConnection, cwd: string) => Driver;
  /**
   * Resolve a host-vault credential handle for a user-added ACP Agent.
   *
   * The value is used only to build that Agent's process environment and is
   * never stored, logged or returned. Without it, a custom Agent that declares a
   * credential reports `login_required` instead of running unauthenticated.
   */
  resolveCredential?: (identityId: string, credentialRef: string) => Promise<string | null>;
  /**
   * Provider kinds this host can build. Defaults to the full built-in set; a
   * host or a test may supply a narrower registry, and an unregistered kind is
   * unavailable instead of being built by a fallback branch.
   */
  providers?: AgentProviderRegistry;
  /** Directory change push; only content changes are emitted, never timestamp-only updates. */
  onSnapshotChange?: (change: LocalAgentSnapshotChange) => void;
}

export type MessageInput = {
  identityId: string;
  conversationId: string;
  content: string;
  modelId?: string;
  permissionMode?: AIChatPermissionMode;
  modelOptions?: LocalAgentModelOptions;
  memoryRefs?: readonly MemoryRef[];
  selectedEntities?: readonly AssistantRuntimeSelectedEntity[];
  attachments?: readonly AssistantRuntimeAttachment[];
  signal?: AbortSignal;
};

export function omittedMemory(
  refs: readonly MemoryRef[],
  reason: MemoryFailure['status'] | 'send_failed' | 'budget',
): MemoryDeliveryReceipt {
  return omittedMemoryReceipt(refs.length, reason);
}

export class MemorySelectionError extends LocalAgentError {
  constructor(readonly receipt: MemoryDeliveryReceipt) {
    super('LOCAL_AGENT_REQUEST_EXPIRED');
    this.message =
      'Selected memory could not be verified. Select it again or remove it before sending.';
  }
}

/** Pin a copy of the exact preview. Never accept replacement content, reordered refs or private source labels. */
export function checkedPreviews(
  refs: readonly MemoryRef[],
  items: readonly MemoryTurnItem[],
  pinned?: readonly MemoryContextSection[],
): MemoryContextSection[] {
  const previews: MemoryContextSection[] = [];
  const receipt = omittedMemory(refs, 'send_failed');
  for (const [index, ref] of refs.entries()) {
    const item = items[index];
    if (items.length !== refs.length || item?.ref !== ref) {
      receipt.items[index] = { status: 'omitted', reason: 'conflict' };
    } else if (item.status !== 'resolved') {
      const reason = MemoryFailureSchema.shape.status.safeParse(item.status);
      receipt.items[index] = { status: 'omitted', reason: reason.success ? reason.data : 'failed' };
    } else {
      const section = MemoryContextSectionSchema.safeParse(item.section);
      if (
        !section.success ||
        !MemorySourceDescriptorSchema.shape.sourceId.safeParse(section.data.source).success ||
        (pinned && JSON.stringify(section.data) !== JSON.stringify(pinned[index]))
      ) {
        receipt.items[index] = { status: 'omitted', reason: 'conflict' };
      } else {
        previews.push(section.data);
      }
    }
  }
  // No implicit consent to proceed with a stale or revoked selection.
  if (previews.length !== refs.length) throw new MemorySelectionError(receipt);
  return previews;
}

export type ConversationInput = { identityId: string; conversationId: string };

// T3-inspired Provider snapshot: only public model metadata is persisted in
// this Desktop Profile's storage. Authentication and execution are ALWAYS native.
/** A snapshot older than this is stale: reads still serve it, but schedule a refresh. */
export const SNAPSHOT_SOFT_TTL_MS = 5 * 60_000;
/** Minimum spacing between two background refresh attempts for the same key. */
export const REFRESH_MIN_INTERVAL_MS = 30_000;
/** Deterministic non-ready states are re-confirmed cheaply at the soft-TTL cadence. */
export const CHEAP_RECONFIRM_INTERVAL_MS = SNAPSHOT_SOFT_TTL_MS;
/** Failure backoff: 30s → 60s → 120s → 300s, capped at five minutes. */
export const REFRESH_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
/** Bounded background queue; the oldest entry is dropped when a burst exceeds it. */
export const BACKGROUND_REFRESH_QUEUE_LIMIT = 16;
/** Discovery has its own process budget; it never consumes a user turn's slots. */
export const PROBE_POOL_SIZE = 2;
/** User turns remain bounded at four concurrent native sessions. */
export const RUN_CONCURRENCY = 4;
/** Stable snapshot failure categories; never provider stderr or raw diagnostics. */
export type SnapshotReason =
  | 'timeout'
  | 'spawn_failed'
  | 'protocol_error'
  | 'no_models'
  | 'login'
  | 'not_installed'
  | 'unknown';

/** Content change broadcast to renderers; never carries identity, paths or credentials. */
export interface LocalAgentSnapshotChange {
  key: string;
  status: LocalAgentStatus | null;
}

export const MEMOFLOW_NATIVE_TOOL_POLICY =
  'MemoFlow business tool policy: use only the MemoFlow MCP tools for MemoFlow Goals, Tasks, and Knowledge. Never use shell, filesystem, browser, or Chrome DevTools tools to inspect or operate MemoFlow. Creating a Goal always uses the right-side native form, even when the user does not mention the form: call goal_panel_open first, then use goal_panel_snapshot/patch/add_key_result/remove_key_result/focus and finish with goal_panel_submit; do not use goal_create for that flow. Use goal_create or goal_update only when the user explicitly requests a direct background Goal write without the form; if goal_create returns GOAL_PANEL_REQUIRED, continue with goal_panel_open. Say a Goal was created only after goal_panel_submit or goal_create returned its Goal id, and cite that id; never describe a Goal from shell or filesystem output. If a required MemoFlow tool is missing or access is denied, report the specific failure and stop without retrying or switching paths.';
export const MEMOFLOW_NATIVE_REFERENCE_FORMAT =
  'MemoFlow reference format: cite Goal and TaskPlan results using Markdown links [name](/goals/ID) and [title](/tasks/ID), with IDs returned by MemoFlow tools. Cite Knowledge notes using [title](url) with the exact url returned by knowledge_search/knowledge_get.';

/** One persisted discovery observation. v1 files only contained `ready`; v2 also
 * stores explicit failures so a cold start can explain why a native Agent is not
 * usable without spawning it. `account` and `lastExecutionFailure` never persist. */
export interface ObservedNativeCatalog {
  schemaVersion: 1 | 2;
  revision: number;
  driver: LocalAgentDriver;
  executablePath: string;
  /** PATH/shim resolution result (diagnostic drift signal), when known. */
  resolvedExecutablePath?: string;
  /** Cheap `size:mtime` fingerprint of the resolved executable, when known. */
  executableSignature?: string;
  homePath: string | null;
  /** `nativeIdentity()` digest captured with the observation; recomputed on every read. */
  identity: string;
  visibilityContext?: string;
  /** Last complete probe attempt, including failed attempts. */
  checkedAt: number;
  /** Last zero-process cheap confirmation (never decides freshness). */
  validatedAt?: number;
  reason?: SnapshotReason;
  status: LocalAgentStatus;
}

export const snapshotReasonSchema = z.enum([
  'timeout',
  'spawn_failed',
  'protocol_error',
  'no_models',
  'login',
  'not_installed',
  'unknown',
]);
export const observedCatalogSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  revision: z.number().int().nonnegative(),
  driver: LocalAgentDriverSchema,
  executablePath: z.string().min(1),
  resolvedExecutablePath: z.string().min(1).optional(),
  executableSignature: z.string().min(1).optional(),
  homePath: z.string().nullable(),
  identity: z.string().min(1),
  visibilityContext: z.string().min(1).optional(),
  checkedAt: z.number().finite(),
  validatedAt: z.number().finite().optional(),
  reason: snapshotReasonSchema.optional(),
  status: LocalAgentStatusSchema,
});

/** The write-time view of one probe attempt; the reason is only persisted for failures. */
export interface CatalogAuthority {
  identity: string;
  resolvedExecutablePath?: string;
  executableSignature?: string;
}

export interface ProbeOutcome {
  authority?: CatalogAuthority;
  status: LocalAgentStatus;
  reason?: SnapshotReason;
}

/** Stable reason for a probe result that did not observe a model catalog. */
export function statusReason(status: LocalAgentStatus): SnapshotReason | undefined {
  if (status.status === 'ready') return undefined;
  if (status.status === 'login_required') return 'login';
  if (status.status === 'not_installed') return 'not_installed';
  // A driver that reports unavailable without throwing observed no usable models.
  return 'no_models';
}

/** A reservation spans admission, not necessarily the lifetime of the admitted run. */
export class AdmissionQueue {
  private readonly waiters: Array<() => void> = [];
  private reserved = 0;

  constructor(
    private readonly limit: number,
    private readonly assertActive: () => void,
    private readonly running: () => number = () => 0,
  ) {}

  async reserve(): Promise<void> {
    while (this.reserved + this.running() >= this.limit) {
      this.assertActive();
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      this.assertActive();
    }
    this.reserved++;
  }

  releaseReservation(): void {
    if (this.reserved > 0) this.reserved--;
    this.wakeNext();
  }

  wakeNext(): void {
    this.waiters.shift()?.();
  }

  wakeAll(): void {
    for (const wake of this.waiters.splice(0)) wake();
  }
}

/** Plan for one switch handoff digest, sized against the shared context budget. */
export type HandoffPlan = {
  readonly selected: number;
  readonly base: Omit<Parameters<typeof buildContextHandoff>[0], 'maxBytes'>;
};

/** The digest the shared allocator finally gave room to. */
export type HandoffDigest = {
  readonly built: ReturnType<typeof buildContextHandoff>;
  /** UTF-8 bytes the digest occupies in the payload. */
  readonly bytes: number;
};
