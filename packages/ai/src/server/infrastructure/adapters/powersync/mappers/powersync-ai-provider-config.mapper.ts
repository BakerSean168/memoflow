import type { AIProviderConfigServerDTO } from '@memoflow/ai-contracts';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
} from '@memoflow/time';

export interface PowerSyncAIProviderConfigRow {
  id: string;
  identity_id: string;
  name: string;
  provider_definition_id: string;
  base_url: string;
  credential_ref: string;
  default_model: string | null;
  available_models: string | null;
  is_active: number | null;
  is_default: number | null;
  priority: number | null;
  version: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface PowerSyncAIProviderConfigWriteRow {
  id: string;
  identity_id: string;
  name: string;
  provider_definition_id: string;
  base_url: string;
  credential_ref: string;
  default_model: string | null;
  is_active: number;
  is_default: number;
  priority: number;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export class PowerSyncAIProviderConfigMapper {
  static toDTO(row: PowerSyncAIProviderConfigRow): AIProviderConfigServerDTO {
    return {
      id: row.id as AIProviderConfigServerDTO['id'],
      identityId: row.identity_id as AIProviderConfigServerDTO['identityId'],
      name: row.name,
      providerDefinitionId:
        row.provider_definition_id as AIProviderConfigServerDTO['providerDefinitionId'],
      baseUrl: row.base_url,
      credentialRef: row.credential_ref as AIProviderConfigServerDTO['credentialRef'],
      defaultModel: row.default_model,
      isActive: row.is_active === 1,
      isDefault: row.is_default === 1,
      priority: row.priority ?? 100,
      version: row.version ?? 1,
      createdAt: decodeIsoInstant(row.created_at),
      updatedAt: decodeIsoInstant(row.updated_at),
      deletedAt: decodeNullableIsoInstant(row.deleted_at),
    };
  }

  static toPersistence(config: AIProviderConfigServerDTO): PowerSyncAIProviderConfigWriteRow {
    return {
      id: String(config.id),
      identity_id: String(config.identityId),
      name: config.name,
      provider_definition_id: config.providerDefinitionId,
      base_url: config.baseUrl,
      credential_ref: String(config.credentialRef),
      default_model: config.defaultModel,
      is_active: config.isActive ? 1 : 0,
      is_default: config.isDefault ? 1 : 0,
      priority: config.priority,
      version: config.version,
      created_at: encodeIsoInstant(config.createdAt),
      updated_at: encodeIsoInstant(config.updatedAt),
      deleted_at: encodeNullableIsoInstant(config.deletedAt),
    };
  }
}
