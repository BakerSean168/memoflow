import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';
import type {
  IAIProviderConfigRepository,
  UpdateEditableProviderInput,
  UpdateEditableProviderOutcome,
} from '../../../domain/repositories/i-ai-provider-config-repository';
import { encodeIsoInstant } from '@memoflow/time';
import { PowerSyncAIProviderConfigMapper, type PowerSyncAIProviderConfigRow } from './mappers';

export class PowerSyncAIProviderConfigRepository implements IAIProviderConfigRepository {
  constructor(private readonly db: IElectronDatabase) {}

  async findByIdForIdentity(
    identityId: string,
    id: string,
  ): Promise<AIProviderConfigServerDTO | null> {
    const row = await this.db.getOptional<PowerSyncAIProviderConfigRow>(
      `SELECT * FROM ai_provider_configs WHERE id = ? AND identity_id = ? AND deleted_at IS NULL LIMIT 1`,
      [id, identityId],
    );
    return row ? PowerSyncAIProviderConfigMapper.toDTO(row) : null;
  }

  /**
   * Ordinary metadata edit: editable fields only, under the observed version,
   * never on a deleted Provider.
   */
  async updateEditableFields(
    input: UpdateEditableProviderInput,
  ): Promise<UpdateEditableProviderOutcome> {
    const updatedAt = encodeIsoInstant(input.updatedAt);
    return this.db.writeTransaction(async (tx) => {
      // PowerSync view writes report zero rowsAffected even when they land, so
      // the outcome comes from the row read inside this write transaction.
      const current = await tx.getOptional<{ version: number; deleted_at: string | null }>(
        `SELECT COALESCE(version, 1) AS version, deleted_at
         FROM ai_provider_configs WHERE id = ? AND identity_id = ? LIMIT 1`,
        [input.id, input.identityId],
      );
      if (!current || current.deleted_at != null) return 'NOT_FOUND' as const;
      if (current.version !== input.expectedVersion) return 'CONFLICT' as const;

      if (input.fields.isDefault) {
        await tx.execute(
          `UPDATE ai_provider_configs SET is_default = 0, version = COALESCE(version, 1) + 1, updated_at = ?
           WHERE identity_id = ? AND id <> ? AND is_default = 1 AND deleted_at IS NULL`,
          [updatedAt, input.identityId, input.id],
        );
      }

      await tx.execute(
        `UPDATE ai_provider_configs
         SET name = ?,
             is_active = ?,
             is_default = COALESCE(?, is_default),
             version = COALESCE(version, 1) + 1,
             updated_at = ?
         WHERE id = ? AND identity_id = ? AND COALESCE(version, 1) = ? AND deleted_at IS NULL`,
        [
          input.fields.name,
          input.fields.isActive ? 1 : 0,
          input.fields.isDefault === undefined ? null : Number(input.fields.isDefault),
          updatedAt,
          input.id,
          input.identityId,
          input.expectedVersion,
        ],
      );
      return 'UPDATED' as const;
    });
  }

  async findByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO[]> {
    const rows = await this.db.getAll<PowerSyncAIProviderConfigRow>(
      `SELECT * FROM ai_provider_configs
       WHERE identity_id = ? AND deleted_at IS NULL
       ORDER BY priority ASC, created_at ASC`,
      [identityId],
    );
    return rows.map((row) => PowerSyncAIProviderConfigMapper.toDTO(row));
  }

  async findDefaultByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO | null> {
    const row = await this.db.getOptional<PowerSyncAIProviderConfigRow>(
      `SELECT * FROM ai_provider_configs
       WHERE identity_id = ? AND is_default = 1 AND is_active = 1 AND deleted_at IS NULL
       LIMIT 1`,
      [identityId],
    );
    return row ? PowerSyncAIProviderConfigMapper.toDTO(row) : null;
  }

  async delete(identityId: string, id: string): Promise<void> {
    const existing = await this.findByIdForIdentity(identityId, id);
    if (!existing) {
      throw new Error('Provider config not found for the current identity.');
    }
    const now = encodeIsoInstant(Date.now());
    await this.db.execute(
      `UPDATE ai_provider_configs SET is_default = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND identity_id = ?`,
      [now, now, id, identityId],
    );
  }

  async setDefaultForIdentity(identityId: string, id: string) {
    return this.db.writeTransaction(async (tx) => {
      const provider = await tx.getOptional<{ id: string }>(
        `SELECT id FROM ai_provider_configs
         WHERE id = ? AND identity_id = ? AND is_active = 1 AND deleted_at IS NULL
         LIMIT 1`,
        [id, identityId],
      );
      if (!provider) {
        return 'NOT_FOUND' as const;
      }

      const now = encodeIsoInstant(Date.now());
      await tx.execute(
        `UPDATE ai_provider_configs SET is_default = 0, version = COALESCE(version, 1) + 1, updated_at = ?
         WHERE identity_id = ? AND id <> ? AND is_default = 1 AND deleted_at IS NULL`,
        [now, identityId, id],
      );
      await tx.execute(
        `UPDATE ai_provider_configs
         SET is_default = 1, version = COALESCE(version, 1) + 1, updated_at = ?
         WHERE id = ? AND identity_id = ? AND is_active = 1 AND deleted_at IS NULL`,
        [now, id, identityId],
      );
      return 'SET' as const;
    });
  }
}
