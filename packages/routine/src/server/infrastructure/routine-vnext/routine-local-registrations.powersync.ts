import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { ActiveUsageRoutineRegistration } from '../../runtime/active-usage';
import type { ElapsedRoutineRegistration } from '../../runtime/elapsed';
import type {
  DurableLocalOccurrenceSnapshot,
  DurableLocalRoutineRegistration,
} from '../../runtime/durable-local';
import { decodeIsoInstant, decodeNullableIsoInstant, sqliteIsoInstantMsExpr } from '@memoflow/time';
import type { RoutineRuntimeContext } from '../../domain/routine';
import { computeRoutineScheduleRevision } from '../../domain/routine/durable-elapsed';
import {
  requiresDurableScheduleProjection,
  type RoutineTrigger,
} from '../../domain/routine/trigger';
import type { AmbientBreakCreditRegistration } from '../../runtime/protocol-break-credit';
import {
  deserializeRoutineTemporaryOverride,
  deserializeRoutineTrigger,
} from './trigger-persistence-parity';

interface RoutineDefinitionRow {
  id: string;
  identity_id: string;
  enabled: 0 | 1;
  trigger_json: string | null;
  version: number;
  updated_at: string;
}

interface DurableRoutineDefinitionRow extends RoutineDefinitionRow {
  name: string;
  description: string | null;
  activated_at: string | null;
  created_at?: string | null;
}

interface DurableRoutineOccurrenceRow {
  routine_id: string;
  occurrence_key: string;
  trigger_kind: 'WallClock' | 'Elapsed';
  source_revision: string | null;
  resolution_state: 'Open' | 'Satisfied' | 'Skipped' | 'Expired';
  resolved_at: string | null;
  became_due_at: string;
}

interface RoutineTemporaryOverrideRow {
  routine_id: string;
  override_json: string;
}

interface RoutineLocalOccurrenceRow {
  routine_id: string;
  occurrence_key: string;
  trigger_kind: 'Elapsed' | 'ActiveUsage';
  source_revision: string | null;
  resolution_state: 'Open' | 'Satisfied' | 'Skipped' | 'Expired';
  resolved_at: string | null;
  became_due_at: string;
}

interface RoutineMembershipPathRow {
  routine_id: string;
  membership_enabled: 0 | 1;
  profile_id: string;
  profile_enabled: 0 | 1;
}

interface RoutinePreferenceRow {
  global_enabled: 0 | 1;
}

export interface RoutineDefinitionLoadFailure {
  readonly identityId: string;
  readonly routineId: string;
  readonly error: unknown;
}

export interface RoutineRegistrationLoadOptions {
  /**
   * One unreadable persisted definition must never abort the whole snapshot.
   * The host observes the failure and the remaining definitions still load.
   */
  readonly onDefinitionFailure?: (failure: RoutineDefinitionLoadFailure) => void;
}

function reportDefinitionFailure(
  options: RoutineRegistrationLoadOptions,
  row: RoutineDefinitionRow,
  error: unknown,
): void {
  if (options.onDefinitionFailure) {
    options.onDefinitionFailure({ identityId: row.identity_id, routineId: row.id, error });
    return;
  }
  console.error(`[Routine] skipped definition '${row.id}' with an unreadable trigger`, error);
}

function readPersistedTrigger(
  options: RoutineRegistrationLoadOptions,
  row: RoutineDefinitionRow,
): RoutineTrigger | null {
  try {
    return deserializeRoutineTrigger(row.trigger_json);
  } catch (error) {
    reportDefinitionFailure(options, row, error);
    return null;
  }
}

function activeUsageGeneration(row: RoutineLocalOccurrenceRow): number | null {
  const suffix = row.occurrence_key.slice(row.occurrence_key.lastIndexOf(':') + 1);
  const generation = Number(suffix);
  return Number.isInteger(generation) && generation > 0 ? generation : null;
}

