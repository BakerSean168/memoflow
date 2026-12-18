import type { ArchivedTitleQuery } from '../domain/repositories/i-ai-conversation-repository';
import type {
  AssistantRuntimeEvent,
  AssistantRuntimeChoice,
  AssistantRuntimeToolAnswerCommand,
  HandoffExpectation,
  HandoffSelection,
  LocalAgentConnection,
  LocalAgentConnectionInput,
  LocalAgentContextHandoff,
  LocalAgentExecutionFailure,
  MemoryRef,
  LocalAgentConversationCreate,
  LocalAgentDriver,
  LocalAgentRequestResponse,
  LocalAgentStatus,
  LocalGatewayAuditRecord,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  NativeSessionSelection,
  PermissionCommand,
  PermissionSnapshot,
} from '@memoflow/ai-contracts';
import { AntigravityLoginManager } from './antigravity-login';
import type { HandoffItem } from './native-handoff';
import { LocalAgentError } from '../../shared/local-agent-error';
import { callLocalAgentOwnerDraftTool } from './local-tool-bridge';
import {
  PROBE_POOL_SIZE,
  RUN_CONCURRENCY,
  AdmissionQueue,
  type ActiveRun,
  type ConversationInput,
  type Driver,
  type HandoffDigest,
  type MessageInput,
  type HandoffPlan,
  type LocalAgentRuntimeOptions,
  type LocalAgentSnapshotChange,
  type ObservedNativeCatalog,
  type ProbeOutcome,
  type SnapshotReason,
} from './local-agent-runtime-types';
import type { RuntimeProviderContext } from './local-agent-runtime-provider';
import type { AgentProviderRegistry } from './provider-core/provider-registry';
import type { RuntimeCatalogContext } from './local-agent-runtime-catalog';
import type { RuntimeSessionContext } from './local-agent-runtime-sessions';
import type { RuntimeRunContext } from './local-agent-runtime-runs';
import type { RuntimeControlContext } from './local-agent-runtime-controls';
import {
  cancelConnection,
  deleteConnection,
  driver,
  executeReadOnly,
  generateConversationTitle,
  getDefaultChoice,
  listConnections,
  providerRegistry,
  saveConnection,
  setDefaultChoice,
} from './local-agent-runtime-provider';
import {
  cachedCatalogConnection,
  clearCatalog,
  completeLogin,
  emitSnapshotChange,
  executableFacts,
  listNativeSessions,
  loadCatalogConnection,
  loginStatus,
  observeConnection,
  probeConnection,
  probeDefaultDriver,
  probeOnce,
  readSnapshot,
  scheduleRefresh,
  signOutLogin,
  startLogin,
  cancelLogin,
} from './local-agent-runtime-catalog';
import {
  createConversation,
  deleteConversation,
  hasActiveRun,
  handoffForTurn,
  listAskUserSuspensions,
  listConversations,
  listMessages,
  renameConversation,
  revokeHandoff,
  setConversationStatus,
  switchConversation,
  withConversationLock,
} from './local-agent-runtime-sessions';
import {
  admitRun,
  answerToolSuspension,
  dispatchMessage,
  memoryForTurn,
  streamAdmittedRun,
} from './local-agent-runtime-runs';
import {
  callOwnerDraftTool,
  cancel,
  cancelRun,
  createMcpClient,
  dispose,
  listGatewayAudit,
  listMcpClients,
  mcpEndpoint,
  permissions,
  respond,
  revokeMcpClient,
  start,
} from './local-agent-runtime-controls';
import type { LocalAgentToolBridgePort, LocalAgentToolGrant } from './local-agent-runtime-types';

/**
 * Local-agent runtime facade.
 *
 * The runtime's responsibilities are split into cohesive sibling modules
 * (types, provider/driver, catalog/discovery, sessions, runs, controls) for
 * #1677 Phase 3. This class owns the same state fields and keeps every public
 * method delegating to the module functions, preserving the exact export
 * surface and runtime behavior.
 */

