import type { PreferenceNamespace } from '@memoflow/setting-contracts';
import {
  parsePreferenceNamespace,
  parsePreferenceNamespacePayload,
} from '@memoflow/setting-contracts';
import { decodeIsoInstant, encodeIsoInstant } from '@memoflow/time';
import { UserPreferenceDocument } from '../../../preferences/user-preference-document';

export interface PowerSyncUserPreferenceRow {
  id: string;
  identity_id: string;
  namespace: string;
  payload: string;
  revision: number;
  created_at: string;
  updated_at: string;
}

export class PowerSyncUserPreferenceMapper {
  static toDomain(row: PowerSyncUserPreferenceRow): UserPreferenceDocument {
    const namespace = parsePreferenceNamespace(row.namespace);
    const payload = parsePreferenceNamespacePayload(namespace, JSON.parse(row.payload) as unknown);
    return UserPreferenceDocument.load({
      id: row.id,
      identityId: row.identity_id,
      namespace,
      payload,
      revision: Number(row.revision),
      createdAt: decodeIsoInstant(row.created_at),
      updatedAt: decodeIsoInstant(row.updated_at),
    });
  }

  static toPersistence(document: UserPreferenceDocument): {
    id: string;
    identityId: string;
    namespace: PreferenceNamespace;
    payload: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
  } {
    const state = document.snapshot();
    return {
      id: state.id,
      identityId: state.identityId,
      namespace: state.namespace,
      payload: JSON.stringify(state.payload),
      revision: state.revision,
      createdAt: encodeIsoInstant(state.createdAt),
      updatedAt: encodeIsoInstant(state.updatedAt),
    };
  }
}
