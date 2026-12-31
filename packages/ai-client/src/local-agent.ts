import { z } from 'zod';
import {
  AcpCatalogSnapshotSchema,
  type AcpCatalogSnapshot,
  LiveAcpRegistrySearchResultSchema,
  type LiveAcpRegistrySearchResult,
  LocalAgentClientCommandSchema,
  NativeSessionListingSchema,
  type NativeSessionListing,
  type NativeSessionSelection,
  PermissionSnapshotSchema,
  type PermissionCommand,
  type PermissionSnapshot,
  LocalAgentConnectionSchema,
  LocalAgentConversationSchema,
  LocalAgentStatusSchema,
  LocalAgentAuthStateSchema,
  AssistantRuntimeApprovalResultSchema,
  AssistantRuntimeChoiceSchema,
  type AssistantRuntimeChoice,
  type HandoffSelection,
  type HandoffExpectation,
  type LocalAgentClientCommand,
  type LocalAgentConnection,
  type LocalAgentConnectionInput,
  type LocalAgentDriver,
  type LocalAgentConversation,
  type LocalAgentConversationCreate,
  type LocalAgentRequestResponse,
  type LocalAgentStatus,
  type LocalAgentAuthState,
  LocalMcpClientSchema,
  LocalMcpClientCredentialSchema,
  LocalMcpEndpointSchema,
  LocalMcpServiceSettingsSchema,
  LocalMcpServiceStateSchema,
  LocalApplicationAccessOverviewSchema,
  PermissionAuditRecordSchema,
  type LocalApplicationAccessOverview,
  type PermissionAuditRecord,
  LocalGatewayAuditRecordSchema,
  WslDiscoveryResultSchema,
  type WslDiscoveryResult,
  type LocalMcpClient,
  type LocalMcpClientCreate,
  type LocalMcpClientCredential,
  type LocalMcpEndpoint,
  type LocalMcpServiceSettings,
  type LocalMcpServiceState,
  type LocalGatewayAuditRecord,
} from '@memoflow/ai-contracts';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { IResultIpcClient } from '@memoflow/ipc-client';

/** Directory change push. `key` is a connection id or `implicit:<driver>`;
 * `status === null` means the persisted snapshot was cleared. The payload
 * never carries identity, account, paths or credentials. */
export const LocalAgentCatalogChangeSchema = z
  .object({
    key: z.string().min(1).max(200),
    status: LocalAgentStatusSchema.nullable(),
  })
  .strict();
export type LocalAgentCatalogChange = z.infer<typeof LocalAgentCatalogChangeSchema>;

