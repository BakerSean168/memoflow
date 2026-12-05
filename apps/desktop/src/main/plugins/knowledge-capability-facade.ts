import { createHash } from 'node:crypto';
import {
  ReadLocalVaultNoteReqSchema,
  LocalVaultNoteDTOSchema,
  KnowledgeNoteReadResSchema,
  KnowledgeReportSaveReqSchema,
  KnowledgeDocumentRefSchema,
  KnowledgeDocumentIdSchema,
  type ReadLocalVaultNoteReq,
  type KnowledgeNoteReadRes,
  type KnowledgeReportSaveReq,
  type KnowledgeDocumentRef,
} from '@memoflow/repository-contracts';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';
import { BusinessCapabilityError } from './business-capability-catalog';

/**
 * Read and binding are always bound so a plugin can cite a complete document
 * reference; the owner write chain is bound when the source exposes it.
 */
export type KnowledgeCapabilityPort = Pick<LocalVaultElectronPort, 'readNote' | 'getBinding'> &
  Partial<Pick<LocalVaultElectronPort, 'writeNote' | 'findNoteById'>>;

function safeReportPath(title: string): string {
  const base = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'Report';
  return `notes/${base}.md`;
}

/** Deterministic document identity so the same report replay resolves one note. */
function reportDocumentId(requestId: string) {
  const hex = createHash('sha256')
    .update(`memoflow.knowledge.write:report:${requestId}`)
    .digest('hex');
  return KnowledgeDocumentIdSchema.parse(
    `kdoc_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
  );
}

/** The selected paths come from the host, never from another plugin's grants. */
export function createKnowledgeCapabilityFacade(
  port: KnowledgeCapabilityPort,
  selectedPaths: ReadonlySet<string>,
) {
  return Object.freeze({
    async readSelected(input: ReadLocalVaultNoteReq): Promise<KnowledgeNoteReadRes> {
      const parsed = ReadLocalVaultNoteReqSchema.safeParse(input);
      if (!parsed.success) throw new BusinessCapabilityError('INVALID_INPUT', parsed.error.message);
      if (!selectedPaths.has(parsed.data.relativePath))
        throw new BusinessCapabilityError('NOT_AUTHORIZED', 'Note is not selected');
      const note = LocalVaultNoteDTOSchema.parse(await port.readNote(parsed.data));
      const documentId = note.knowledgeDocumentId;
      if (!documentId)
        throw new BusinessCapabilityError(
          'INVALID_INPUT',
          'The selected note has no stable knowledge identity',
        );
      const snapshot = await port.getBinding();
      if (!snapshot)
        throw new BusinessCapabilityError('UNAVAILABLE', 'No Local Vault is selected');
      // The plugin never sees the binding; the owner resolves the complete ref for it.
      return KnowledgeNoteReadResSchema.parse({
        ...note,
        documentRef: {
          knowledgeSpaceId: snapshot.binding.knowledgeSpaceId,
          documentId,
        },
      });
    },

    /**
     * Saves a report through the Knowledge owner write chain and returns the
     * durable document reference Relation resolves; never touches the file
     * system directly. The same `requestId` replays the existing note.
     */
    async saveReport(input: KnowledgeReportSaveReq): Promise<KnowledgeDocumentRef> {
      const parsed = KnowledgeReportSaveReqSchema.safeParse(input);
      if (!parsed.success) throw new BusinessCapabilityError('INVALID_INPUT', parsed.error.message);
      const writeNote = port.writeNote?.bind(port);
      const findNoteById = port.findNoteById?.bind(port);
      if (!writeNote || !findNoteById)
        throw new BusinessCapabilityError('UNAVAILABLE', 'Knowledge write is not available');

      const documentId = reportDocumentId(parsed.data.requestId);
      const written = await writeNote({
        relativePath: parsed.data.relativePath ?? safeReportPath(parsed.data.title),
        contentMarkdown: parsed.data.contentMarkdown,
        requestId: parsed.data.requestId,
        knowledgeDocumentId: documentId,
      });
      const match = await findNoteById(written.note.knowledgeDocumentId ?? documentId);
      if (!match) throw new BusinessCapabilityError('INTERNAL', 'Written note cannot be resolved');
      return KnowledgeDocumentRefSchema.parse({
        knowledgeSpaceId: match.binding.knowledgeSpaceId,
        documentId: match.note.knowledgeDocumentId ?? documentId,
      });
    },
  });
}
