import { randomUUID } from 'node:crypto';
import type {
  GetAccountRes,
  UpdateAccountReq,
  UpdateAccountRes,
} from '@memoflow/account-contracts';
import { UpdateAccountSchema } from '@memoflow/account-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { fail } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { createLogger } from '@memoflow/utils/logger';
import { formatZodErrors } from '@memoflow/utils/result';
import type { UpdateAccountProfileUseCase } from '../server/application';
import type { IAccountRepository } from '../server/domain';
import type { Transactional } from '../server/infrastructure';

const logger = createLogger('DesktopAccountProfileSync');

interface PendingProfileSyncRow {
  owner_id: string;
  revision: number;
}

interface ProfileSyncSnapshotRow {
  owner_id: string;
  nickname: string | null;
  bio: string | null;
  avatar_url: string | null;
  synced_at: number | null;
}

/** The subset of a database transaction the single-row sync state needs. */
interface ProfileSyncWriter {
  execute(sql: string, parameters?: unknown[]): Promise<unknown>;
  getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null>;
}

export type ProfileSyncFailureCategory =
  | 'authorization'
  | 'validation'
  | 'server'
  | 'network'
  | 'unknown';

export interface PendingProfileSyncField {
  readonly field: 'nickname' | 'bio';
  readonly value: string;
}

/** Renderer-safe projection of the profile delivery intent. */
export interface PendingProfileSyncState {
  readonly pending: boolean;
  readonly revision: number | null;
  readonly lastSyncedAt: number | null;
  readonly fields: readonly PendingProfileSyncField[];
  readonly failureCategory: ProfileSyncFailureCategory | null;
}

export interface DesktopAccountProfileSyncOptions {
  getCloudAccountId(): string | null;
  getCloudAccessToken(): Promise<string | null>;
  pullCloudProfile(token: string): Promise<GetAccountRes>;
  pushCloudProfile(token: string, request: UpdateAccountReq): Promise<void>;
  updateLocalProfileMetadata?(request: UpdateAccountReq): Promise<void>;
  closeCloudAccount?(
    token: string,
    request: { reason: string },
  ): Promise<import('@memoflow/account-contracts').AccountClosureReceiptDTO>;
  /** Set the local closure-requested marker BEFORE the cloud close call (required, fail-closed). */
  markAccountClosing(): Promise<void>;
  /** Clear the marker when the cloud close FAILS (restore local access; no permanent lock). */
  clearAccountClosingMarker(identityId: string): Promise<void>;
  /** Called after the cloud close succeeds; must NOT reopen local new-work before profile teardown. */
  afterCloudAccountClosed(): Promise<void>;
}