/** Optional Desktop capability. Web hosts do not provide a local Agent client. */
export interface LocalAgentClient {
  permissions(command: PermissionCommand): Promise<PermissionSnapshot>;
  getDefaultChoice(): Promise<AssistantRuntimeChoice>;
  setDefaultChoice(choice: AssistantRuntimeChoice): Promise<void>;
  readAcpCatalog?(): Promise<AcpCatalogSnapshot>;
  searchAcpRegistry?(query?: string): Promise<LiveAcpRegistrySearchResult>;
  listNativeSessions(selection: NativeSessionSelection): Promise<NativeSessionListing>;
  listConnections(): Promise<LocalAgentConnection[]>;
  saveConnection(
    connection: LocalAgentConnectionInput,
    id?: string,
    expectedRevision?: number,
  ): Promise<LocalAgentConnection>;
  deleteConnection(id: string): Promise<void>;
  probeConnection(id: string): Promise<LocalAgentStatus>;
  /** Reuse recent, account-bound verified catalog data without starting ACP again. */
  cachedCatalogConnection(id: string): Promise<LocalAgentStatus | null>;
  /** Observe content-only snapshot changes. Returns an idempotent unsubscribe. */
  subscribeCatalog(listener: (change: LocalAgentCatalogChange) => void): () => void;
  /** Read-only, unsaved default driver check; available only on Desktop. */
  probeDefaultDriver(driver: LocalAgentDriver): Promise<LocalAgentStatus>;
  discoverWsl?(driver: 'codex' | 'dsh', distribution?: string): Promise<WslDiscoveryResult>;
  listConversations(search?: {
    title: string;
    limit: number;
    before?: { updatedAt: number; id: string };
  }): Promise<LocalAgentConversation[]>;
  renameConversation(
    id: string,
    name: string,
    expectedVersion: number,
    automatic?: boolean,
  ): Promise<LocalAgentConversation>;
  setConversationStatus(id: string, status: 'Active' | 'Archived'): Promise<LocalAgentConversation>;
  createConversation(conversation: LocalAgentConversationCreate): Promise<LocalAgentConversation>;
  revokeHandoff(id: string, grantId: string): Promise<LocalAgentConversation>;
  /** Switch this conversation to another Agent/model in place; history is kept. */
  switchConversation(
    id: string,
    connectionId: string,
    modelId: string,
    selection?: HandoffSelection,
    expected?: HandoffExpectation,
  ): Promise<LocalAgentConversation>;
  respond(response: LocalAgentRequestResponse): Promise<boolean>;
  /** Explicit Google sign-in for one saved Antigravity instance. */
  startLogin(connectionId: string): Promise<LocalAgentAuthState>;
  loginStatus(connectionId: string): Promise<LocalAgentAuthState>;
  cancelLogin(connectionId: string, flowId: string): Promise<LocalAgentAuthState>;
  completeLogin(
    connectionId: string,
    flowId: string,
    callbackUrl: string,
  ): Promise<LocalAgentAuthState>;
  signOut(connectionId: string): Promise<LocalAgentAuthState>;
  /** Persistent external MCP clients owned by the current Profile. */
  listMcpClients(): Promise<LocalMcpClient[]>;
  createMcpClient(client: LocalMcpClientCreate): Promise<LocalMcpClientCredential>;
  revokeMcpClient(id: string): Promise<LocalMcpClient>;
  /** Loopback endpoint of the current Profile MCP host; null when unavailable. */
  getMcpEndpoint(): Promise<LocalMcpEndpoint | null>;
  /** Real MCP service state and the external business access switch (#1993). */
  getMcpServiceState(): Promise<LocalMcpServiceState>;
  /** Toggle whether outside MCP sessions may use business tools in this Profile. */
  setMcpServiceSettings(settings: LocalMcpServiceSettings): Promise<LocalMcpServiceState>;
  /** Connected applications with their real effective access mode (#1993). */
  getAccessOverview(): Promise<LocalApplicationAccessOverview>;
  /** Permission audit rows for the activity log, newest first (#1993). */
  listPermissionAudit(limit?: number): Promise<PermissionAuditRecord[]>;
  /** Most recent local MCP tool-call audit rows for the current Profile. */
  callOwnerDraftTool(
    input: Extract<LocalAgentClientCommand, { action: 'owner_draft_tool' }>,
  ): Promise<unknown>;
  listGatewayAudit(limit?: number): Promise<LocalGatewayAuditRecord[]>;
}

