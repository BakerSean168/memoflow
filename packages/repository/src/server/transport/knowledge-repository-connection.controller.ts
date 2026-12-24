import type { Result } from '@memoflow/transport-contracts/result';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import {
  CompleteKnowledgeRepositoryInstallationSchema,
  ConfirmKnowledgeRepositoryHeadSchema,
  CreateKnowledgeRepositoryConnectionSchema,
  DisconnectKnowledgeRepositoryConnectionSchema,
  KnowledgeRepositoryConnectionParamsSchema,
  PreviewKnowledgeRepositoryReconciliationSchema,
  StartKnowledgeRepositoryInstallationSchema,
  type CompleteKnowledgeRepositoryInstallationReq,
  type CompleteKnowledgeRepositoryInstallationRes,
  type ConfirmKnowledgeRepositoryHeadReq,
  type CreateKnowledgeRepositoryConnectionReq,
  type KnowledgeRemoteBindingClientDTO,
  type KnowledgeRepositoryInstallationTokenRes,
  type KnowledgeRepositoryInstallationIntentStatusResponse,
  type KnowledgeRepositoryReconciliationPreview,
  type ListKnowledgeRepositoryConnectionsRes,
  type StartKnowledgeRepositoryInstallationReq,
  type StartKnowledgeRepositoryInstallationRes,
  type DisconnectKnowledgeRepositoryConnectionRes,
  type PreviewKnowledgeRepositoryReconciliationReq,
  ListKnowledgeProjectionsSchema,
  ListKnowledgeNoteProjectionsSchema,
  ListReferenceableKnowledgeDocumentsSchema,
  ListKnowledgeNoteTreeSchema,
  ResolveKnowledgeNoteReferenceSchema,
  CreateConfirmedKnowledgeNoteSchema,
  AdoptKnowledgeDocumentSchema,
  GetKnowledgeNoteLinkGraphSchema,
  ListKnowledgeWriteRequestsSchema,
  type CreateConfirmedKnowledgeNoteReq,
  type CreateConfirmedKnowledgeNoteResponse,
  type AdoptKnowledgeDocumentReq,
  type AdoptKnowledgeDocumentResponse,
  type KnowledgeNoteProjectionClientDTO,
  type KnowledgeNoteProjectionListResponse,
  type KnowledgeNoteTreeResponse,
  type ListKnowledgeNoteProjectionsReq,
  type ListReferenceableKnowledgeDocumentsReq,
  type ReferenceableKnowledgeDocumentListResponse,
  type ListKnowledgeNoteTreeReq,
  type ResolveKnowledgeNoteReferenceReq,
  type GetKnowledgeNoteLinkGraphReq,
  type KnowledgeNoteLinkGraphResponse,
  type KnowledgeAttachmentContentResponse,
  type KnowledgeAttachmentProjectionListResponse,
  type ListKnowledgeAttachmentProjectionsReq,
  type ListKnowledgeWriteRequestsReq,
  type ListKnowledgeWriteRequestsRes,
  type KnowledgeWriteRequestReplayResponse,
} from '@memoflow/repository-contracts';
import { OperationAuditQuerySchema } from '@memoflow/operations-contracts';
import { formatZodErrors } from '@memoflow/utils/result';

export interface KnowledgeRepositoryConnectionUseCases {
  startKnowledgeRepositoryInstallation(
    ctx: ExecutionContext,
    request: StartKnowledgeRepositoryInstallationReq,
  ): Promise<Result<StartKnowledgeRepositoryInstallationRes>>;
  completeKnowledgeRepositoryInstallation(
    ctx: ExecutionContext,
    request: CompleteKnowledgeRepositoryInstallationReq,
  ): Promise<Result<CompleteKnowledgeRepositoryInstallationRes>>;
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
  listKnowledgeWriteRequests(
    ctx: ExecutionContext,
    request: ListKnowledgeWriteRequestsReq,
  ): Promise<Result<ListKnowledgeWriteRequestsRes>>;
  replayKnowledgeWriteRequestProjection(
    ctx: ExecutionContext,
    writeRequestId: string,
  ): Promise<Result<KnowledgeWriteRequestReplayResponse>>;
  queryKnowledgeTimeline(ctx: ExecutionContext): Promise<Result<unknown>>;
  getOperationAudit(
    ctx: ExecutionContext,
    request?: { source?: string; operationId?: string; limit?: number },
  ): Promise<Result<unknown>>;
}

