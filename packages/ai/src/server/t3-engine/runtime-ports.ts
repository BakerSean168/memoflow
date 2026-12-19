import type {
  AssistantRuntimeChoice,
  AssistantRuntimeMessageView,
  HandoffExpectation,
  LocalAgentConnection,
  LocalAgentConnectionInput,
  LocalAgentContextHandoff,
  LocalAgentConversation,
  LocalAgentConversationCreate,
  LocalGatewayAuditRecord,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  PermissionCommand,
  PermissionSnapshot,
} from '@memoflow/ai-contracts';
import type { HandoffItem } from './native-handoff';

export interface LocalAgentConnectionStorePort {
  listConnections(owner: string): Promise<LocalAgentConnection[]>;
  getConnection(owner: string, id: string): Promise<LocalAgentConnection>;
  getDefaultChoice(owner: string): Promise<AssistantRuntimeChoice>;
  setDefaultChoice(owner: string, input: AssistantRuntimeChoice): Promise<void>;
  createConnection(owner: string, input: LocalAgentConnectionInput): Promise<LocalAgentConnection>;
  updateConnection(
    owner: string,
    id: string,
    expectedRevision: number,
    input: LocalAgentConnectionInput,
  ): Promise<LocalAgentConnection>;
  deleteConnection(owner: string, id: string, expectedRevision?: number): Promise<void>;
}

export interface LocalAgentStoredCheckpoint {
  connectionId: string;
  proof: string;
  throughItemId: string;
  session: string;
  account: string;
}

/** Private session state that the persistence adapter keeps off public DTOs. */
export interface LocalAgentStoredConversation extends LocalAgentConversation {
  connectionFingerprint: string;
  historyOrderVersion?: 1;
  checkpoints?: LocalAgentStoredCheckpoint[];
  nativeSessionId: string | null;
  accountFingerprint: string | null;
}

export interface ArchivedLocalAgentTitleQuery {
  title: string;
  limit: number;
  before?: { updatedAt: number; id: string };
}

export interface LocalAgentConversationStorePort {
  createConversation(
    owner: string,
    input: LocalAgentConversationCreate,
  ): Promise<LocalAgentStoredConversation>;
  getConversation(owner: string, id: string): Promise<LocalAgentStoredConversation>;
  listConversations(owner: string): Promise<LocalAgentStoredConversation[]>;
  searchArchivedTitles(
    owner: string,
    query: ArchivedLocalAgentTitleQuery,
  ): Promise<LocalAgentStoredConversation[]>;
  resolveConversation(
    owner: string,
    id: string,
  ): Promise<{ conversation: LocalAgentStoredConversation; connection: LocalAgentConnection }>;
  bindSession(
    owner: string,
    id: string,
    nativeSessionId: string,
    accountFingerprint?: string,
    modelId?: string,
    expectedConnectionId?: string,
  ): Promise<void>;
  sessionTransition(
    conversation: LocalAgentStoredConversation,
    connection: LocalAgentConnection,
    automatic: boolean,
  ): 'fresh' | 'continue' | 'reject';
  switchConversation(
    owner: string,
    id: string,
    input: {
      connectionId: string;
      modelId: string;
      handoff?: LocalAgentContextHandoff;
      checkpointProof?: string;
      restoreThrough?: string;
      restoreProof?: string;
      expected?: HandoffExpectation;
    },
  ): Promise<LocalAgentStoredConversation>;
  recordHandoff(
    owner: string,
    id: string,
    grantId: string | undefined,
    state: 'invalid' | 'revoked' | 'retry' | 'deferred',
    included?: number,
  ): Promise<void>;
  saveMessage(
    owner: string,
    message: AssistantRuntimeMessageView,
    complete: boolean,
    handoff?: { grantId: string | undefined; included: number },
  ): Promise<void>;
  listMessages(
    owner: string,
    conversationId: string,
    beforeCreatedAt?: number,
  ): Promise<{
    conversationId: string;
    messages: AssistantRuntimeMessageView[];
    olderBeforeCreatedAt?: number;
    incomplete: boolean;
  }>;
  settleGoalClarification(
    owner: string,
    conversationId: string,
    draftId: string,
    runId: string,
    answer: string | null,
  ): Promise<AssistantRuntimeMessageView | null>;
  renameConversation(
    owner: string,
    id: string,
    name: string,
    expectedVersion: number,
    automatic?: boolean,
  ): Promise<LocalAgentConversation>;
  setConversationStatus(
    owner: string,
    id: string,
    status: 'Active' | 'Archived',
  ): Promise<LocalAgentConversation>;
  deleteConversation(owner: string, id: string): Promise<boolean>;
}

/** Complete persistence boundary used by the runtime's connection and session services. */
export interface LocalAgentRuntimeStore
  extends LocalAgentConnectionStorePort, LocalAgentConversationStorePort {}

export interface LocalAgentCredentialPort {
  resolve(identityId: string, credentialRef: string): Promise<string | null>;
}

export interface LocalAgentToolGrant {
  url: string;
  token: string;
  toolNames?: readonly string[];
  revoke(): void;
}

export type LocalAgentOwnerDraftToolName =
  | 'task_draft_list'
  | 'task_draft_apply'
  | 'task_draft_discard';

export interface LocalAgentToolBridgePort {
  open(input: {
    identityId: string;
    connectionId: string;
    conversationId: string;
    runId: string;
    handoffItems?: ReadonlyMap<string, HandoffItem>;
    goalIntent?: string;
    permissionMode?: import('@memoflow/ai-contracts').AIChatPermissionMode;
    requestApproval?: (
      toolName: string,
      signal: AbortSignal,
      business?: import('@memoflow/ai-contracts').BusinessApproval,
    ) => Promise<boolean | import('@memoflow/ai-contracts').BusinessApprovalDecision>;
  }): Promise<LocalAgentToolGrant>;
  permissions?(owner: string, command: PermissionCommand): Promise<PermissionSnapshot>;
  start?(): Promise<void>;
  endpoint?(): Promise<LocalMcpEndpoint>;
  listMcpClients?(owner: string): Promise<LocalMcpClient[]>;
  createMcpClient?(owner: string, input: LocalMcpClientCreate): Promise<LocalMcpClientCredential>;
  revokeMcpClient?(owner: string, id: string): Promise<LocalMcpClient>;
  listGatewayAudit?(owner: string, limit?: number): Promise<LocalGatewayAuditRecord[]>;
  callOwnerDraftTool?(
    grant: LocalAgentToolGrant,
    name: LocalAgentOwnerDraftToolName,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
  verifyMcpConnectivity?(
    grant: LocalAgentToolGrant,
    options?: { requiredWriteScopes?: readonly string[] },
  ): Promise<{ ok: boolean; tools: string[]; error?: string }>;
  dispose(): Promise<void>;
}