/** One Desktop Profile's native resources; no inference, retry or checkpoint authority. */
export class LocalAgentRuntime {
  private readonly runs = new Map<string, ActiveRun>();
  /** Per-conversation command serialization (T3 orchestration command queue). */
  private readonly conversationLocks = new Map<string, Promise<void>>();
  // Ephemeral Profile-owned observation, not configuration, authentication or retry authority.
  private readonly executionFailures = new Map<
    string,
    { context: string; failure: LocalAgentExecutionFailure }
  >();
  private readonly nativeCatalogObservations = new Map<string, ObservedNativeCatalog>();
  private readonly probes = new Set<Pick<Driver, 'cancel' | 'close'>>();
  private readonly probeFlights = new Map<
    string,
    { promise: Promise<ProbeOutcome>; full: boolean }
  >();
  /** Background refreshes waiting for a probe slot; keyed by owner/connection tuple. */
  private readonly refreshQueue = new Map<string, { identityId: string; connectionId: string }>();
  /** Earliest time the next background attempt may start for a key. */
  private readonly nextAttemptAt = new Map<string, number>();
  private readonly failureStreak = new Map<string, number>();
  private refreshDraining = false;
  private readonly backgroundWork = new Set<Promise<unknown>>();
  private readonly probeSlots = new AdmissionQueue(PROBE_POOL_SIZE, () => this.assertActive());
  // User turns keep their own budget after admission via the active runs map.
  private readonly runSlots = new AdmissionQueue(
    RUN_CONCURRENCY,
    () => this.assertActive(),
    () => this.runs.size,
  );
  private stopped = false;
  private providers?: AgentProviderRegistry;
  private readonly storageWork = new Set<Promise<unknown>>();
  private readonly logins: AntigravityLoginManager;
  private disposing?: Promise<void>;

  constructor(private readonly options: LocalAgentRuntimeOptions) {
    this.logins = new AntigravityLoginManager({
      loadConnection: (identityId, connectionId) =>
        this.options.store.getConnection(identityId, connectionId),
      // Verification is the same official ACP probe used by refresh, so the
      // renderer cannot mark a flow ready without observed models.
      verify: (identityId, connectionId) => this.probeConnection(identityId, connectionId),
      stopSessions: (identityId, connectionId) => this.cancelConnection(identityId, connectionId),
    });
  }

  private assertActive() {
    if (this.stopped || this.options.isActive?.() === false)
      throw new LocalAgentError('LOCAL_AGENT_PERMISSION_DENIED');
  }
  private persist<T>(work: () => Promise<T>): Promise<T> {
    this.assertActive();
    const task = work();
    this.storageWork.add(task);
    return task
      .then((result) => {
        this.assertActive();
        return result;
      })
      .finally(() => this.storageWork.delete(task));
  }

  private get providerContext(): RuntimeProviderContext {
    return {
      options: this.options,
      providers: this.providers,
      assertActive: () => this.assertActive(),
      persist: (work) => this.persist(work),
      cancelConnection: (identityId, connectionId) =>
        this.cancelConnection(identityId, connectionId),
      clearCatalog: (identityId, connectionId) => this.clearCatalog(identityId, connectionId),
      scheduleRefresh: (identityId, connectionId) => this.scheduleRefresh(identityId, connectionId),
      runs: this.runs,
      cancel: (run) => this.cancel(run),
      driver: (connection, identityId) => this.driver(connection, identityId),
      getDefaultChoice: (identityId) => this.getDefaultChoice(identityId),
    } as RuntimeProviderContext;
  }
  private get catalogContext(): RuntimeCatalogContext {
    return this as unknown as RuntimeCatalogContext;
  }
  private get sessionContext(): RuntimeSessionContext {
    return this as unknown as RuntimeSessionContext;
  }
  private get runContext(): RuntimeRunContext {
    return this as unknown as RuntimeRunContext;
  }
  private get controlContext(): RuntimeControlContext {
    return this as unknown as RuntimeControlContext;
  }

  private driver(connection: LocalAgentConnection, identityId?: string): Driver {
    return driver(this.providerContext, connection, identityId);
  }

  private providerRegistry(): AgentProviderRegistry {
    return providerRegistry(this.providerContext);
  }

  async generateConversationTitle(identityId: string, input: { content: string }): Promise<string> {
    return generateConversationTitle(this.providerContext, identityId, input);
  }

  async executeReadOnly(
    identityId: string,
    content: string,
    selection?: { connectionId: string; modelId: string },
  ): Promise<string> {
    return executeReadOnly(this.providerContext, identityId, content, selection);
  }

  async listConnections(identityId: string) {
    return listConnections(this.providerContext, identityId);
  }

  async getDefaultChoice(identityId: string) {
    return getDefaultChoice(this.providerContext, identityId);
  }

  async setDefaultChoice(identityId: string, choice: AssistantRuntimeChoice) {
    return setDefaultChoice(this.providerContext, identityId, choice);
  }

  isIdleForMaintenance(): boolean {
    return (
      !this.stopped &&
      !this.runs.size &&
      !this.probeFlights.size &&
      !this.conversationLocks.size &&
      !this.refreshQueue.size
    );
  }

