import type { KnowledgeDocumentId, KnowledgeDocumentRef } from '@memoflow/repository-contracts';
import { KnowledgeDocumentRefSchema } from '@memoflow/repository-contracts';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';
import type {
  BindGoalKnowledgeNoteReq,
  BindGoalKnowledgeNoteRes,
  GoalKnowledgeLinkReq,
  GoalKnowledgeRelation,
} from '@memoflow/relation-contracts';
import { BindGoalKnowledgeNoteResSchema } from '@memoflow/relation-contracts';
import type { Result } from '@memoflow/transport-contracts/result';

export type BindGoalKnowledgeNoteErrorCode =
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

/** Typed binding failure so the IPC layer can keep the distinction. */
export class BindGoalKnowledgeNoteError extends Error {
  constructor(
    readonly code: BindGoalKnowledgeNoteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BindGoalKnowledgeNoteError';
  }
}

export interface BindGoalKnowledgeNoteDeps {
  readonly goals: {
    getGoal(goalId: string, identityId: string): Promise<Result<{ id: string }>>;
  };
  readonly vault: Pick<
    LocalVaultElectronPort,
    'getBinding' | 'ensureStableDocumentIdentity' | 'findNoteById'
  >;
  readonly link: (
    identityId: string,
    request: GoalKnowledgeLinkReq,
  ) => Promise<GoalKnowledgeRelation>;
}

interface Receipt {
  signature: string;
  result: BindGoalKnowledgeNoteRes;
}

const MAX_RECEIPTS = 200;

/**
 * One command for "bind this note to this Goal".
 *
 * Order is fixed: ownership and binding checks, then the metadata-only identity
 * write, then the relation edge with the real stable ref. A failed identity never
 * writes an edge; an identity that succeeded but could not be linked returns a
 * retryable partial result, keeping the marker in place.
 */
export class BindGoalKnowledgeNoteService {
  private readonly receipts = new Map<string, Receipt>();

  constructor(private readonly deps: BindGoalKnowledgeNoteDeps) {}

  /** Establish only the document-carried identity; never creates a relation. */
  async ensureIdentity(candidate: BindGoalKnowledgeNoteReq['candidate']) {
    const snapshot = await this.deps.vault.getBinding();
    if (!snapshot) {
      throw new BindGoalKnowledgeNoteError('NOT_FOUND', 'No local Vault is selected');
    }
    if (snapshot.binding.id !== candidate.bindingId) {
      throw new BindGoalKnowledgeNoteError(
        'CONFLICT',
        'The note candidate belongs to another Vault binding',
      );
    }

    // Identity failures surface as-is (conflict / forbidden / validation) and
    // never reach the relation write.
    const identity = await this.deps.vault.ensureStableDocumentIdentity({
      bindingId: candidate.bindingId,
      relativePath: candidate.relativePath,
      expectedContentHash: candidate.contentHash,
    });
    if (candidate.documentId && candidate.documentId !== identity.documentId) {
      throw new BindGoalKnowledgeNoteError(
        'CONFLICT',
        'The note now carries a different stable identity',
      );
    }

    const match = await this.deps.vault.findNoteById(identity.documentId as KnowledgeDocumentId);
    if (!match || match.binding.id !== snapshot.binding.id) {
      throw new BindGoalKnowledgeNoteError(
        'CONFLICT',
        'The stable note identity could not be resolved in the active Vault',
      );
    }
    const knowledgeDocument: KnowledgeDocumentRef = KnowledgeDocumentRefSchema.parse({
      knowledgeSpaceId: match.binding.knowledgeSpaceId,
      documentId: identity.documentId,
    });

    return { identity, knowledgeDocument };
  }

  async bind(
    identityId: string,
    request: BindGoalKnowledgeNoteReq,
  ): Promise<BindGoalKnowledgeNoteRes> {
    const signature = [
      request.goalId,
      request.candidate.bindingId,
      request.candidate.relativePath,
      request.candidate.contentHash,
    ].join('\u0000');
    const receipt = this.receipts.get(request.requestId);
    if (receipt) {
      if (receipt.signature !== signature) {
        throw new BindGoalKnowledgeNoteError(
          'CONFLICT',
          'Binding request id was reused for a different note',
        );
      }
      return structuredClone(receipt.result);
    }

    const goal = await this.deps.goals.getGoal(request.goalId, identityId);
    if (!goal.ok) {
      throw new BindGoalKnowledgeNoteError(
        'VALIDATION_ERROR',
        'Goal does not belong to the current identity',
      );
    }

    const { identity, knowledgeDocument } = await this.ensureIdentity(request.candidate);

    let relationId: string | null = null;
    let retryable = true;
    try {
      const relation = await this.deps.link(identityId, {
        goalId: request.goalId,
        knowledgeDocument,
      });
      relationId = relation.relationId;
      retryable = false;
    } catch {
      // Ruling：身份已建立时保留 marker，返回可重试的部分状态。
    }

    const result = BindGoalKnowledgeNoteResSchema.parse({
      status: retryable ? 'partial' : 'linked',
      documentId: identity.documentId,
      relationId,
      markerCreated: identity.created,
      knowledgeDocument,
      retryable,
    });
    // Only completed bindings are replayed. A partial result must re-attempt the
    // edge on retry; the marker already on disk makes the second identity call
    // reuse the same document id.
    if (!retryable) this.remember(request.requestId, { signature, result });
    return structuredClone(result);
  }

  private remember(requestId: string, receipt: Receipt): void {
    this.receipts.set(requestId, receipt);
    while (this.receipts.size > MAX_RECEIPTS) {
      const oldest = this.receipts.keys().next().value;
      if (oldest === undefined) break;
      this.receipts.delete(oldest);
    }
  }
}
