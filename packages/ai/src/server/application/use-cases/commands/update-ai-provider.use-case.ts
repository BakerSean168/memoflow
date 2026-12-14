import type { Result } from '@memoflow/transport-contracts/result';
import { ok, error } from '@memoflow/transport-contracts/result';
import type {
  AIProviderConfigServerDTO,
  UpdateAIProviderConfigReq,
  AIProviderConfigClientDTO,
} from '@memoflow/ai-contracts';
import type {
  EditableProviderFields,
  IAIProviderConfigRepository,
} from '../../../domain/repositories/i-ai-provider-config-repository';
import { toClientDTO } from './ai-provider-config-helpers';

/**
 * Ordinary Provider metadata edit.
 *
 * The edit writes only editable metadata under the version this read observed.
 * Connection material (endpoint, credential reference, default model) and the
 * soft-delete marker stay owned by the replacement and delete transactions, so a
 * late rename can never roll a replaced connection back to a revoked credential
 * and can never resurrect a deleted Provider.
 */
export class UpdateAIProviderUseCase {
  constructor(private readonly providerConfigRepository: IAIProviderConfigRepository) {}

  async execute(
    identityId: string,
    id: string,
    request: UpdateAIProviderConfigReq,
  ): Promise<Result<AIProviderConfigClientDTO>> {
    const current = await this.providerConfigRepository.findByIdForIdentity(identityId, id);
    if (!current) {
      return error('NOT_FOUND', 'Provider not found');
    }

    const nextIsActive = request.isActive ?? current.isActive;
    const fields: EditableProviderFields = {
      name: request.name?.trim() ?? current.name,
      isActive: nextIsActive,
    };
    if (request.isActive === false || request.isDefault !== undefined) {
      fields.isDefault = nextIsActive && request.isDefault === true;
    }
    const updatedAt = Date.now();

    const outcome = await this.providerConfigRepository.updateEditableFields({
      identityId,
      id,
      expectedVersion: current.version,
      fields,
      updatedAt,
    });
    if (outcome === 'CONFLICT') {
      return error(
        'CONFLICT',
        'Provider changed while the edit was being saved; refresh and try again',
      );
    }
    if (outcome === 'NOT_FOUND') {
      return error('NOT_FOUND', 'Provider not found');
    }

    const updated: AIProviderConfigServerDTO = {
      ...current,
      ...fields,
      updatedAt,
      version: current.version + 1,
    };
    return ok(toClientDTO(updated));
  }
}
