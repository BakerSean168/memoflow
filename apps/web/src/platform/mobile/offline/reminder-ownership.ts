/**
 * Device-local reminder ownership policy and composite allowance checks (#1689 F5-c).
 *
 * Ruling (2026-12-26): each device projects, consumes, and delivers local
 * reminders from its own offline state. There is no account-level synced
 * cutover, no cross-device election/coordination, and no new sync protocol.
 *
 * Scope rules:
 * - Enabled strictly inside one local `(profile, identityId)` scope.
 * - Switching accounts or closing ownership permanently stops admission for the
 *   old identity so it can never write into the new identity.
 * - Guest profiles stay strictly device-local under the existing
 *   `local-guest:` identity prefix rule.
 * - Ordinary non-reminder notifications are never blocked by reminder checks.
 */

import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { MobileReminderNotificationScope } from '@memoflow/notification/mobile';
import { parseIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import type { RoutineRuntimeContextStore } from '@memoflow/routine/mobile';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { GUEST_IDENTITY_PREFIX } from '../guest-profile';

export type MobileReminderKind = 'task' | 'goal' | 'routine';

export interface MobileReminderNotificationKeyInfo {
  readonly kind: MobileReminderKind;
  readonly identityId: string;
  readonly occurrenceKey: string;
}

export interface MobileReminderOwnershipPolicyOptions {
  readonly identityId: string;
  readonly profile?: string;
  readonly isGuest?: boolean;
  /** Optional host activity check (e.g. foreground state). */
  readonly isActive?: () => boolean;
  /** Optional live identity reader; a change permanently closes old ownership. */
  readonly getCurrentIdentityId?: () => string;
  /** Optional fixed local start boundary; defaults to `now()` captured once. */
  readonly initialCutoverAt?: number;
  readonly now?: () => number;
}

export interface MobileReminderOwnershipPolicy {
  readonly identityId: string;
  readonly profile: string;
  readonly isGuest: boolean;
  isActive(): boolean;
  isOwned(candidateIdentityId?: string): boolean;
  cutoverIdFor(kind: 'task' | 'goal'): string;
  readCutover(kind: 'task' | 'goal', tx: IElectronDatabaseTransaction): Promise<number | null>;
  close(): void;
}

export interface MobileLocalReminderConsumptionOptions<TIntent = unknown> {
  readonly ownershipPolicy: MobileReminderOwnershipPolicy;
  readonly scope?: MobileReminderNotificationScope;
  readonly notificationKey: (reminderKey: string) => string;
  /** Optional hook executed inside the caller's write transaction after enqueue. */
  readonly onConsume?: (tx: IElectronDatabaseTransaction, intent: TIntent) => Promise<void> | void;
}

export interface MobileLocalReminderConsumption<TIntent = unknown> {
  has(tx: IElectronDatabaseTransaction, reminderKey: string): Promise<boolean>;
  write(tx: IElectronDatabaseTransaction, intent: TIntent): Promise<void>;
}

export interface RoutineReminderValidityCheckerOptions {
  readonly db: IElectronDatabase;
  readonly ownershipPolicy: MobileReminderOwnershipPolicy;
  readonly runtimeContextStore?: RoutineRuntimeContextStore;
  readonly now?: () => number;
}

export interface ComposeMobileReminderAllowanceOptions {
  readonly ownershipPolicy: MobileReminderOwnershipPolicy;
  readonly taskAllowsNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  readonly goalAllowsNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
  readonly routineAllowsNotification?: (
    identityId: string,
    idempotencyKey: string,
  ) => Promise<boolean>;
}

interface ScopedTables {
  readonly requested: string;
  readonly facts: string;
}

function scopedTables(scope: MobileReminderNotificationScope): ScopedTables {
  return scope !== 'shared'
    ? {
        requested: 'routine_local_notification_requested_outbox',
        facts: 'routine_local_notifications',
      }
    : {
        requested: 'outbox_messages',
        facts: 'notifications',
      };
}

function cutoverTable(kind: 'task' | 'goal'): string {
  return kind === 'task' ? 'task_local_reminder_cutovers' : 'goal_local_reminder_cutovers';
}

async function hasRelation(
  client: Pick<IElectronDatabaseTransaction, 'getOptional'>,
  name: string,
): Promise<boolean> {
  const row = await client.getOptional<{ present: number }>(
    `SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'view') AND name = ? LIMIT 1`,
    [name],
  );
  return row !== null;
}

function normalizeProfile(profile?: string): string {
  const trimmed = (profile ?? 'default').trim();
  return trimmed || 'default';
}

function stripRoutineVariantSuffix(occurrenceKey: string): string {
  const snoozeIndex = occurrenceKey.indexOf(':snooze:');
  if (snoozeIndex > 0 && /^\d+$/.test(occurrenceKey.slice(snoozeIndex + ':snooze:'.length))) {
    return occurrenceKey.slice(0, snoozeIndex);
  }
  const retryIndex = occurrenceKey.indexOf(':retry:');
  if (retryIndex > 0 && /^\d+$/.test(occurrenceKey.slice(retryIndex + ':retry:'.length))) {
    return occurrenceKey.slice(0, retryIndex);
  }
  return occurrenceKey;
}

function isRoutineSuppressed(overrideJson: string, nowMs: number): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(overrideJson);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const record = parsed as { suppressUntil?: unknown; expiresAt?: unknown };
  if (typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt)) {
    if (nowMs >= record.expiresAt) return false;
  }
  return (
    typeof record.suppressUntil === 'number' &&
    Number.isFinite(record.suppressUntil) &&
    nowMs < record.suppressUntil
  );
}

