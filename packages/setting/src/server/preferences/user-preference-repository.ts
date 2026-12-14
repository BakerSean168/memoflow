import type { PreferenceNamespace } from '@memoflow/setting-contracts';
import type { UserPreferenceDocument } from './user-preference-document';

export type PreferenceCreateResult =
  | { kind: 'created'; document: UserPreferenceDocument }
  | { kind: 'exists'; document: UserPreferenceDocument };

export type PreferenceCompareAndSwapResult =
  | { kind: 'updated'; document: UserPreferenceDocument }
  | { kind: 'conflict'; latest: UserPreferenceDocument }
  | { kind: 'missing' };

export interface PreferenceResetRequest {
  /** Desired row for write entries; the canonical row for validation-only entries. */
  readonly document: UserPreferenceDocument;
  /** 0 requires a missing row; otherwise the exact current revision. */
  readonly expectedRevision: number;
  /** False validates the revision without rewriting an already-canonical row. */
  readonly write: boolean;
}

export type PreferenceResetManyResult =
  | { kind: 'reset'; documents: readonly UserPreferenceDocument[] }
  | {
      kind: 'conflict';
      namespace: PreferenceNamespace;
      expectedRevision: number;
      latest: UserPreferenceDocument | null;
    };

export interface IUserPreferenceRepository {
  find(identityId: string, namespace: PreferenceNamespace): Promise<UserPreferenceDocument | null>;
  list(identityId: string): Promise<readonly UserPreferenceDocument[]>;
  create(document: UserPreferenceDocument): Promise<PreferenceCreateResult>;
  compareAndSwap(
    document: UserPreferenceDocument,
    expectedRevision: number,
  ): Promise<PreferenceCompareAndSwapResult>;
  /**
   * Applies every reset request in one transaction. A conflict on either
   * namespace rolls the whole batch back and reports the first conflicting
   * namespace, so callers never observe a half-reset profile.
   */
  resetMany(requests: readonly PreferenceResetRequest[]): Promise<PreferenceResetManyResult>;
}
