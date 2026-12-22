import { toResultErrorException } from '@memoflow/transport-contracts/result';
import { decodeIsoInstant, decodeNullableIsoInstant } from '@memoflow/time';
import { withRoutineWriteTransaction } from './powersync-write-transaction';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { RoutineProfileStore } from '../../domain/ports';
import { ProfileMembership, RoutineDefinition, RoutineProfile } from '../../domain/routine';
import {
  profileMembershipToPowerSync,
  routineDefinitionToPowerSync,
  routineProfileToPowerSync,
  type ProfileMembershipPowerSyncRecord,
  type RoutineDefinitionPowerSyncRecord,
  type RoutineProfilePowerSyncRecord,
} from './profile-persistence-parity';
import { deserializeRoutineTrigger } from './trigger-persistence-parity';

export class PowerSyncRoutineProfileStore implements RoutineProfileStore {
  constructor(private readonly db: IElectronDatabaseTransaction) {}

  async upsertDefinition(definition: RoutineDefinition): Promise<void> {
    const row = routineDefinitionToPowerSync(definition.snapshot());
    await withRoutineWriteTransaction(this.db, (tx) => upsertDefinition(tx, row));
  }

  async createDefinitionWithMemberships(input: {
    readonly definition: RoutineDefinition;
    readonly memberships: readonly ProfileMembership[];
  }): Promise<void> {
    assertDefinitionCreation(input);
    const definitionRow = routineDefinitionToPowerSync(input.definition.snapshot());
    const membershipRows = input.memberships.map((membership) =>
      profileMembershipToPowerSync(membership.snapshot()),
    );
    await withRoutineWriteTransaction(this.db, async (tx) => {
      const existingDefinition = await tx.getOptional<{
        id: string;
        identity_id: string;
      }>('SELECT id, identity_id FROM routine_definitions WHERE id = ? LIMIT 1', [
        definitionRow.id,
      ]);
      if (existingDefinition) {
        throw new TypeError(
          existingDefinition.identity_id === definitionRow.identity_id
            ? `Routine '${definitionRow.id}' already exists`
            : `Routine '${definitionRow.id}' belongs to another identity`,
        );
      }
      if (membershipRows.length > 0) {
        const placeholders = membershipRows.map(() => '?').join(', ');
        const profiles = await tx.getAll<{ id: string; identity_id: string }>(
          `SELECT id, identity_id FROM routine_profiles WHERE id IN (${placeholders})`,
          membershipRows.map((membership) => membership.profile_id),
        );
        const profilesById = new Map(profiles.map((profile) => [profile.id, profile.identity_id]));
        for (const membership of membershipRows) {
          const profileIdentity = profilesById.get(membership.profile_id);
          if (!profileIdentity) {
            throw new TypeError(`Routine profile '${membership.profile_id}' was not found`);
          }
          if (profileIdentity !== definitionRow.identity_id) {
            throw new TypeError('Routine creation profile ownership mismatch');
          }
        }
      }
      await insertDefinition(tx, definitionRow);
      for (const membership of membershipRows) {
        await insertMembership(tx, membership);
      }
    });
  }

  async findDefinition(input: {
    readonly identityId: string;
    readonly routineId: string;
  }): Promise<RoutineDefinition | null> {
    const row = await this.db.getOptional<RoutineDefinitionPowerSyncRecord>(
      `SELECT id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at
       FROM routine_definitions WHERE id = ? AND identity_id = ? LIMIT 1`,
      [input.routineId, input.identityId],
    );
    return row ? mapDefinition(row) : null;
  }

  async listDefinitions(input: { readonly identityId: string }): Promise<RoutineDefinition[]> {
    const rows = await this.db.getAll<RoutineDefinitionPowerSyncRecord>(
      `SELECT id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at
       FROM routine_definitions WHERE identity_id = ? ORDER BY created_at ASC, id ASC`,
      [input.identityId],
    );
    return rows.map(mapDefinition);
  }