/**
 * Classifies a canonical idempotency key as a Task, Goal, or Routine reminder.
 * Returns `null` for ordinary non-reminder notifications so they are never
 * intercepted by the reminder ownership gate.
 */
export function classifyMobileReminderNotificationKey(
  idempotencyKey: string,
): MobileReminderNotificationKeyInfo | null {
  const parsed = parseIdempotencyKeyString(idempotencyKey);
  if (!parsed) return null;
  if (parsed.source === 'task' && parsed.occurrenceKey.startsWith('TaskReminder_')) {
    return { kind: 'task', identityId: parsed.identityId, occurrenceKey: parsed.occurrenceKey };
  }
  if (parsed.source === 'goal-reminder' && parsed.occurrenceKey.startsWith('GoalReminder_')) {
    return { kind: 'goal', identityId: parsed.identityId, occurrenceKey: parsed.occurrenceKey };
  }
  if (parsed.source === 'routine') {
    return { kind: 'routine', identityId: parsed.identityId, occurrenceKey: parsed.occurrenceKey };
  }
  return null;
}

/**
 * Creates a device-local ownership policy pinned to one `(profile, identityId)`.
 * Never reads or writes synced account-level cutover tables.
 */
export function createMobileReminderOwnershipPolicy(
  options: MobileReminderOwnershipPolicyOptions,
): MobileReminderOwnershipPolicy {
  const identityId = options.identityId.trim();
  const profile = normalizeProfile(options.profile);
  const isGuest = options.isGuest ?? identityId.startsWith(GUEST_IDENTITY_PREFIX);
  const now = options.now ?? Date.now;
  const initialCutoverAt =
    options.initialCutoverAt !== undefined && Number.isSafeInteger(options.initialCutoverAt)
      ? options.initialCutoverAt
      : now();
  const hostIsActive = options.isActive ?? (() => true);
  let closed = !identityId;

  const checkLiveIdentity = (): boolean => {
    if (closed) return false;
    if (!options.getCurrentIdentityId) return true;
    const current = options.getCurrentIdentityId().trim();
    if (!current) return false;
    if (current !== identityId) {
      closed = true;
      return false;
    }
    return true;
  };

  const isActive = (): boolean => checkLiveIdentity() && hostIsActive();
  const isOwned = (candidateIdentityId?: string): boolean => {
    if (!isActive()) return false;
    if (candidateIdentityId === undefined) return true;
    return candidateIdentityId.trim() === identityId;
  };
  const cutoverIdFor = (kind: 'task' | 'goal'): string =>
    derivePrefixedId(
      kind === 'task' ? 'MobileTaskLocalReminderCutover' : 'MobileGoalLocalReminderCutover',
      [profile, identityId],
    );

  return {
    identityId,
    profile,
    isGuest,
    isActive,
    isOwned,
    cutoverIdFor,
    async readCutover(kind, tx) {
      if (!isActive()) return null;
      const existing = await tx.getOptional<{ cutover_at: number }>(
        `SELECT cutover_at FROM ${cutoverTable(kind)} WHERE id = ? AND identity_id = ? LIMIT 1`,
        [cutoverIdFor(kind), identityId],
      );
      if (existing && Number.isSafeInteger(existing.cutover_at)) {
        return existing.cutover_at;
      }
      return initialCutoverAt;
    },
    close() {
      closed = true;
    },
  };
}

/**
 * Device-local terminal consumption reader/writer for Task and Goal reminders.
 *
 * Uses only the active local notification scope (`notifications` /
 * `outbox_messages` or `routine_local_*`) and never writes synced
 * `task_reminder_consumptions` / `goal_reminder_consumptions` rows.
 */
export function createMobileLocalReminderConsumption<TIntent = unknown>(
  options: MobileLocalReminderConsumptionOptions<TIntent>,
): MobileLocalReminderConsumption<TIntent> {
  const scope = options.scope ?? 'shared';
  const tables = scopedTables(scope);
  const { ownershipPolicy, notificationKey } = options;

  return {
    async has(tx, reminderKey) {
      const idempotencyKey = notificationKey(reminderKey);
      if (scope !== 'shared' || (await hasRelation(tx, tables.facts))) {
        const fact = await tx.getOptional<{ id: string }>(
          `SELECT id FROM ${tables.facts} WHERE identity_id = ? AND idempotency_key = ? LIMIT 1`,
          [ownershipPolicy.identityId, idempotencyKey],
        );
        if (fact) return true;
      }
      if (scope !== 'shared' || (await hasRelation(tx, tables.requested))) {
        const req = await tx.getOptional<{ id: string }>(
          `SELECT id FROM ${tables.requested}
            WHERE identity_id = ?
              AND idempotency_key = ?
              AND status IN ('succeeded', 'skipped', 'cancelled', 'dead_letter')
            LIMIT 1`,
          [ownershipPolicy.identityId, idempotencyKey],
        );
        if (req) return true;
      }
      return false;
    },
    async write(tx, intent) {
      if (options.onConsume) {
        await options.onConsume(tx, intent);
      }
    },
  };
}