function activeUsageRestoredSnapshot(
  rows: readonly RoutineLocalOccurrenceRow[],
  trigger: ActiveUsageRoutineRegistration['trigger'],
): ActiveUsageRoutineRegistration['restoredSnapshot'] {
  const sequenced = rows
    .map((row) => ({ row, generation: activeUsageGeneration(row) }))
    .filter(
      (entry): entry is { row: RoutineLocalOccurrenceRow; generation: number } =>
        entry.generation != null,
    )
    .sort((a, b) => b.generation - a.generation);
  const latest = sequenced[0];
  if (!latest) return null;

  const latestSatisfied = [...sequenced]
    .filter((entry) => entry.row.resolution_state === 'Satisfied' && entry.row.resolved_at != null)
    .sort((a, b) => decodeIsoInstant(b.row.resolved_at!) - decodeIsoInstant(a.row.resolved_at!))[0];
  const lastSatisfiedAt = latestSatisfied?.row.resolved_at
    ? decodeIsoInstant(latestSatisfied.row.resolved_at)
    : null;

  if (latest.row.resolution_state === 'Open') {
    return {
      identityId: '',
      routineId: '',
      accumulatedActiveMs: trigger.requiredActiveMs,
      generation: latest.generation,
      thresholdSignaled: false,
      lastSatisfiedAt,
    };
  }
  return {
    identityId: '',
    routineId: '',
    accumulatedActiveMs: 0,
    generation: latest.generation + 1,
    thresholdSignaled: false,
    lastSatisfiedAt,
  };
}

export interface RoutineLocalRegistrationsSnapshot {
  readonly elapsed: readonly ElapsedRoutineRegistration[];
  readonly activeUsage: readonly ActiveUsageRoutineRegistration[];
  readonly protocolBreakCredits: readonly AmbientBreakCreditRegistration[];
}