export class DesktopAccountProfileSync {
  private readonly stateListeners = new Set<() => void>();
  private lastFailureCategory: ProfileSyncFailureCategory | null = null;
  private flushChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Transactional,
    private readonly repository: IAccountRepository,
    private readonly updateProfileUseCase: UpdateAccountProfileUseCase,
    private readonly options: DesktopAccountProfileSyncOptions,
  ) {}

  /** Notify the shell when the delivery intent or failure category changes. */
  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private notifyStateChanged(): void {
    for (const listener of this.stateListeners) {
      try {
        listener();
      } catch (error: unknown) {
        logger.warn('Account profile sync state listener failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async update(input: unknown, cx: ExecutionContext): Promise<Result<UpdateAccountRes>> {
    const parsed = UpdateAccountSchema.safeParse(input);
    if (!parsed.success) {
      return fail({
        code: 'VALIDATION_ERROR',
        message: '参数验证失败',
        details: formatZodErrors(parsed.error.issues),
      });
    }

    const result = await this.commitLocalUpdate(parsed.data, cx);

    if (result.ok) {
      this.notifyStateChanged();
      // The local transaction is the save. Everything after it (local display
      // metadata, cloud delivery) is best effort: a failure is logged and only
      // affects the sync state, never the returned Result or the committed row.
      await this.runAfterCommit('metadata update', () =>
        this.options.updateLocalProfileMetadata?.(parsed.data),
      );
      void this.flush().catch((error: unknown) => {
        logger.warn('Account profile flush after save failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    return result;
  }

  /**
   * Runs the local save and its sync intent in one transaction.
   *
   * A local write failure is a real save failure, but it must stay
   * diagnosable: log a sanitized reason before rethrowing so the IPC boundary
   * cannot reduce it to a generic error without any trace.
   */
  private async commitLocalUpdate(
    request: UpdateAccountReq,
    cx: ExecutionContext,
  ): Promise<Result<UpdateAccountRes>> {
    try {
      return await this.db.writeTransaction(async (tx) => {
        // Capture the first baseline under the same lock as the edit. A
        // concurrent cloud read cannot slip between this read and the save.
        const priorAccount =
          this.options.getCloudAccountId() === cx.identityId
            ? await this.repository.findById(cx.identityId, tx)
            : null;
        const updated = await this.updateProfileUseCase.execute(request, cx, tx);
        if (!updated.ok || this.options.getCloudAccountId() !== cx.identityId) {
          return updated;
        }

        await this.writePendingOutboxRow(tx, cx.identityId);
        if (priorAccount) {
          // The baseline only exists until the first successful delivery; a
          // later save must never move it forward.
          await tx.execute(
            `INSERT OR IGNORE INTO account_profile_sync_snapshot
               (id, owner_id, nickname, bio, avatar_url, synced_at)
             VALUES ('current', ?, ?, ?, ?, NULL)`,
            [
              cx.identityId,
              priorAccount.profile.nickname,
              priorAccount.profile.bio || null,
              priorAccount.profile.avatarUrl || null,
            ],
          );
        }
        return updated;
      });
    } catch (error: unknown) {
      logger.error('Account profile local commit failed', {
        phase: 'local_commit',
        errorType: profileWriteErrorType(error),
        reason: sanitizeProfileWriteReason(error),
      });
      throw error;
    }
  }

  /**
   * Coalesced single-row sync intent.
   *
   * PowerSync publishes local-only tables as writable views backed by
   * `ps_data_local__*` storage, and SQLite rejects UPSERT against a view
   * ("cannot UPSERT a view"). The row is therefore read and then updated or
   * inserted explicitly inside the caller's transaction.
   */
  private async writePendingOutboxRow(writer: ProfileSyncWriter, ownerId: string): Promise<void> {
    const requestedAt = Date.now();
    const current = await writer.getOptional<{ revision: number }>(
      `SELECT revision FROM account_profile_sync_outbox WHERE id = 'current' LIMIT 1`,
    );
    if (!current) {
      await writer.execute(
        `INSERT INTO account_profile_sync_outbox (id, owner_id, revision, requested_at)
         VALUES ('current', ?, 1, ?)`,
        [ownerId, requestedAt],
      );
      return;
    }

    const revision = Number(current.revision);
    await writer.execute(
      `UPDATE account_profile_sync_outbox
       SET owner_id = ?, revision = ?, requested_at = ?
       WHERE id = 'current'`,
      [ownerId, (Number.isFinite(revision) ? revision : 0) + 1, requestedAt],
    );
  }

  /** Same single-row write, for the last delivered profile snapshot. */
  private async writeSnapshotRow(
    writer: ProfileSyncWriter,
    row: {
      ownerId: string;
      nickname: string | null;
      bio: string | null;
      avatarUrl: string | null;
      syncedAt: number | null;
    },
  ): Promise<void> {
    const values = [row.ownerId, row.nickname, row.bio, row.avatarUrl, row.syncedAt];
    const current = await writer.getOptional<{ id: string }>(
      `SELECT id FROM account_profile_sync_snapshot WHERE id = 'current' LIMIT 1`,
    );
    if (current) {
      await writer.execute(
        `UPDATE account_profile_sync_snapshot
         SET owner_id = ?, nickname = ?, bio = ?, avatar_url = ?, synced_at = ?
         WHERE id = 'current'`,
        values,
      );
      return;
    }
    await writer.execute(
      `INSERT INTO account_profile_sync_snapshot
         (id, owner_id, nickname, bio, avatar_url, synced_at)
       VALUES ('current', ?, ?, ?, ?, ?)`,
      values,
    );
  }

  /** Run a post-commit step, swallowing and logging its failure. */
  private async runAfterCommit(
    label: string,
    step: () => Promise<void> | undefined,
  ): Promise<void> {
    try {
      await step();
    } catch (error: unknown) {
      logger.warn(`Account profile ${label} failed after commit`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Serialized delivery: concurrent flushes queue behind the in-flight one
   * and each run loops until the newest revision is delivered, so an older
   * request can never land after (and overwrite) a newer save.
   */
  flush({ pull = false } = {}): Promise<boolean> {
    const run = this.flushChain.then(async () => {
      const changed = pull && (await this.pullProfile());
      return (await this.flushPending()) || changed;
    });
    this.flushChain = run.catch(() => undefined);
    return run;
  }

  /** Network outside the local transaction; re-read the outbox and profile
   * inside it so edits made while the GET was in flight are protected too. */
  private async pullProfile(): Promise<boolean> {
    const ownerId = this.options.getCloudAccountId();
    if (!ownerId) return false;
    const token = await this.options.getCloudAccessToken();
    if (!token || this.options.getCloudAccountId() !== ownerId) return false;
    const requestId = randomUUID();
    const cx: ExecutionContext = {
      requestId,
      traceId: requestId,
      startedAt: Date.now(),
      source: 'system',
      identityId: ownerId,
    };
    let remote: GetAccountRes;
    try {
      remote = await this.options.pullCloudProfile(token);
    } catch (error) {
      // A failed GET must not starve an existing local delivery intent.
      if (this.options.getCloudAccountId() === ownerId) {
        this.lastFailureCategory = classifyProfileSyncFailure(error);
        this.notifyStateChanged();
      }
      return false;
    }
    if (this.options.getCloudAccountId() !== ownerId) return false;
    if (remote.id !== ownerId) throw new Error('Cloud profile identity mismatch');
    const { nickname, bio, avatarUrl } = remote.profile;
    const applied = await this.db.writeTransaction(async (tx) => {
      if (this.options.getCloudAccountId() !== ownerId) return null;
      const pending = await tx.getOptional<PendingProfileSyncRow>(
        "SELECT owner_id, revision FROM account_profile_sync_outbox WHERE id = 'current' LIMIT 1",
      );
      const baseline = await tx.getOptional<ProfileSyncSnapshotRow>(
        "SELECT owner_id, nickname, bio, avatar_url, synced_at FROM account_profile_sync_snapshot WHERE id = 'current' LIMIT 1",
      );
      if ((pending && pending.owner_id !== ownerId) || (baseline && baseline.owner_id !== ownerId))
        throw new Error('Profile sync owner mismatch');
      if (pending && !baseline) return null;
      const local = await this.repository.findById(ownerId, tx);
      if (!local || this.options.getCloudAccountId() !== ownerId) return null;
      const current = local.profile;
      const patch: UpdateAccountReq = {};
      if ((!pending || current.nickname === baseline?.nickname) && current.nickname !== nickname)
        patch.nickname = nickname;
      if (
        (!pending || (current.bio || null) === baseline?.bio) &&
        (current.bio || null) !== (bio || null)
      )
        patch.bio = bio || null;
      if (
        (!pending || (current.avatarUrl || null) === baseline?.avatar_url) &&
        (current.avatarUrl || null) !== (avatarUrl || null)
      )
        patch.avatar = avatarUrl || null;
      if (Object.keys(patch).length) {
        // Reuse the owner mutation but do not register another outbound edit.
        const result = await this.updateProfileUseCase.execute(
          UpdateAccountSchema.parse(patch),
          cx,
          tx,
        );
        if (!result.ok) throw new Error('Failed to apply cloud profile');
      } else if (
        baseline?.synced_at != null &&
        baseline.nickname === nickname &&
        baseline.bio === (bio || null) &&
        baseline.avatar_url === (avatarUrl || null)
      ) {
        return null;
      }
      await this.writeSnapshotRow(tx, {
        ownerId,
        nickname,
        bio: bio || null,
        avatarUrl: avatarUrl || null,
        syncedAt: Date.now(),
      });
      return patch;
    });
    if (this.options.getCloudAccountId() !== ownerId) return false;
    if (applied || this.lastFailureCategory) {
      this.lastFailureCategory = null;
      this.notifyStateChanged();
    }
    if (applied?.nickname !== undefined)
      await this.runAfterCommit('metadata update', () =>
        this.options.updateLocalProfileMetadata?.(applied),
      );
    return applied !== null;
  }

  private async flushPending(): Promise<boolean> {
    let delivered = false;
    for (;;) {
      const pending = await this.db.getOptional<PendingProfileSyncRow>(
        `SELECT owner_id, revision
         FROM account_profile_sync_outbox
         WHERE id = 'current'
         LIMIT 1`,
      );
      if (!pending || this.options.getCloudAccountId() !== pending.owner_id) return delivered;

      const token = await this.options.getCloudAccessToken();
      if (!token || this.options.getCloudAccountId() !== pending.owner_id) return delivered;

      const account = await this.repository.findById(pending.owner_id);
      if (!account) return delivered;
      const snapshot = await this.db.getOptional<ProfileSyncSnapshotRow>(
        `SELECT owner_id, nickname, bio, avatar_url, synced_at
         FROM account_profile_sync_snapshot
         WHERE id = 'current'
         LIMIT 1`,
      );
      // Only fields changed against the last delivered baseline go up. The
      // local account row is local-only, so a full projection would clear
      // bio/avatar set on another device. Without a baseline only the
      // nickname (always present locally) is safe to send.
      const request: UpdateAccountReq = {};
      if (!snapshot || snapshot.nickname !== account.profile.nickname) {
        request.nickname = account.profile.nickname;
      }
      if (snapshot && (snapshot.bio ?? null) !== (account.profile.bio || null)) {
        request.bio = account.profile.bio || null;
      }
      if (snapshot && (snapshot.avatar_url ?? null) !== (account.profile.avatarUrl || null)) {
        request.avatar = account.profile.avatarUrl || null;
      }
      try {
        if (this.options.getCloudAccountId() !== pending.owner_id) return delivered;
        if (Object.keys(request).length) await this.options.pushCloudProfile(token, request);
      } catch (error: unknown) {
        this.lastFailureCategory = classifyProfileSyncFailure(error);
        this.notifyStateChanged();
        throw error;
      }
      await this.writeSnapshotRow(this.db, {
        ownerId: pending.owner_id,
        nickname: request.nickname ?? snapshot?.nickname ?? null,
        bio: 'bio' in request ? (request.bio ?? null) : (snapshot?.bio ?? null),
        avatarUrl: 'avatar' in request ? (request.avatar ?? null) : (snapshot?.avatar_url ?? null),
        syncedAt: Date.now(),
      });
      await this.db.execute(
        `DELETE FROM account_profile_sync_outbox
         WHERE id = 'current' AND revision = ?`,
        [pending.revision],
      );
      this.lastFailureCategory = null;
      this.notifyStateChanged();
      delivered = true;
      // A save that landed during delivery bumped the revision and survived
      // the delete above; loop to deliver it before reporting completion.
      const next = await this.db.getOptional<PendingProfileSyncRow>(
        `SELECT owner_id, revision FROM account_profile_sync_outbox WHERE id = 'current' LIMIT 1`,
      );
      if (!next || next.revision === pending.revision) return delivered;
    }
  }

  /**
   * Field-level pending projection for the sync indicator.
   *
   * Avatar delivery is not diffed here: Issue #859 tracks the local avatar file
   * and cloud meta timestamps in the renderer. `avatar_url` is stored in the
   * snapshot for completeness only.
   */
  async getState(): Promise<PendingProfileSyncState> {
    const [pending, snapshot] = await Promise.all([
      this.db.getOptional<PendingProfileSyncRow>(
        `SELECT owner_id, revision
         FROM account_profile_sync_outbox
         WHERE id = 'current'
         LIMIT 1`,
      ),
      this.db.getOptional<ProfileSyncSnapshotRow>(
        `SELECT owner_id, nickname, bio, avatar_url, synced_at
         FROM account_profile_sync_snapshot
         WHERE id = 'current'
         LIMIT 1`,
      ),
    ]);

    const lastSyncedAt =
      typeof snapshot?.synced_at === 'number' && Number.isFinite(snapshot.synced_at)
        ? snapshot.synced_at
        : null;
    if (!pending || this.options.getCloudAccountId() !== pending.owner_id) {
      return {
        pending: false,
        revision: null,
        lastSyncedAt,
        fields: [],
        failureCategory: this.lastFailureCategory,
      };
    }

    const account = await this.repository.findById(pending.owner_id);
    const fields: PendingProfileSyncField[] = [];
    if (account) {
      if (snapshot?.nickname !== account.profile.nickname) {
        fields.push({ field: 'nickname', value: account.profile.nickname });
      }
      if ((snapshot?.bio ?? null) !== (account.profile.bio || null)) {
        fields.push({ field: 'bio', value: account.profile.bio || '' });
      }
    }

    return {
      pending: true,
      revision: pending.revision,
      lastSyncedAt,
      fields,
      failureCategory: this.lastFailureCategory,
    };
  }
}

function classifyProfileSyncFailure(error: unknown): ProfileSyncFailureCategory {
  if (!error || typeof error !== 'object') return 'unknown';
  const candidate = error as {
    statusCode?: unknown;
    code?: unknown;
    name?: unknown;
  };
  if (typeof candidate.statusCode === 'number' && Number.isInteger(candidate.statusCode)) {
    if (candidate.statusCode === 401 || candidate.statusCode === 403) return 'authorization';
    if (
      candidate.statusCode === 400 ||
      candidate.statusCode === 409 ||
      candidate.statusCode === 422
    )
      return 'validation';
    if (candidate.statusCode >= 500 && candidate.statusCode <= 599) return 'server';
  }
  if (typeof candidate.code === 'string') {
    if (/REAUTH|UNAUTHOR|FORBIDDEN|AUTH/i.test(candidate.code)) return 'authorization';
    if (/VALIDATION/i.test(candidate.code)) return 'validation';
  }
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (/Network|Fetch|Abort|Timeout|TypeError/i.test(name)) return 'network';
  return 'unknown';
}

const PROFILE_WRITE_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SqliteError',
  'AbortError',
  'TimeoutError',
]);

/** Categorical error name only; never carries a message or stack. */
function profileWriteErrorType(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UnknownError';
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' && PROFILE_WRITE_ERROR_TYPES.has(name) ? name : 'UnknownError';
}

/**
 * A bounded, credential-free description of a failed local write.
 *
 * SQLite messages are safe by themselves (table/column names only), but the
 * reason passes through the same generic log sink, so URLs, bearer values and
 * JWT-looking strings are stripped before they can reach it.
 */
function sanitizeProfileWriteReason(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const sanitized = error.message
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,2}\b/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  return sanitized ? sanitized.slice(0, 200) : null;
}