/**
 * Checks whether a Routine notification is still valid against local PowerSync
 * state: ownership active, identity matches, global preference enabled,
 * occurrence exists & is still `Open`, definition exists & is enabled,
 * profile/membership gate satisfied, and no active suppression override.
 */
export function createRoutineReminderValidityChecker(
  options: RoutineReminderValidityCheckerOptions,
): (identityId: string, idempotencyKey: string) => Promise<boolean> {
  const { db, ownershipPolicy, runtimeContextStore } = options;
  const now = options.now ?? Date.now;

  return async (identityId: string, idempotencyKey: string): Promise<boolean> => {
    const parsed = parseIdempotencyKeyString(idempotencyKey);
    if (!parsed || parsed.source !== 'routine') return true;
    if (!ownershipPolicy.isOwned(identityId) || parsed.identityId !== identityId) return false;

    const preference = await db.getOptional<{ global_enabled: number | null }>(
      `SELECT global_enabled FROM routine_preferences WHERE identity_id = ? LIMIT 1`,
      [identityId],
    );
    if (preference?.global_enabled === 0) return false;

    const baseOccurrenceKey = stripRoutineVariantSuffix(parsed.occurrenceKey);
    const occurrence = await db.getOptional<{
      routine_id: string;
      resolution_state: string;
    }>(
      `SELECT routine_id, resolution_state
         FROM routine_occurrences
        WHERE identity_id = ? AND occurrence_key = ?
        LIMIT 1`,
      [identityId, baseOccurrenceKey],
    );
    if (!occurrence || occurrence.resolution_state !== 'Open') return false;

    const definition = await db.getOptional<{ enabled: number | null }>(
      `SELECT enabled FROM routine_definitions WHERE identity_id = ? AND id = ? LIMIT 1`,
      [identityId, occurrence.routine_id],
    );
    if (!definition || definition.enabled !== 1) return false;

    const membershipPaths = await db.getAll<{
      profile_id: string;
      membership_enabled: number | null;
      profile_enabled: number | null;
    }>(
      `SELECT m.profile_id,
              m.enabled AS membership_enabled,
              p.enabled AS profile_enabled
         FROM routine_profile_memberships m
         JOIN routine_profiles p
           ON p.identity_id = m.identity_id
          AND p.id = m.profile_id
        WHERE m.identity_id = ? AND m.routine_id = ?`,
      [identityId, occurrence.routine_id],
    );
    if (membershipPaths.length > 0) {
      const activeProfileIds = runtimeContextStore?.get({ identityId }).activeProfileIds;
      const anyEnabled = membershipPaths.some(
        (path) =>
          path.membership_enabled === 1 &&
          path.profile_enabled === 1 &&
          (activeProfileIds ? activeProfileIds.includes(path.profile_id) : true),
      );
      if (!anyEnabled) return false;
    }

    const overrideRow = await db.getOptional<{ override_json: string | null }>(
      `SELECT override_json
         FROM routine_temporary_overrides
        WHERE identity_id = ? AND routine_id = ?
        LIMIT 1`,
      [identityId, occurrence.routine_id],
    );
    if (overrideRow?.override_json && isRoutineSuppressed(overrideRow.override_json, now())) {
      return false;
    }

    return true;
  };
}

/**
 * Composes Task, Goal, and Routine reminder allowance checks behind the single
 * device-local ownership policy. Ordinary non-reminder notifications always
 * return `true`.
 */
export function composeMobileReminderAllowance(
  options: ComposeMobileReminderAllowanceOptions,
): (identityId: string, idempotencyKey: string) => Promise<boolean> {
  const { ownershipPolicy } = options;

  return async (identityId: string, idempotencyKey: string): Promise<boolean> => {
    const classified = classifyMobileReminderNotificationKey(idempotencyKey);
    if (!classified) return true;
    if (!ownershipPolicy.isOwned(identityId) || classified.identityId !== identityId) {
      return false;
    }
    if (classified.kind === 'task') {
      return options.taskAllowsNotification
        ? options.taskAllowsNotification(identityId, idempotencyKey)
        : true;
    }
    if (classified.kind === 'goal') {
      return options.goalAllowsNotification
        ? options.goalAllowsNotification(identityId, idempotencyKey)
        : true;
    }
    return options.routineAllowsNotification
      ? options.routineAllowsNotification(identityId, idempotencyKey)
      : true;
  };
}