export class KnowledgeRepositoryConnectionController {
  constructor(private readonly useCases: KnowledgeRepositoryConnectionUseCases) {}

  async startInstallation(ctx: ExecutionContext, input: unknown) {
    const parsed = StartKnowledgeRepositoryInstallationSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid GitHub App installation request',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.startKnowledgeRepositoryInstallation(ctx, parsed.data);
  }

  async completeInstallation(ctx: ExecutionContext, input: unknown) {
    const parsed = CompleteKnowledgeRepositoryInstallationSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid GitHub App installation callback',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.completeKnowledgeRepositoryInstallation(ctx, parsed.data);
  }

  async getInstallationIntentStatus(ctx: ExecutionContext, intentId: string) {
    if (!intentId) {
      return fail({ code: 'VALIDATION_ERROR', message: 'installation intent id is required' });
    }
    return this.useCases.getKnowledgeRepositoryInstallationIntentStatus(ctx, intentId);
  }

  async finalizeInstallationIntent(ctx: ExecutionContext, intentId: string) {
    if (!intentId) {
      return fail({ code: 'VALIDATION_ERROR', message: 'installation intent id is required' });
    }
    return this.useCases.finalizeKnowledgeRepositoryInstallationIntent(ctx, intentId);
  }

  async listConnections(ctx: ExecutionContext) {
    return this.useCases.listKnowledgeRepositoryConnections(ctx);
  }

  async refreshObservation(ctx: ExecutionContext, input: unknown) {
    const parsed = KnowledgeRepositoryConnectionParamsSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge remote binding id',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.refreshKnowledgeRepositoryObservation(ctx, parsed.data.connectionId);
  }

  async connect(ctx: ExecutionContext, input: unknown) {
    const parsed = CreateKnowledgeRepositoryConnectionSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge repository connection request',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.connectKnowledgeRepository(ctx, parsed.data);
  }