  async updateDefinition(input: {
    readonly definition: RoutineDefinition;
    readonly expectedVersion: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const row = routineDefinitionToPowerSync(input.definition.snapshot());
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_definitions WHERE id = ? AND identity_id = ? AND version = ?`,
        [row.id, row.identity_id, input.expectedVersion],
      );
      if (count !== 1)
        throw toResultErrorException(
          { code: 'CONFLICT', message: `Routine '${row.id}' version conflict` },
          409,
        );
      await tx.execute(
        `UPDATE routine_definitions
       SET name = ?, description = ?, enabled = ?, trigger_json = ?, activated_at = ?, version = ?, updated_at = ?
       WHERE id = ? AND identity_id = ? AND version = ?`,
        [
          row.name,
          row.description,
          row.enabled,
          row.trigger_json,
          row.activated_at,
          row.version,
          row.updated_at,
          row.id,
          row.identity_id,
          input.expectedVersion,
        ],
      );
    });
  }

  async deleteDefinition(input: {
    readonly identityId: string;
    readonly routineId: string;
    readonly expectedVersion?: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_definitions WHERE id = ? AND identity_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.routineId, input.identityId]
          : [input.routineId, input.identityId, input.expectedVersion],
      );
      if (input.expectedVersion !== undefined && count !== 1) {
        throw toResultErrorException(
          { code: 'CONFLICT', message: `Routine '${input.routineId}' version conflict` },
          409,
        );
      }
      await tx.execute(
        `DELETE FROM routine_definitions WHERE id = ? AND identity_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.routineId, input.identityId]
          : [input.routineId, input.identityId, input.expectedVersion],
      );
    });
  }

  async upsertProfile(profile: RoutineProfile): Promise<void> {
    const row = routineProfileToPowerSync(profile.snapshot());
    await withRoutineWriteTransaction(this.db, (tx) => upsertProfile(tx, row));
  }

  async findProfile(input: {
    readonly identityId: string;
    readonly profileId: string;
  }): Promise<RoutineProfile | null> {
    const row = await this.db.getOptional<RoutineProfilePowerSyncRecord>(
      `SELECT id, identity_id, name, description, enabled, version, created_at, updated_at
       FROM routine_profiles WHERE id = ? AND identity_id = ? LIMIT 1`,
      [input.profileId, input.identityId],
    );
    return row ? mapProfile(row) : null;
  }

  async listProfiles(input: { readonly identityId: string }): Promise<RoutineProfile[]> {
    const rows = await this.db.getAll<RoutineProfilePowerSyncRecord>(
      `SELECT id, identity_id, name, description, enabled, version, created_at, updated_at
       FROM routine_profiles WHERE identity_id = ? ORDER BY created_at ASC, id ASC`,
      [input.identityId],
    );
    return rows.map(mapProfile);
  }

  async findProfilesByIds(input: {
    readonly identityId: string;
    readonly profileIds: readonly string[];
  }): Promise<RoutineProfile[]> {
    if (input.profileIds.length === 0) return [];
    const placeholders = input.profileIds.map(() => '?').join(', ');
    const rows = await this.db.getAll<RoutineProfilePowerSyncRecord>(
      `SELECT id, identity_id, name, description, enabled, version, created_at, updated_at
       FROM routine_profiles
       WHERE identity_id = ? AND id IN (${placeholders})
       ORDER BY id ASC`,
      [input.identityId, ...input.profileIds],
    );
    return rows.map(mapProfile);
  }

  async updateProfile(input: {
    readonly profile: RoutineProfile;
    readonly expectedVersion: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const row = routineProfileToPowerSync(input.profile.snapshot());
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_profiles WHERE id = ? AND identity_id = ? AND version = ?`,
        [row.id, row.identity_id, input.expectedVersion],
      );
      if (count !== 1)
        throw toResultErrorException(
          { code: 'CONFLICT', message: `Profile '${row.id}' version conflict` },
          409,
        );
      await tx.execute(
        `UPDATE routine_profiles
       SET name = ?, description = ?, enabled = ?, version = ?, updated_at = ?
       WHERE id = ? AND identity_id = ? AND version = ?`,
        [
          row.name,
          row.description,
          row.enabled,
          row.version,
          row.updated_at,
          row.id,
          row.identity_id,
          input.expectedVersion,
        ],
      );
    });
  }

  async deleteProfile(input: {
    readonly identityId: string;
    readonly profileId: string;
    readonly expectedVersion?: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_profiles WHERE id = ? AND identity_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.profileId, input.identityId]
          : [input.profileId, input.identityId, input.expectedVersion],
      );
      if (input.expectedVersion !== undefined && count !== 1) {
        throw toResultErrorException(
          { code: 'CONFLICT', message: `Profile '${input.profileId}' version conflict` },
          409,
        );
      }
      await tx.execute(
        `DELETE FROM routine_profiles WHERE id = ? AND identity_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.profileId, input.identityId]
          : [input.profileId, input.identityId, input.expectedVersion],
      );
    });
  }

  async upsertMembership(membership: ProfileMembership, expectedVersion?: number): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const row = profileMembershipToPowerSync(membership.snapshot());
      if (expectedVersion !== undefined) {
        const { count } = await tx.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM routine_profile_memberships WHERE identity_id = ? AND profile_id = ? AND routine_id = ? AND version = ?`,
          [row.identity_id, row.profile_id, row.routine_id, expectedVersion],
        );
        if (count !== 1)
          throw toResultErrorException(
            { code: 'CONFLICT', message: 'Routine membership version conflict' },
            409,
          );
        await tx.execute(
          `UPDATE routine_profile_memberships
         SET enabled = ?, version = ?, updated_at = ?
         WHERE identity_id = ? AND profile_id = ? AND routine_id = ? AND version = ?`,
          [
            row.enabled,
            row.version,
            row.updated_at,
            row.identity_id,
            row.profile_id,
            row.routine_id,
            expectedVersion,
          ],
        );
        return;
      }
      await upsertMembership(tx, row);
    });
  }

  async listMembershipsForRoutine(input: {
    readonly identityId: string;
    readonly routineId: string;
  }): Promise<ProfileMembership[]> {
    const rows = await this.db.getAll<ProfileMembershipPowerSyncRecord>(
      `SELECT identity_id, profile_id, routine_id, enabled, version, created_at, updated_at
       FROM routine_profile_memberships
       WHERE identity_id = ? AND routine_id = ?
       ORDER BY profile_id ASC`,
      [input.identityId, input.routineId],
    );
    return rows.map(mapMembership);
  }

  async listMembershipsForRoutines(input: {
    readonly identityId: string;
    readonly routineIds: readonly string[];
  }): Promise<ProfileMembership[]> {
    if (input.routineIds.length === 0) return [];
    const placeholders = input.routineIds.map(() => '?').join(', ');
    const rows = await this.db.getAll<ProfileMembershipPowerSyncRecord>(
      `SELECT identity_id, profile_id, routine_id, enabled, version, created_at, updated_at
       FROM routine_profile_memberships
       WHERE identity_id = ? AND routine_id IN (${placeholders})
       ORDER BY routine_id ASC, profile_id ASC`,
      [input.identityId, ...input.routineIds],
    );
    return rows.map(mapMembership);
  }

  async listMembershipsForProfile(input: {
    readonly identityId: string;
    readonly profileId: string;
  }): Promise<ProfileMembership[]> {
    const rows = await this.db.getAll<ProfileMembershipPowerSyncRecord>(
      `SELECT identity_id, profile_id, routine_id, enabled, version, created_at, updated_at
       FROM routine_profile_memberships
       WHERE identity_id = ? AND profile_id = ?
       ORDER BY routine_id ASC`,
      [input.identityId, input.profileId],
    );
    return rows.map(mapMembership);
  }

  async deleteMembership(input: {
    readonly identityId: string;
    readonly profileId: string;
    readonly routineId: string;
    readonly expectedVersion?: number;
  }): Promise<void> {
    return withRoutineWriteTransaction(this.db, async (tx) => {
      const { count } = await tx.get<{ count: number }>(
        `SELECT COUNT(*) AS count FROM routine_profile_memberships WHERE identity_id = ? AND profile_id = ? AND routine_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.identityId, input.profileId, input.routineId]
          : [input.identityId, input.profileId, input.routineId, input.expectedVersion],
      );
      if (input.expectedVersion !== undefined && count !== 1) {
        throw toResultErrorException(
          { code: 'CONFLICT', message: 'Routine membership version conflict' },
          409,
        );
      }
      await tx.execute(
        `DELETE FROM routine_profile_memberships
       WHERE identity_id = ? AND profile_id = ? AND routine_id = ?${input.expectedVersion === undefined ? '' : ' AND version = ?'}`,
        input.expectedVersion === undefined
          ? [input.identityId, input.profileId, input.routineId]
          : [input.identityId, input.profileId, input.routineId, input.expectedVersion],
      );
    });
  }

  async replaceRoutineMemberships(input: {
    readonly identityId: string;
    readonly routineId: string;
    readonly memberships: readonly ProfileMembership[];
    readonly expectedVersion?: number;
  }): Promise<void> {
    assertMembershipSet(input);
    await withRoutineWriteTransaction(this.db, async (tx) => {
      if (input.expectedVersion !== undefined) {
        const { count } = await tx.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM routine_definitions WHERE id = ? AND identity_id = ? AND version = ?`,
          [input.routineId, input.identityId, input.expectedVersion],
        );
        if (count !== 1)
          throw toResultErrorException(
            { code: 'CONFLICT', message: `Routine '${input.routineId}' version conflict` },
            409,
          );
        await tx.execute(
          `UPDATE routine_definitions
           SET version = version + 1
           WHERE id = ? AND identity_id = ? AND version = ?`,
          [input.routineId, input.identityId, input.expectedVersion],
        );
      }
      await tx.execute(
        'DELETE FROM routine_profile_memberships WHERE identity_id = ? AND routine_id = ?',
        [input.identityId, input.routineId],
      );
      for (const membership of input.memberships) {
        await insertMembership(tx, profileMembershipToPowerSync(membership.snapshot()));
      }
    });
  }
}

async function insertDefinition(
  tx: IElectronDatabaseTransaction,
  row: RoutineDefinitionPowerSyncRecord,
): Promise<void> {
  await tx.execute(
    `INSERT INTO routine_definitions
      (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.identity_id,
      row.name,
      row.description,
      row.enabled,
      row.trigger_json,
      row.activated_at,
      row.version,
      row.created_at,
      row.updated_at,
    ],
  );
}

async function upsertDefinition(
  tx: IElectronDatabaseTransaction,
  row: RoutineDefinitionPowerSyncRecord,
): Promise<void> {
  const existing = await tx.getOptional<{ id: string }>(
    'SELECT id FROM routine_definitions WHERE id = ? AND identity_id = ? LIMIT 1',
    [row.id, row.identity_id],
  );
  if (existing) {
    await tx.execute(
      `UPDATE routine_definitions
       SET name = ?, description = ?, enabled = ?, trigger_json = ?, activated_at = ?, version = ?, updated_at = ?
       WHERE id = ? AND identity_id = ?`,
      [
        row.name,
        row.description,
        row.enabled,
        row.trigger_json,
        row.activated_at,
        row.version,
        row.updated_at,
        row.id,
        row.identity_id,
      ],
    );
    return;
  }
  await tx.execute(
    `INSERT INTO routine_definitions
      (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.identity_id,
      row.name,
      row.description,
      row.enabled,
      row.trigger_json,
      row.activated_at,
      row.version,
      row.created_at,
      row.updated_at,
    ],
  );
}

async function upsertProfile(
  tx: IElectronDatabaseTransaction,
  row: RoutineProfilePowerSyncRecord,
): Promise<void> {
  const existing = await tx.getOptional<{ id: string }>(
    'SELECT id FROM routine_profiles WHERE id = ? AND identity_id = ? LIMIT 1',
    [row.id, row.identity_id],
  );
  if (existing) {
    await tx.execute(
      `UPDATE routine_profiles
       SET name = ?, description = ?, enabled = ?, version = ?, updated_at = ?
       WHERE id = ? AND identity_id = ?`,
      [
        row.name,
        row.description,
        row.enabled,
        row.version,
        row.updated_at,
        row.id,
        row.identity_id,
      ],
    );
    return;
  }
  await tx.execute(
    `INSERT INTO routine_profiles
      (id, identity_id, name, description, enabled, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.identity_id,
      row.name,
      row.description,
      row.enabled,
      row.version,
      row.created_at,
      row.updated_at,
    ],
  );
}

async function upsertMembership(
  tx: IElectronDatabaseTransaction,
  row: ProfileMembershipPowerSyncRecord,
): Promise<void> {
  const existing = await tx.getOptional<{ routine_id: string }>(
    `SELECT routine_id FROM routine_profile_memberships
     WHERE identity_id = ? AND profile_id = ? AND routine_id = ? LIMIT 1`,
    [row.identity_id, row.profile_id, row.routine_id],
  );
  if (existing) {
    await tx.execute(
      `UPDATE routine_profile_memberships
       SET enabled = ?, version = ?, updated_at = ?
       WHERE identity_id = ? AND profile_id = ? AND routine_id = ?`,
      [row.enabled, row.version, row.updated_at, row.identity_id, row.profile_id, row.routine_id],
    );
    return;
  }
  await insertMembership(tx, row);
}

async function insertMembership(
  tx: IElectronDatabaseTransaction,
  row: ProfileMembershipPowerSyncRecord,
): Promise<void> {
  await tx.execute(
    `INSERT INTO routine_profile_memberships
      (identity_id, profile_id, routine_id, enabled, version, created_at, updated_at, id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.identity_id,
      row.profile_id,
      row.routine_id,
      row.enabled,
      row.version,
      row.created_at,
      row.updated_at,
      `${row.identity_id}:${row.profile_id}:${row.routine_id}`,
    ],
  );
}

function mapDefinition(row: RoutineDefinitionPowerSyncRecord): RoutineDefinition {
  const activatedAt = decodeNullableIsoInstant(row.activated_at);
  return RoutineDefinition.load({
    id: row.id,
    identityId: row.identity_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    trigger: deserializeRoutineTrigger(row.trigger_json),
    activatedAt: activatedAt == null ? null : new Date(activatedAt),
    version: Number(row.version),
    createdAt: new Date(decodeIsoInstant(row.created_at)),
    updatedAt: new Date(decodeIsoInstant(row.updated_at)),
  });
}

function mapProfile(row: RoutineProfilePowerSyncRecord): RoutineProfile {
  return RoutineProfile.load({
    id: row.id,
    identityId: row.identity_id,
    name: row.name,
    description: row.description,
    enabled: row.enabled === 1,
    version: Number(row.version),
    createdAt: new Date(decodeIsoInstant(row.created_at)),
    updatedAt: new Date(decodeIsoInstant(row.updated_at)),
  });
}

function mapMembership(row: ProfileMembershipPowerSyncRecord): ProfileMembership {
  return ProfileMembership.load({
    identityId: row.identity_id,
    profileId: row.profile_id,
    routineId: row.routine_id,
    enabled: row.enabled === 1,
    version: Number(row.version),
    createdAt: new Date(decodeIsoInstant(row.created_at)),
    updatedAt: new Date(decodeIsoInstant(row.updated_at)),
  });
}

function assertDefinitionCreation(input: {
  readonly definition: RoutineDefinition;
  readonly memberships: readonly ProfileMembership[];
}): void {
  const definition = input.definition;
  if (!definition.identityId.trim() || !definition.id.trim()) {
    throw new TypeError('Routine definition ownership is invalid');
  }
  assertMembershipSet({
    identityId: definition.identityId,
    routineId: definition.id,
    memberships: input.memberships,
  });
}

function assertMembershipSet(input: {
  readonly identityId: string;
  readonly routineId: string;
  readonly memberships: readonly ProfileMembership[];
}): void {
  const seen = new Set<string>();
  for (const membership of input.memberships) {
    if (membership.identityId !== input.identityId || membership.routineId !== input.routineId) {
      throw new TypeError('Routine membership replacement ownership mismatch');
    }
    if (seen.has(membership.profileId)) {
      throw new TypeError(`Duplicate Routine profile membership '${membership.profileId}'`);
    }
    seen.add(membership.profileId);
  }
}