  cancelConnection(identityId: string, connectionId: string): void {
    return cancelConnection(this.providerContext, identityId, connectionId);
  }

  async saveConnection(
    identityId: string,
    input: LocalAgentConnectionInput,
    id?: string,
    revision?: number,
  ) {
    return saveConnection(this.providerContext, identityId, input, id, revision);
  }

  async deleteConnection(identityId: string, id: string) {
    return deleteConnection(this.providerContext, identityId, id);
  }

  async probeConnection(identityId: string, id: string): Promise<LocalAgentStatus> {
    return probeConnection(this.catalogContext, identityId, id);
  }

  private probeOnce(
    key: string,
    work: () => Promise<ProbeOutcome>,
    full = true,
  ): Promise<ProbeOutcome> {
    return probeOnce(this.catalogContext, key, work);
  }

  private async observeConnection(identityId: string, id: string): Promise<ProbeOutcome> {
    return observeConnection(this.catalogContext, identityId, id);
  }

  async cachedCatalogConnection(identityId: string, id: string): Promise<LocalAgentStatus | null> {
    return cachedCatalogConnection(this.catalogContext, identityId, id);
  }

  private async readSnapshot(
    identityId: string,
    id: string,
  ): Promise<{ status: LocalAgentStatus | null; fresh: boolean }> {
    return readSnapshot(this.catalogContext, identityId, id);
  }

  private async loadCatalogConnection(
    identityId: string,
    id: string,
  ): Promise<LocalAgentConnection | null> {
    return loadCatalogConnection(this.catalogContext, identityId, id);
  }

  private scheduleRefresh(identityId: string, id: string): void {
    return scheduleRefresh(this.catalogContext, identityId, id);
  }

  private async clearCatalog(identityId: string, connectionId: string) {
    return clearCatalog(this.catalogContext, identityId, connectionId);
  }

  private emitSnapshotChange(change: LocalAgentSnapshotChange): void {
    return emitSnapshotChange(this.catalogContext, change);
  }

  private executableFacts(connection: LocalAgentConnection): {
    resolvedExecutablePath?: string;
    executableSignature?: string;
  } {
    return executableFacts(this.catalogContext, connection);
  }

  async startLogin(identityId: string, connectionId: string) {
    return startLogin(this.catalogContext, identityId, connectionId);
  }

  loginStatus(identityId: string, connectionId: string) {
    return loginStatus(this.catalogContext, identityId, connectionId);
  }

  cancelLogin(identityId: string, connectionId: string, flowId: string) {
    return cancelLogin(this.catalogContext, identityId, connectionId, flowId);
  }

  completeLogin(identityId: string, connectionId: string, flowId: string, callbackUrl: string) {
    return completeLogin(this.catalogContext, identityId, connectionId, flowId, callbackUrl);
  }

  async signOutLogin(identityId: string, connectionId: string) {
    return signOutLogin(this.catalogContext, identityId, connectionId);
  }

  async probeDefaultDriver(identityId: string, kind: LocalAgentDriver): Promise<LocalAgentStatus> {
    return probeDefaultDriver(this.catalogContext, identityId, kind);
  }

  async listNativeSessions(
    owner: string,
    selection: NativeSessionSelection,
    currentOwner: () => Promise<string>,
  ) {
    return listNativeSessions(this.catalogContext, owner, selection, currentOwner);
  }

  async listConversations(identityId: string, search?: ArchivedTitleQuery) {
    return listConversations(this.sessionContext, identityId, search);
  }

  async renameConversation(
    identityId: string,
    id: string,
    name: string,
    expectedVersion: number,
    automatic = false,
  ) {
    return renameConversation(
      this.sessionContext,
      identityId,
      id,
      name,
      expectedVersion,
      automatic,
    );
  }

  async setConversationStatus(identityId: string, id: string, status: 'Active' | 'Archived') {
    return setConversationStatus(this.sessionContext, identityId, id, status);
  }

  async createConversation(identityId: string, input: LocalAgentConversationCreate) {
    return createConversation(this.sessionContext, identityId, input);
  }

  async listMessages(input: ConversationInput & { beforeCreatedAt?: number }) {
    return listMessages(this.sessionContext, input);
  }

  async deleteConversation(input: ConversationInput) {
    return deleteConversation(this.sessionContext, input);
  }

  async revokeHandoff(identityId: string, id: string, grantId: string) {
    return revokeHandoff(this.sessionContext, identityId, id, grantId);
  }

