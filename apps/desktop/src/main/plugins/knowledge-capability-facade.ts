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
export type KnowledgeCapabilityPort = Pick<
  LocalVaultElectronPort,
  'readNote' | 'getBinding' | 'findNoteById'
> &
  Partial<Pick<LocalVaultElectronPort, 'writeNote'>>;

function safeReportPath(title: string): string {
  const base = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'Report';
  return `notes/${base}.md`;
}

/**
 * The selected document ids come from the host selection, never from another
 * plugin's grants. Authorization resolves each selected id to its current
 * relative path through the owner, so a renamed note stays readable and an
 * unselected path is rejected before any content is read.
 */
export function createKnowledgeCapabilityFacade(
  port: KnowledgeCapabilityPort,
  selectedDocumentIds: ReadonlySet<string>,
) {
  return Object.freeze({
    async readSelected(input: ReadLocalVaultNoteReq): Promise<KnowledgeNoteReadRes> {
      const parsed = ReadLocalVaultNoteReqSchema.safeParse(input);
      if (!parsed.success) throw new BusinessCapabilityError('INVALID_INPUT', parsed.error.message);
      const selectedPaths = new Set<string>();
      for (const rawId of selectedDocumentIds) {
        const id = KnowledgeDocumentIdSchema.safeParse(rawId);
        if (!id.success) continue;
        const match = await port.findNoteById(id.data).catch(() => null);
        if (match) selectedPaths.add(match.note.relativePath);
      }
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
      if (!snapshot) throw new BusinessCapabilityError('UNAVAILABLE', 'No Local Vault is selected');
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
      const findNoteById = port.findNoteById.bind(port);
      if (!writeNote)
        throw new BusinessCapabilityError('UNAVAILABLE', 'Knowledge write is not available');

      const snapshot = await port.getBinding();
      if (!snapshot) throw new BusinessCapabilityError('UNAVAILABLE', 'No Local Vault is selected');
      const written = await writeNote({
        operation: 'create',
        expectedBindingId: snapshot.binding.id,
        relativePath: parsed.data.relativePath ?? safeReportPath(parsed.data.title),
        contentMarkdown: parsed.data.contentMarkdown,
        requestId: parsed.data.requestId,
      });
      const documentId = written.note.knowledgeDocumentId;
      if (!documentId)
        throw new BusinessCapabilityError('INTERNAL', 'Written note has no stable identity');
      const match = await findNoteById(documentId);
      if (!match) throw new BusinessCapabilityError('INTERNAL', 'Written note cannot be resolved');
      return KnowledgeDocumentRefSchema.parse({
        knowledgeSpaceId: match.binding.knowledgeSpaceId,
        documentId,
      });
    },
  });
}
