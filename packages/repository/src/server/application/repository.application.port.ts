import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { OperationTimelineEntry, OperationAuditRecord } from '@memoflow/operations-contracts';
import type {
  CompleteKnowledgeRepositoryInstallationReq,
  CompleteKnowledgeRepositoryInstallationRes,
  ConfirmKnowledgeRepositoryHeadReq,
  CreateKnowledgeRepositoryConnectionReq,
  KnowledgeRepositoryInstallationTokenRes,
  KnowledgeRepositoryInstallationIntentStatusResponse,
  KnowledgeRemoteBindingClientDTO,
  ListKnowledgeRepositoryConnectionsRes,
  StartKnowledgeRepositoryInstallationReq,
  StartKnowledgeRepositoryInstallationRes,
  DisconnectKnowledgeRepositoryConnectionRes,
  KnowledgeRepositoryReconciliationPreview,
  PreviewKnowledgeRepositoryReconciliationReq,
  CreateConfirmedKnowledgeNoteReq,
  CreateConfirmedKnowledgeNoteResponse,
  AdoptKnowledgeDocumentReq,
  AdoptKnowledgeDocumentResponse,
  KnowledgeNoteProjectionClientDTO,
  KnowledgeNoteProjectionListResponse,
  KnowledgeNoteTreeResponse,
  ListKnowledgeNoteProjectionsReq,
  ListReferenceableKnowledgeDocumentsReq,
  ReferenceableKnowledgeDocumentListResponse,
  ListKnowledgeNoteTreeReq,
  ResolveKnowledgeNoteReferenceReq,
  GetKnowledgeNoteLinkGraphReq,
  KnowledgeNoteLinkGraphResponse,
  KnowledgeAttachmentContentResponse,
  KnowledgeAttachmentProjectionListResponse,
  ListKnowledgeAttachmentProjectionsReq,
  ListKnowledgeWriteRequestsReq,
  ListKnowledgeWriteRequestsRes,
  KnowledgeWriteRequestReplayResponse,
} from '@memoflow/repository-contracts';

/**
 * Transport-neutral knowledge repository application surface.
 *
 * Legacy database Repository/Folder/Resource/Bookmark CRUD was removed from the
 * runtime port. Portable backup of old rows is handled by data-portability, not
 * this application facade.
 */
