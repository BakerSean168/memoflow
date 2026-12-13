/**
 * AIProviderConfig Prisma Repository
 *
 * Prisma implementation of IAIProviderConfigRepository.
 * Supports both PostgreSQL (API) and SQLite (Desktop).
 */

import type {
  PrismaClient,
  Prisma,
  AiProviderConfig as PrismaAiProviderConfig,
} from '@memoflow/database';
import type { IAIProviderConfigRepository } from '../../../domain';
import type {
  UpdateEditableProviderInput,
  UpdateEditableProviderOutcome,
} from '../../../domain/repositories/i-ai-provider-config-repository';
import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';

/**
 * Raised inside the edit transaction when the versioned write loses a race, so
 * the transaction rolls back the default switch it already performed.
 */
class EditableProviderConflict extends Error {}

/**
 * AIProviderConfig Prisma Repository
 *
 * Prisma implementation of IAIProviderConfigRepository.
 */
export class AIProviderConfigPrismaRepository implements IAIProviderConfigRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findByIdForIdentity(
    identityId: string,
    id: string,
  ): Promise<AIProviderConfigServerDTO | null> {
    const row = await this.prisma.aiProviderConfig.findFirst({
      where: { id, identityId, deletedAt: null },
    });

    return row ? this.toServerDTO(row) : null;
  }

  /**
   * Ordinary metadata edit: editable fields only, under the observed version,
   * never on a deleted Provider.
   */
  async updateEditableFields(
    input: UpdateEditableProviderInput,
  ): Promise<UpdateEditableProviderOutcome> {
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const current = await tx.aiProviderConfig.findFirst({
          where: { id: input.id, identityId: input.identityId, deletedAt: null },
          select: { id: true, version: true },
        });
        if (!current) return 'NOT_FOUND' as const;
        if (current.version !== input.expectedVersion) return 'CONFLICT' as const;

        if (input.fields.isDefault) {
          await tx.$queryRawUnsafe(
            'SELECT pg_advisory_xact_lock(hashtext($1))::text AS acquired',
            input.identityId,
          );
          await tx.aiProviderConfig.updateMany({
            where: {
              identityId: input.identityId,
              id: { not: input.id },
              isDefault: true,
              deletedAt: null,
            },
            data: { isDefault: false, version: { increment: 1 } },
          });
        }

        const updated = await tx.aiProviderConfig.updateMany({
          where: {
            id: input.id,
            identityId: input.identityId,
            version: input.expectedVersion,
            deletedAt: null,
          },
          data: {
            name: input.fields.name,
            isActive: input.fields.isActive,
            ...(input.fields.isDefault !== undefined ? { isDefault: input.fields.isDefault } : {}),
            version: input.expectedVersion + 1,
            updatedAt: new Date(input.updatedAt),
          },
        });
        if (updated.count !== 1) {
          // Roll the transaction back so the default switch above cannot survive
          // a lost race, then report the conflict to the caller.
          throw new EditableProviderConflict();
        }
        return 'UPDATED' as const;
      });
    } catch (error) {
      if (error instanceof EditableProviderConflict) return 'CONFLICT';
      throw error;
    }
  }

  async findByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO[]> {
    const rows = await this.prisma.aiProviderConfig.findMany({
      where: { identityId, deletedAt: null },
      orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
    });

    return rows.map((row: PrismaAiProviderConfig) => this.toServerDTO(row));
  }

  async findDefaultByIdentityId(identityId: string): Promise<AIProviderConfigServerDTO | null> {
    const row = await this.prisma.aiProviderConfig.findFirst({
      where: { identityId, isDefault: true, isActive: true, deletedAt: null },
    });

    return row ? this.toServerDTO(row) : null;
  }

  async delete(identityId: string, id: string): Promise<void> {
    const updated = await this.prisma.aiProviderConfig.updateMany({
      where: { id, identityId, deletedAt: null },
      data: {
        isDefault: false,
        deletedAt: new Date(),
      },
    });
    if (updated.count !== 1) {
      throw new Error('Provider config not found for the current identity.');
    }
  }

  async setDefaultForIdentity(identityId: string, id: string) {
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$queryRawUnsafe(
          'SELECT pg_advisory_xact_lock(hashtext($1))::text AS acquired',
          identityId,
        );

        const provider = await tx.aiProviderConfig.findFirst({
          where: { id, identityId, isActive: true, deletedAt: null },
          select: { id: true },
        });
        if (!provider) {
          return 'NOT_FOUND' as const;
        }

        await tx.aiProviderConfig.updateMany({
          where: { identityId, id: { not: id }, isDefault: true, deletedAt: null },
          data: { isDefault: false, version: { increment: 1 } },
        });
        const updated = await tx.aiProviderConfig.updateMany({
          where: { id, identityId, isActive: true, deletedAt: null },
          data: { isDefault: true, version: { increment: 1 } },
        });
        if (updated.count !== 1) throw new EditableProviderConflict();
        return 'SET' as const;
      });
    } catch (error) {
      if (error instanceof EditableProviderConflict) return 'CONFLICT';
      throw error;
    }
  }

  private toServerDTO(row: PrismaAiProviderConfig): AIProviderConfigServerDTO {
    return {
      id: row.id as AIProviderConfigServerDTO['id'],
      identityId: row.identityId as AIProviderConfigServerDTO['identityId'],
      name: row.name,
      providerDefinitionId:
        row.providerDefinitionId as AIProviderConfigServerDTO['providerDefinitionId'],
      baseUrl: row.baseUrl,
      credentialRef: row.credentialRef as AIProviderConfigServerDTO['credentialRef'],
      defaultModel: row.defaultModel,
      isActive: row.isActive,
      isDefault: row.isDefault,
      priority: row.priority,
      version: row.version,
      createdAt: new Date(row.createdAt).getTime(),
      updatedAt: new Date(row.updatedAt).getTime(),
      deletedAt: row.deletedAt ? new Date(row.deletedAt).getTime() : null,
    };
  }
}