  async disconnect(ctx: ExecutionContext, input: unknown): Promise<Result<null>> {
    const parsed = DisconnectKnowledgeRepositoryConnectionSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge repository connection id',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    const result = await this.useCases.disconnectKnowledgeRepository(
      ctx,
      parsed.data.connectionId,
      parsed.data.purgeCloudData,
    );
    if (!result.ok) return result as Result<null>;
    // Serialize as data:null (no { disconnected: true } dual-track body).
    return ok(null);
  }

  async issueDesktopToken(ctx: ExecutionContext, input: unknown) {
    const parsed = KnowledgeRepositoryConnectionParamsSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge repository connection id',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.issueDesktopKnowledgeRepositoryToken(ctx, parsed.data.connectionId);
  }

  async previewReconciliation(ctx: ExecutionContext, paramsInput: unknown, bodyInput: unknown) {
    const params = KnowledgeRepositoryConnectionParamsSchema.safeParse(paramsInput);
    const body = PreviewKnowledgeRepositoryReconciliationSchema.safeParse(bodyInput);
    if (!params.success || !body.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge repository reconciliation preview request',
        details: formatZodErrors([
          ...(params.success ? [] : params.error.issues),
          ...(body.success ? [] : body.error.issues),
        ]),
      });
    }
    return this.useCases.previewKnowledgeRepositoryReconciliation(
      ctx,
      params.data.connectionId,
      body.data,
    );
  }

  async confirmHead(ctx: ExecutionContext, paramsInput: unknown, bodyInput: unknown) {
    const params = KnowledgeRepositoryConnectionParamsSchema.safeParse(paramsInput);
    const body = ConfirmKnowledgeRepositoryHeadSchema.safeParse(bodyInput);
    if (!params.success || !body.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge repository HEAD confirmation',
        details: formatZodErrors([
          ...(params.success ? [] : params.error.issues),
          ...(body.success ? [] : body.error.issues),
        ]),
      });
    }
    return this.useCases.confirmKnowledgeRepositoryHead(ctx, params.data.connectionId, body.data);
  }

  async listNotes(ctx: ExecutionContext, input: unknown) {
    const parsed = ListKnowledgeNoteProjectionsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge note query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.listKnowledgeNoteProjections(ctx, parsed.data);
  }

  async listReferenceableDocuments(ctx: ExecutionContext, input: unknown) {
    const parsed = ListReferenceableKnowledgeDocumentsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid referenceable knowledge document query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.listReferenceableKnowledgeDocuments(ctx, parsed.data);
  }

  async listNoteTree(ctx: ExecutionContext, input: unknown) {
    const parsed = ListKnowledgeNoteTreeSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge note tree query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.listKnowledgeNoteTree(ctx, parsed.data);
  }

  async resolveNoteReference(ctx: ExecutionContext, input: unknown) {
    const parsed = ResolveKnowledgeNoteReferenceSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge note reference',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.resolveKnowledgeNoteReference(ctx, parsed.data);
  }

  async getNote(ctx: ExecutionContext, projectionId: string) {
    if (!projectionId) {
      return fail({ code: 'VALIDATION_ERROR', message: 'projectionId is required' });
    }
    return this.useCases.getKnowledgeNoteProjection(ctx, projectionId);
  }

  async getNoteLinkGraph(ctx: ExecutionContext, projectionId: string, input: unknown) {
    const parsed = GetKnowledgeNoteLinkGraphSchema.safeParse(input ?? {});
    if (!projectionId || !parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge note link graph request',
        details: parsed.success ? undefined : formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.getKnowledgeNoteLinkGraph(ctx, projectionId, parsed.data);
  }

  async listAttachments(ctx: ExecutionContext, input: unknown) {
    const parsed = ListKnowledgeProjectionsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge attachment query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.listKnowledgeAttachmentProjections(ctx, parsed.data);
  }

  async getAttachmentContent(ctx: ExecutionContext, projectionId: string) {
    if (!projectionId) {
      return fail({ code: 'VALIDATION_ERROR', message: 'projectionId is required' });
    }
    return this.useCases.getKnowledgeAttachmentContent(ctx, projectionId);
  }

  async createNote(ctx: ExecutionContext, input: unknown) {
    const parsed = CreateConfirmedKnowledgeNoteSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid confirmed knowledge note request',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.createConfirmedKnowledgeNote(ctx, parsed.data);
  }

  async adoptNote(ctx: ExecutionContext, input: unknown) {
    const parsed = AdoptKnowledgeDocumentSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge document adoption request',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.adoptKnowledgeDocument(ctx, parsed.data);
  }

  async listWriteRequests(ctx: ExecutionContext, input: unknown) {
    const parsed = ListKnowledgeWriteRequestsSchema.safeParse(input ?? {});
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid knowledge write request query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.listKnowledgeWriteRequests(ctx, parsed.data);
  }

  async replayWriteRequestProjection(ctx: ExecutionContext, writeRequestId: string) {
    if (!writeRequestId) {
      return fail({ code: 'VALIDATION_ERROR', message: 'writeRequestId is required' });
    }
    return this.useCases.replayKnowledgeWriteRequestProjection(ctx, writeRequestId);
  }

  async queryKnowledgeTimeline(ctx: ExecutionContext) {
    return this.useCases.queryKnowledgeTimeline(ctx);
  }

  async getOperationAudit(ctx: ExecutionContext, input: unknown) {
    const parsed = OperationAuditQuerySchema.safeParse({
      identityId: ctx.identityId,
      ...(typeof input === 'object' && input !== null ? input : {}),
      limit: parseAuditLimit(input),
    });
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: 'Invalid audit query',
        details: formatZodErrors(parsed.error.issues),
      });
    }
    return this.useCases.getOperationAudit(ctx, {
      source: parsed.data.source,
      operationId: parsed.data.operationId,
      limit: parsed.data.limit,
    });
  }
}

function parseAuditLimit(input: unknown): number | undefined {
  if (typeof input === 'object' && input !== null && 'limit' in input) {
    const raw = Number((input as { limit: unknown }).limit);
    if (Number.isFinite(raw)) return Math.min(200, Math.max(1, Math.floor(raw)));
  }
  return 50;
}
