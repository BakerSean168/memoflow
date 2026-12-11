import type { ConversationStatus } from '@memoflow/ai-contracts';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
} from '@memoflow/time';
import { IdentityId } from '@memoflow/utils/domain';
import { AIConversation } from '../../../../domain/aggregates/ai-conversation';
import { AiConversationId } from '../../../../domain/value-objects/ai-conversation-id';

export interface PowerSyncAIConversationRow {
  id: string;
  identity_id: string;
  name: string;
  status: string;
  version: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface PowerSyncAIConversationWriteRow {
  id: string;
  identity_id: string;
  name: string;
  status: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

function normalizeConversationStatus(status: string): ConversationStatus {
  if (status === 'ACTIVE') return 'Active';
  if (status === 'ARCHIVED') return 'Archived';
  return status as ConversationStatus;
}

export class PowerSyncAIConversationMapper {
  static toDomain(row: PowerSyncAIConversationRow): AIConversation {
    const deletedAtMs = decodeNullableIsoInstant(row.deleted_at);
    return AIConversation.load({
      id: AiConversationId.of(row.id),
      identityId: IdentityId.of(row.identity_id),
      name: row.name,
      status: normalizeConversationStatus(row.status),
      version: row.version ?? 1,
      createdAt: new Date(decodeIsoInstant(row.created_at)),
      updatedAt: new Date(decodeIsoInstant(row.updated_at)),
      deletedAt: deletedAtMs === null ? null : new Date(deletedAtMs),
    });
  }

  static toPersistence(conversation: AIConversation): PowerSyncAIConversationWriteRow {
    const dto = conversation.toServerDTO();
    return {
      id: String(dto.id),
      identity_id: String(dto.identityId),
      name: dto.name,
      status: dto.status,
      version: dto.version,
      created_at: encodeIsoInstant(dto.createdAt),
      updated_at: encodeIsoInstant(dto.updatedAt),
      deleted_at: encodeNullableIsoInstant(dto.deletedAt),
    };
  }
}