/** Projects durable Routine state into the local ActiveUsage runtime. */
export async function loadPowerSyncRoutineLocalRegistrations(
  db: IElectronDatabase,
  identityId: string,
  runtimeContext: RoutineRuntimeContext,
  options: RoutineRegistrationLoadOptions = {},
): Promise<RoutineLocalRegistrationsSnapshot> {
  const owner = identityId.trim();
  if (!owner) throw new TypeError('Routine local registration identityId must not be empty');

  const [definitions, membershipPaths, preferenceRows, overrideRows, localOccurrenceRows] =
    await Promise.all([
      db.getAll<RoutineDefinitionRow>(
        `SELECT id, identity_id, enabled, trigger_json, version, updated_at
         FROM routine_definitions
        WHERE identity_id = ?
        ORDER BY id`,
        [owner],
      ),
      db.getAll<RoutineMembershipPathRow>(
        `SELECT m.routine_id,
              m.profile_id,
              m.enabled AS membership_enabled,
              p.enabled AS profile_enabled
         FROM routine_profile_memberships m
         JOIN routine_profiles p
           ON p.identity_id = m.identity_id
          AND p.id = m.profile_id
        WHERE m.identity_id = ?
        ORDER BY m.routine_id, m.profile_id`,
        [owner],
      ),
      db.getAll<RoutinePreferenceRow>(
        `SELECT global_enabled
         FROM routine_preferences
        WHERE identity_id = ?
        LIMIT 1`,
        [owner],
      ),
      db.getAll<RoutineTemporaryOverrideRow>(
        `SELECT routine_id, override_json
         FROM routine_temporary_overrides
        WHERE identity_id = ?
        ORDER BY routine_id`,
        [owner],
      ),
      db.getAll<RoutineLocalOccurrenceRow>(
        `SELECT routine_id, occurrence_key, trigger_kind, source_revision,
              resolution_state, resolved_at, became_due_at
         FROM routine_occurrences
        WHERE identity_id = ?
          AND trigger_kind = 'ActiveUsage'
        ORDER BY routine_id, ${sqliteIsoInstantMsExpr('became_due_at')} DESC, ${sqliteIsoInstantMsExpr('created_at')} DESC`,
        [owner],
      ),
    ]);

  const globalEnabled = preferenceRows[0]?.global_enabled !== 0;
  const pathsByRoutine = new Map<string, RoutineMembershipPathRow[]>();
  for (const row of membershipPaths) {
    const paths = pathsByRoutine.get(row.routine_id) ?? [];
    paths.push(row);
    pathsByRoutine.set(row.routine_id, paths);
  }

  const overridesByRoutine = new Map(
    overrideRows.map(
      (row) => [row.routine_id, deserializeRoutineTemporaryOverride(row.override_json)] as const,
    ),
  );
  const activeUsageOccurrencesByRoutine = new Map<string, RoutineLocalOccurrenceRow[]>();
  for (const row of localOccurrenceRows) {
    const rows = activeUsageOccurrencesByRoutine.get(row.routine_id) ?? [];
    rows.push(row);
    activeUsageOccurrencesByRoutine.set(row.routine_id, rows);
  }

  const elapsed: ElapsedRoutineRegistration[] = [];
  const activeUsage: ActiveUsageRoutineRegistration[] = [];
  const protocolBreakCredits: AmbientBreakCreditRegistration[] = [];

  for (const row of definitions) {
    if (row.identity_id !== owner) {
      throw new TypeError(`Routine local registration ownership mismatch for '${row.id}'`);
    }
    const trigger = readPersistedTrigger(options, row);
    if (trigger?.type !== 'ActiveUsage' && trigger?.type !== 'Elapsed') continue;

    const paths = pathsByRoutine.get(row.id) ?? [];
    const membershipPathEnabled =
      paths.length === 0
        ? null
        : paths.some(
            (path) =>
              path.membership_enabled === 1 &&
              path.profile_enabled === 1 &&
              runtimeContext.activeProfileIds.includes(path.profile_id),
          );

    const gates = {
      ...(globalEnabled ? {} : { globalEnabled: false }),
      routineEnabled: row.enabled === 1,
      ...(overridesByRoutine.has(row.id)
        ? { temporaryOverride: overridesByRoutine.get(row.id)! }
        : {}),
      ...(membershipPathEnabled == null
        ? {}
        : {
            profileEnabled: membershipPathEnabled,
            membershipEnabled: membershipPathEnabled,
          }),
    };

    if (trigger.type === 'Elapsed') {
      // Durable Elapsed anchors are Scheduler-owned. Only profile activation is
      // device-contextual and may be armed by the local runtime.
      if (trigger.anchor === 'profile-activation') {
        elapsed.push({
          identityId: owner,
          routineId: row.id,
          trigger,
          gates,
        });
      }
      continue;
    }

    const durableActiveUsageSnapshot = activeUsageRestoredSnapshot(
      activeUsageOccurrencesByRoutine.get(row.id) ?? [],
      trigger,
    );
    activeUsage.push({
      identityId: owner,
      routineId: row.id,
      trigger,
      gates,
      ...(durableActiveUsageSnapshot
        ? {
            restoredSnapshot: {
              ...durableActiveUsageSnapshot,
              identityId: owner,
              routineId: row.id,
            },
          }
        : {}),
    });
    if (trigger.protocolBreakCredit) {
      protocolBreakCredits.push({
        identityId: owner,
        routineId: row.id,
        kind: trigger.protocolBreakCredit.kind,
        minimumBreakMs: trigger.protocolBreakCredit.minimumBreakMs,
      });
    }
  }

  return { elapsed, activeUsage, protocolBreakCredits };
}

/**
 * Projects Scheduler-owned (durable) definitions into the desktop local
 * coordinator. Kept separate from the ActiveUsage/profile-activation snapshot
 * because durable anchors and device activity have different timing owners.
 */