  async switchConversation(
    identityId: string,
    id: string,
    input: {
      connectionId: string;
      modelId: string;
      selection?: HandoffSelection;
      expected?: HandoffExpectation;
    },
  ): Promise<import('@memoflow/ai-contracts').LocalAgentConversation> {
    return switchConversation(this.sessionContext, identityId, id, input);
  }

  async listAskUserSuspensions(input: ConversationInput) {
    return listAskUserSuspensions(this.sessionContext, input);
  }

  private hasActiveRun(identityId: string, conversationId: string): boolean {
    return hasActiveRun(this.sessionContext, identityId, conversationId);
  }

  private async withConversationLock<T>(
    identityId: string,
    conversationId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    return withConversationLock(this.sessionContext, identityId, conversationId, work);
  }

  private async handoffForTurn(
    identityId: string,
    modelId: string,
    conversation: {
      id: string;
      driver: LocalAgentDriver;
      modelId: string;
      pendingHandoff?: LocalAgentContextHandoff;
      handoffReceipt?: { grantId: string };
    },
  ): Promise<
    | {
        readonly grantId: string | undefined;
        /**
         * Recheck the grant after knowledge hydration. `undefined` means the
         * grant no longer applies; its receipt was recorded invalid.
         */
        plan: (recovery?: Map<string, HandoffItem>) => Promise<HandoffPlan | undefined>;
      }
    | undefined
  > {
    return handoffForTurn(this.sessionContext, identityId, modelId, conversation);
  }

  private async memoryForTurn(
    run: ActiveRun,
    connection: LocalAgentConnection,
    refs: readonly MemoryRef[],
  ) {
    return memoryForTurn(this.runContext, run, connection, refs);
  }

  async *dispatchMessage(input: MessageInput): AsyncGenerator<AssistantRuntimeEvent> {
    yield* dispatchMessage(this.runContext, input);
  }

  private admitRun(input: MessageInput): ActiveRun {
    return admitRun(this.runContext, input);
  }

  private async *streamAdmittedRun(
    run: ActiveRun,
    input: MessageInput,
  ): AsyncGenerator<AssistantRuntimeEvent, void> {
    yield* streamAdmittedRun(this.runContext, run, input);
  }

  async answerToolSuspension(input: {
    identityId: string;
    command: AssistantRuntimeToolAnswerCommand;
    signal?: AbortSignal;
  }): Promise<{
    accepted: boolean;
    continuation?: AsyncGenerator<AssistantRuntimeEvent, void>;
  }> {
    return answerToolSuspension(this.runContext, input);
  }

  async permissions(owner: string, command: PermissionCommand): Promise<PermissionSnapshot> {
    return permissions(this.controlContext, owner, command);
  }

  async start(): Promise<void> {
    return start(this.controlContext);
  }

  async mcpEndpoint(): Promise<LocalMcpEndpoint | null> {
    return mcpEndpoint(this.controlContext);
  }

  async listMcpClients(owner: string): Promise<LocalMcpClient[]> {
    return listMcpClients(this.controlContext, owner);
  }

  async createMcpClient(
    owner: string,
    input: LocalMcpClientCreate,
  ): Promise<LocalMcpClientCredential> {
    return createMcpClient(this.controlContext, owner, input);
  }

  async revokeMcpClient(owner: string, id: string): Promise<LocalMcpClient> {
    return revokeMcpClient(this.controlContext, owner, id);
  }

  async callOwnerDraftTool(
    identityId: string,
    input: { conversationId: string; runId: string; connectionId: string },
    name: Parameters<typeof callLocalAgentOwnerDraftTool>[1],
    args: Record<string, unknown>,
  ): Promise<unknown> {
    return callOwnerDraftTool(this.controlContext, identityId, input, name, args);
  }

  async listGatewayAudit(owner: string, limit?: number): Promise<LocalGatewayAuditRecord[]> {
    return listGatewayAudit(this.controlContext, owner, limit);
  }

  respond(identityId: string, input: LocalAgentRequestResponse): boolean {
    return respond(this.controlContext, identityId, input);
  }

  cancelRun(input: { identityId: string; runId: string }): boolean {
    return cancelRun(this.controlContext, input);
  }

  private cancel(run: ActiveRun) {
    return cancel(this.controlContext, run);
  }

  dispose(): Promise<void> {
    return dispose(this.controlContext);
  }
}

export type {
  LocalAgentRuntimeOptions,
  LocalAgentSnapshotChange,
  LocalAgentToolBridgePort,
  LocalAgentToolGrant,
};
export {
  MEMOFLOW_NATIVE_TOOL_POLICY,
  MEMOFLOW_NATIVE_REFERENCE_FORMAT,
} from './local-agent-runtime-types';
