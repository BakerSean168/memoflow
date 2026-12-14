import type { Account } from '../aggregates/account';

export interface IAccountRepository {
  save(account: Account, tx?: unknown): Promise<void>;
  /**
   * Targeted avatar-timestamp write (audit zone 7 finding 04): touches only
   * `avatarUpdatedAt`/`updatedAt`, never the whole row, so an avatar upload
   * cannot roll back a profile edit that landed after the account was read.
   */
  updateAvatarTimestamp(id: string, updatedAt: number, tx?: unknown): Promise<void>;
  findById(id: string, tx?: unknown): Promise<Account | null>;
  delete(id: string, tx?: unknown): Promise<void>;
  findAll(
    options?: {
      page?: number;
      pageSize?: number;
      status?: 'Active' | 'Closed';
    },
    tx?: unknown,
  ): Promise<{ accounts: Account[]; total: number }>;
}