export async function loadPowerSyncDurableLocalRoutineRegistrations(
  db: IElectronDatabase,
  identityId: string,
  runtimeContext: RoutineRuntimeContext,
  options: RoutineRegistrationLoadOptions = {},
): Promise<DurableLocalRoutineRegistration[]> {
  const owner = identityId.trim();
  if (!owner) throw new TypeError('Routine local registration identityId must not be empty');

  const [definitions, membershipPaths, preferenceRows, overrideRows, occurrenceRows] =
    await Promise.all([
      db.getAll<DurableRoutineDefinitionRow>(
        `SELECT id, identity_id, name, description, enabled, trigger_json, activated_at, created_at, version, updated_at
           FROM routine_definitions
          WHERE identity_id = ?
          ORDER BY id`,
        [owner],
      ),
      db.getAll<RoutineMembershipPathRow>(
        `SELECT m.routine_id,
                m.profile_id,
                m.enabled AS membership_enabled,
                p.enabled AS profile_enabled
           FROM routine_profile_memberships m
           JOIN routine_profiles p
             ON p.identity_id = m.identity_id
            AND p.id = m.profile_id
          WHERE m.identity_id = ?
          ORDER BY m.routine_id, m.profile_id`,
        [owner],
      ),
      db.getAll<RoutinePreferenceRow>(
        `SELECT global_enabled
           FROM routine_preferences
          WHERE identity_id = ?
          LIMIT 1`,
        [owner],
      ),
      db.getAll<RoutineTemporaryOverrideRow>(
        `SELECT routine_id, override_json
           FROM routine_temporary_overrides
          WHERE identity_id = ?
          ORDER BY routine_id`,
        [owner],
      ),
      db.getAll<DurableRoutineOccurrenceRow>(
        `SELECT routine_id, occurrence_key, trigger_kind, source_revision,
                resolution_state, resolved_at, became_due_at
           FROM routine_occurrences
          WHERE identity_id = ?
            AND trigger_kind IN ('WallClock', 'Elapsed')
          ORDER BY routine_id, ${sqliteIsoInstantMsExpr('became_due_at')} DESC, ${sqliteIsoInstantMsExpr('created_at')} DESC`,
        [owner],
      ),
    ]);

  const globalEnabled = preferenceRows[0]?.global_enabled !== 0;
  const pathsByRoutine = new Map<string, RoutineMembershipPathRow[]>();
  for (const row of membershipPaths) {
    const paths = pathsByRoutine.get(row.routine_id) ?? [];
    paths.push(row);
    pathsByRoutine.set(row.routine_id, paths);
  }
  const overridesByRoutine = new Map(
    overrideRows.map(
      (row) => [row.routine_id, deserializeRoutineTemporaryOverride(row.override_json)] as const,
    ),
  );
  const occurrencesByRoutine = new Map<string, DurableLocalOccurrenceSnapshot[]>();
  for (const row of occurrenceRows) {
    const resolvedAt = decodeNullableIsoInstant(row.resolved_at);
    const becameDueAt = decodeIsoInstant(row.became_due_at);
    const occurrences = occurrencesByRoutine.get(row.routine_id) ?? [];
    occurrences.push({
      occurrenceKey: row.occurrence_key,
      triggerKind: row.trigger_kind,
      sourceRevision: row.source_revision,
      resolutionState: row.resolution_state,
      resolvedAt,
      becameDueAt,
    });
    occurrencesByRoutine.set(row.routine_id, occurrences);
  }

  const registrations: DurableLocalRoutineRegistration[] = [];
  for (const row of definitions) {
    if (row.identity_id !== owner) {
      throw new TypeError(`Routine local registration ownership mismatch for '${row.id}'`);
    }
    const trigger = readPersistedTrigger(options, row);
    if (!trigger || !requiresDurableScheduleProjection(trigger)) continue;

    const activatedAt =
      decodeNullableIsoInstant(row.activated_at) ??
      (row.enabled === 1 && row.created_at != null ? decodeIsoInstant(row.created_at) : null);

    const paths = pathsByRoutine.get(row.id) ?? [];
    const membershipPathEnabled =
      paths.length === 0
        ? null
        : paths.some(
            (path) =>
              path.membership_enabled === 1 &&
              path.profile_enabled === 1 &&
              runtimeContext.activeProfileIds.includes(path.profile_id),
          );

    const gates = {
      ...(globalEnabled ? {} : { globalEnabled: false }),
      routineEnabled: row.enabled === 1,
      ...(overridesByRoutine.has(row.id)
        ? { temporaryOverride: overridesByRoutine.get(row.id)! }
        : {}),
      ...(membershipPathEnabled == null
        ? {}
        : {
            profileEnabled: membershipPathEnabled,
            membershipEnabled: membershipPathEnabled,
          }),
    };

    registrations.push({
      identityId: owner,
      routineId: row.id,
      routineName: row.name,
      routineDescription: row.description,
      trigger,
      scheduleRevision: computeRoutineScheduleRevision({ trigger, activatedAt }),
      sourceRevision: String(row.version),
      activatedAt,
      occurrences: occurrencesByRoutine.get(row.id) ?? [],
      gates,
    });
  }
  return registrations;
}