export function createLocalAgentIpcClient(ipc: IResultIpcClient): LocalAgentClient {
  async function invoke<T>(command: LocalAgentClientCommand, schema: z.ZodType<T>): Promise<T> {
    const result = await ipc.invoke<unknown>(
      AIChannels.LOCAL_AGENT,
      LocalAgentClientCommandSchema.parse(command),
    );
    return schema.parse(unwrapOrThrowError(result));
  }
  return {
    permissions: (command) => invoke({ action: 'permissions', command }, PermissionSnapshotSchema),
    getDefaultChoice: () => invoke({ action: 'get_default' }, AssistantRuntimeChoiceSchema),
    async setDefaultChoice(choice) {
      await invoke({ action: 'set_default', choice }, z.null());
    },
    readAcpCatalog: () => invoke({ action: 'acp_catalog' }, AcpCatalogSnapshotSchema),
    searchAcpRegistry: (query) =>
      invoke(
        { action: 'search_acp_registry', ...(query ? { query } : {}) },
        LiveAcpRegistrySearchResultSchema,
      ),
    listNativeSessions: (selection) =>
      invoke({ action: 'list_native_sessions', selection }, NativeSessionListingSchema),
    listConnections: () =>
      invoke({ action: 'list_connections' }, z.array(LocalAgentConnectionSchema).max(100)),
    saveConnection: (connection, id, expectedRevision) =>
      invoke(
        { action: 'save_connection', connection, id, expectedRevision },
        LocalAgentConnectionSchema,
      ),
    async deleteConnection(id) {
      await invoke({ action: 'delete_connection', id }, z.null());
    },
    probeConnection: (id) => invoke({ action: 'probe_connection', id }, LocalAgentStatusSchema),
    cachedCatalogConnection: (id) =>
      invoke({ action: 'catalog_cached_connection', id }, LocalAgentStatusSchema.nullable()),
    subscribeCatalog(listener) {
      const bridge = ipc.getBridge?.();
      if (!bridge) return () => undefined;
      const onCatalogChange = (payload: unknown) => {
        const parsed = LocalAgentCatalogChangeSchema.safeParse(payload);
        if (parsed.success) listener(parsed.data);
      };
      bridge.on(AIStreamChannels.LOCAL_AGENT_CATALOG, onCatalogChange);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        bridge.off(AIStreamChannels.LOCAL_AGENT_CATALOG, onCatalogChange);
      };
    },
    probeDefaultDriver: (driver) =>
      invoke({ action: 'probe_default', driver }, LocalAgentStatusSchema),
    discoverWsl: (driver, distribution) =>
      invoke(
        { action: 'wsl_discover', driver, ...(distribution ? { distribution } : {}) },
        WslDiscoveryResultSchema,
      ),
    listConversations: (search) =>
      invoke(
        { action: 'list_conversations', ...(search ? { search } : {}) },
        z.array(LocalAgentConversationSchema).max(1000),
      ),
    renameConversation: (id, name, expectedVersion, automatic) =>
      invoke(
        { action: 'rename_conversation', id, name, expectedVersion, automatic },
        LocalAgentConversationSchema,
      ),
    setConversationStatus: (id, status) =>
      invoke({ action: 'set_conversation_status', id, status }, LocalAgentConversationSchema),
    createConversation: (conversation) =>
      invoke({ action: 'create_conversation', conversation }, LocalAgentConversationSchema),
    revokeHandoff: (id, grantId) =>
      invoke({ action: 'revoke_handoff', id, grantId }, LocalAgentConversationSchema),
    switchConversation: (id, connectionId, modelId, selection, expected) =>
      invoke(
        { action: 'switch_conversation', id, connectionId, modelId, selection, expected },
        LocalAgentConversationSchema,
      ),
    async respond(response) {
      return (await invoke({ action: 'respond', response }, AssistantRuntimeApprovalResultSchema))
        .accepted;
    },
    startLogin: (connectionId) =>
      invoke({ action: 'auth_start', connectionId }, LocalAgentAuthStateSchema),
    loginStatus: (connectionId) =>
      invoke({ action: 'auth_status', connectionId }, LocalAgentAuthStateSchema),
    cancelLogin: (connectionId, flowId) =>
      invoke({ action: 'auth_cancel', connectionId, flowId }, LocalAgentAuthStateSchema),
    completeLogin: (connectionId, flowId, callbackUrl) =>
      invoke(
        { action: 'auth_complete', connectionId, flowId, callbackUrl },
        LocalAgentAuthStateSchema,
      ),
    signOut: (connectionId) =>
      invoke({ action: 'auth_sign_out', connectionId }, LocalAgentAuthStateSchema),
    listMcpClients: () =>
      invoke({ action: 'list_mcp_clients' }, z.array(LocalMcpClientSchema).max(100)),
    createMcpClient: (client) =>
      invoke({ action: 'create_mcp_client', client }, LocalMcpClientCredentialSchema),
    revokeMcpClient: (id) => invoke({ action: 'revoke_mcp_client', id }, LocalMcpClientSchema),
    getMcpEndpoint: () => invoke({ action: 'mcp_endpoint' }, LocalMcpEndpointSchema.nullable()),
    getMcpServiceState: () => invoke({ action: 'mcp_service_state' }, LocalMcpServiceStateSchema),
    setMcpServiceSettings: (settings) =>
      invoke(
        {
          action: 'set_mcp_service_settings',
          settings: LocalMcpServiceSettingsSchema.parse(settings),
        },
        LocalMcpServiceStateSchema,
      ),
    getAccessOverview: () =>
      invoke({ action: 'access_overview' }, LocalApplicationAccessOverviewSchema),
    listPermissionAudit: (limit) =>
      invoke(
        { action: 'permission_audit', ...(limit === undefined ? {} : { limit }) },
        z.array(PermissionAuditRecordSchema).max(200),
      ),
    callOwnerDraftTool: (input) => invoke(input, z.unknown()),
    listGatewayAudit: (limit) =>
      invoke(
        { action: 'list_gateway_audit', limit },
        z.array(LocalGatewayAuditRecordSchema).max(100),
      ),
  };
}
