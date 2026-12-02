import {
  ReadLocalVaultNoteReqSchema,
  LocalVaultNoteDTOSchema,
  type ReadLocalVaultNoteReq,
  type LocalVaultNoteDTO,
} from '@memoflow/repository-contracts';
import type { LocalVaultElectronPort } from '@memoflow/repository/electron';
import { BusinessCapabilityError } from './business-capability-catalog';

/** The selected paths come from the host, never from another plugin's grants. */
export function createKnowledgeCapabilityFacade(
  port: Pick<LocalVaultElectronPort, 'readNote'>,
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
  });
}
