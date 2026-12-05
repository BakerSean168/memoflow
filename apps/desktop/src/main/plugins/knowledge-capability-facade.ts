import { createHash } from 'node:crypto';
import {
  ReadLocalVaultNoteReqSchema,
  LocalVaultNoteDTOSchema,
  KnowledgeReportSaveReqSchema,
  KnowledgeDocumentRefSchema,
  KnowledgeDocumentIdSchema,
  type ReadLocalVaultNoteReq,
  type LocalVaultNoteDTO,
  type KnowledgeReportSaveReq,
  type KnowledgeDocumentRef,
} from '@memoflow/repository-contracts';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';
import { BusinessCapabilityError } from './business-capability-catalog';

/** Read is always bound; the owner write chain is bound when the source exposes it. */
export type KnowledgeCapabilityPort = Pick<LocalVaultElectronPort, 'readNote'> &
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
    async readSelected(input: ReadLocalVaultNoteReq): Promise<LocalVaultNoteDTO> {
      const parsed = ReadLocalVaultNoteReqSchema.safeParse(input);
      if (!parsed.success) throw new BusinessCapabilityError('INVALID_INPUT', parsed.error.message);
      if (!selectedPaths.has(parsed.data.relativePath))
        throw new BusinessCapabilityError('NOT_AUTHORIZED', 'Note is not selected');
      return LocalVaultNoteDTOSchema.parse(await port.readNote(parsed.data));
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