export interface RepositoryApplicationPort {
  startKnowledgeRepositoryInstallation(
    ctx: ExecutionContext,
    request: StartKnowledgeRepositoryInstallationReq,
  ): Promise<Result<StartKnowledgeRepositoryInstallationRes>>;
  completeKnowledgeRepositoryInstallation(
    ctx: ExecutionContext,
    request: CompleteKnowledgeRepositoryInstallationReq,
  ): Promise<Result<CompleteKnowledgeRepositoryInstallationRes>>;
  receiveGithubInstallationSetup(request: {
    state: string;
    installationId: string;
    setupAction?: 'install' | 'update';
  }): Promise<
    Result<
      | { kind: 'redirect'; location: string }
      | { kind: 'web'; location: string; intentId: string }
      | { kind: 'desktop'; intentId: string; expiresAt: number }
    >
  >;
  getKnowledgeRepositoryInstallationIntentStatus(
    ctx: ExecutionContext,
    intentId: string,
  ): Promise<Result<KnowledgeRepositoryInstallationIntentStatusResponse>>;
  finalizeKnowledgeRepositoryInstallationIntent(
    ctx: ExecutionContext,
    intentId: string,
  ): Promise<Result<CompleteKnowledgeRepositoryInstallationRes>>;
  listKnowledgeRepositoryConnections(
    ctx: ExecutionContext,
  ): Promise<Result<ListKnowledgeRepositoryConnectionsRes>>;
  refreshKnowledgeRepositoryObservation(
    ctx: ExecutionContext,
    connectionId: string,
  ): Promise<Result<KnowledgeRemoteBindingClientDTO>>;
  connectKnowledgeRepository(
    ctx: ExecutionContext,
    request: CreateKnowledgeRepositoryConnectionReq,
  ): Promise<Result<KnowledgeRemoteBindingClientDTO>>;
  disconnectKnowledgeRepository(
    ctx: ExecutionContext,
    connectionId: string,
    purgeCloudData?: boolean,
  ): Promise<Result<DisconnectKnowledgeRepositoryConnectionRes>>;
  issueDesktopKnowledgeRepositoryToken(
    ctx: ExecutionContext,
    connectionId: string,
  ): Promise<Result<KnowledgeRepositoryInstallationTokenRes>>;
  previewKnowledgeRepositoryReconciliation(
    ctx: ExecutionContext,
    connectionId: string,
    request: PreviewKnowledgeRepositoryReconciliationReq,
  ): Promise<Result<KnowledgeRepositoryReconciliationPreview>>;
  confirmKnowledgeRepositoryHead(
    ctx: ExecutionContext,
    connectionId: string,
    request: ConfirmKnowledgeRepositoryHeadReq,
  ): Promise<Result<KnowledgeRemoteBindingClientDTO>>;
  listKnowledgeNoteProjections(
    ctx: ExecutionContext,
    request: ListKnowledgeNoteProjectionsReq,
  ): Promise<Result<KnowledgeNoteProjectionListResponse>>;
  listReferenceableKnowledgeDocuments(
    ctx: ExecutionContext,
    request: ListReferenceableKnowledgeDocumentsReq,
  ): Promise<Result<ReferenceableKnowledgeDocumentListResponse>>;
  listKnowledgeNoteTree(
    ctx: ExecutionContext,
    request: ListKnowledgeNoteTreeReq,
  ): Promise<Result<KnowledgeNoteTreeResponse>>;
  resolveKnowledgeNoteReference(
    ctx: ExecutionContext,
    request: ResolveKnowledgeNoteReferenceReq,
  ): Promise<Result<KnowledgeNoteProjectionClientDTO>>;
  getKnowledgeNoteProjection(
    ctx: ExecutionContext,
    projectionId: string,
  ): Promise<Result<KnowledgeNoteProjectionClientDTO>>;
  getKnowledgeNoteLinkGraph(
    ctx: ExecutionContext,
    projectionId: string,
    request: GetKnowledgeNoteLinkGraphReq,
  ): Promise<Result<KnowledgeNoteLinkGraphResponse>>;
  listKnowledgeAttachmentProjections(
    ctx: ExecutionContext,
    request: ListKnowledgeAttachmentProjectionsReq,
  ): Promise<Result<KnowledgeAttachmentProjectionListResponse>>;
  getKnowledgeAttachmentContent(
    ctx: ExecutionContext,
    projectionId: string,
  ): Promise<Result<KnowledgeAttachmentContentResponse>>;
  createConfirmedKnowledgeNote(
    ctx: ExecutionContext,
    request: CreateConfirmedKnowledgeNoteReq,
  ): Promise<Result<CreateConfirmedKnowledgeNoteResponse>>;
  adoptKnowledgeDocument(
    ctx: ExecutionContext,
    request: AdoptKnowledgeDocumentReq,
  ): Promise<Result<AdoptKnowledgeDocumentResponse>>;
  ingestGithubWebhook(request: {
    deliveryId: string;
    eventName: string;
    signature: string;
    rawBody: string;
  }): Promise<Result<{ accepted: boolean; duplicate: boolean; reason?: string }>>;
  listKnowledgeWriteRequests(
    ctx: ExecutionContext,
    request: ListKnowledgeWriteRequestsReq,
  ): Promise<Result<ListKnowledgeWriteRequestsRes>>;
  replayKnowledgeWriteRequestProjection(
    ctx: ExecutionContext,
    writeRequestId: string,
  ): Promise<Result<KnowledgeWriteRequestReplayResponse>>;
  /** W7: 按 identity 查询 knowledge projection operation timeline */
  queryKnowledgeTimeline(ctx: ExecutionContext): Promise<Result<OperationTimelineEntry[]>>;
  /** W7: 查询操作审计记录（actor 最小权限） */
  getOperationAudit(
    ctx: ExecutionContext,
    request?: { source?: string; operationId?: string; limit?: number },
  ): Promise<Result<OperationAuditRecord[]>>;
}
