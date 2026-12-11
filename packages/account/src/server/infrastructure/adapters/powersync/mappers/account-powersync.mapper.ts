/**
 * Account PowerSync row mapper.
 * Residual 1081 keep-boundary: private static parseJson throws on invalid JSON
 * (required string columns). Intentionally not utils parseJson/parseJsonSafe
 * (null/undefined + fallback, never throw).
 * Soft residual 1091: api PowerSync parseJsonLikeString keep-boundary (no force-merge).
 * Soft residual 1095: data-portability parseJsonField keep-boundary (no force-merge).
 */
import type { AccountState } from '../../../../domain';
import { Account } from '../../../../domain';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
} from '@memoflow/time';
import { IdentityId } from '@memoflow/utils/domain';
import {
  AccountProfile,
  AccountStatus,
  normalizeStoredAccountProfile,
} from '../../../../domain/value-objects';

export type PowerSyncAccountRow = {
  id: string;
  status: string;
  profile: string;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

export class AccountPowerSyncMapper {
  static toDomain(row: PowerSyncAccountRow): Account {
    const profile = normalizeStoredAccountProfile(this.parseJson<unknown>(row.profile));

    const state: AccountState = {
      id: IdentityId.of(row.id),
      status: AccountStatus.of(row.status),
      profile: AccountProfile.create(profile),
      createdAt: decodeIsoInstant(row.created_at),
      updatedAt: decodeIsoInstant(row.updated_at),
      closedAt: decodeNullableIsoInstant(row.closed_at),
      // Desktop rows are a local mirror; cloud avatar sync owns this signal.
      avatarUpdatedAt: null,
    };

    return Account.load(state);
  }

  static toRow(account: Account): PowerSyncAccountRow {
    const profile = account.profile.toDTO();

    return {
      id: account.id.toString(),
      status: account.status.toString(),
      profile: JSON.stringify(profile),
      created_at: encodeIsoInstant(account.createdAt),
      updated_at: encodeIsoInstant(account.updatedAt),
      closed_at: encodeNullableIsoInstant(account.closedAt),
    };
  }

  // Residual 1081 keep-boundary: throw-on-invalid parse (no fallback dual).
  private static parseJson<T>(value: string): T {
    return JSON.parse(value) as T;
  }

  private static toBoolean(value: number | boolean | null | undefined): boolean {
    return value === true || value === 1;
  }

  private static toInteger(value: boolean): number {
    return value ? 1 : 0;
  }
}
