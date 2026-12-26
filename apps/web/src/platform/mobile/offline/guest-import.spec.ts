import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createInitialGuestMergeRecord } from '../guest-merge-journal';
import {
  GUEST_MERGE_COPY_TABLES,
  readGuestDatabaseExport,
  type ReadOnlySqlDatabase,
} from './guest-export';
import {
  importGuestDataToTarget,
  type GuestImportTargetDb,
  type GuestImportTransaction,
} from './guest-import';

const GUEST_ID = 'local-guest:device-1';
const TARGET_ID = 'cloud-user-1';

type TableRows = Record<string, Array<Record<string, unknown>>>;

function parseTableFromSelect(sql: string): string | null {
  const match = sql.match(/FROM\s+"([^"]+)"/i);
  return match?.[1] ?? null;
}

function parseInsert(sql: string): { table: string; columns: string[] } | null {
  const match = sql.match(/INSERT\s+INTO\s+"([^"]+)"\s*\(([^)]+)\)/i);
  if (!match) return null;
  const columns = match[2]!.split(',').map((col) => col.trim().replace(/^"|"$/g, ''));
  return { table: match[1]!, columns };
}

function createFakeReadOnlyDb(data: TableRows, existingTables?: string[]): ReadOnlySqlDatabase {
  const tableNames = existingTables ?? Object.keys(data);
  return {
    async getAll<T>(sql: string, parameters: unknown[] = []): Promise<T[]> {
      if (sql.includes('sqlite_master')) {
        return tableNames.map((name) => ({ name })) as T[];
      }
      const table = parseTableFromSelect(sql);
      if (!table) return [];
      const rows = (data[table] ?? []).filter((row) => row.identity_id === parameters[0]);
      if (sql.toUpperCase().includes('COUNT(*)')) {
        return [{ count: rows.length }] as T[];
      }
      return rows.map((row) => ({ ...row })) as T[];
    },
  };
}

function createFakeTargetDb(options?: {
  failOnTable?: string;
  onBeforeTransaction?: (table: string) => void;
}) {
  const store: TableRows = {};
  const failedOnce = new Set<string>();
  const targetDb: GuestImportTargetDb = {
    async getOptional<T>(sql: string, parameters: unknown[] = []): Promise<T | null> {
      const table = parseTableFromSelect(sql);
      if (!table) return null;
      const found = (store[table] ?? []).find((row) => row.id === parameters[0]);
      return (found as T | undefined) ?? null;
    },
    async writeTransaction<T>(callback: (tx: GuestImportTransaction) => Promise<T>): Promise<T> {
      const pendingWrites: Array<{ table: string; row: Record<string, unknown> }> = [];
      let txTable = '';
      const tx: GuestImportTransaction = {
        async execute(sql: string, parameters: unknown[] = []) {
          const parsed = parseInsert(sql);
          if (!parsed) throw new Error(`Unexpected SQL: ${sql}`);
          txTable = parsed.table;
          options?.onBeforeTransaction?.(parsed.table);
          if (options?.failOnTable === parsed.table && !failedOnce.has(parsed.table)) {
            failedOnce.add(parsed.table);
            throw new Error(`Simulated failure on ${parsed.table}`);
          }
          const row: Record<string, unknown> = {};
          parsed.columns.forEach((col, index) => {
            row[col] = parameters[index];
          });
          pendingWrites.push({ table: parsed.table, row });
        },
      };
      const result = await callback(tx);
      for (const write of pendingWrites) {
        (store[write.table] ??= []).push(write.row);
      }
      void txTable;
      return result;
    },
  };
  return { targetDb, store };
}

function sampleGuestData(): TableRows {
  return {
    ps_crud: [{ id: 'ps-1', identity_id: GUEST_ID, data: '{}' }],
    labels: [
      {
        id: 'lbl-1',
        identity_id: GUEST_ID,
        name: 'Focus',
        normalized_name: 'focus',
        color: '#ff0000',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    ],
    goals: [
      {
        id: 'goal-1',
        identity_id: GUEST_ID,
        name: 'Ship Mobile',
        summary: 'E2',
        description: null,
        status: 'ACTIVE',
        start_kind: 'DATE',
        start_date: '2026-12-01',
        target_kind: 'DATE',
        target_end_date: '2026-12-31',
        completed_at: null,
        archived_at: null,
        sort_order: 1,
        reminder_config: null,
        version: 4,
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
        deleted_at: null,
      },
      {
        id: 'goal-deleted',
        identity_id: GUEST_ID,
        name: 'Deleted Goal',
        version: 2,
        deleted_at: '2026-12-02T00:00:00Z',
      },
    ],
    key_results: [
      {
        id: 'kr-1',
        identity_id: GUEST_ID,
        goal_id: 'goal-1',
        title: 'Finish merge',
        order: 0,
        target_value: 100,
        current_value: 50,
      },
    ],
    goal_labels: [{ id: 'gl-1', identity_id: GUEST_ID, goal_id: 'goal-1', label_id: 'lbl-1' }],
    task_plans: [
      {
        id: 'tp-1',
        identity_id: GUEST_ID,
        name: 'Write tests',
        goal_id: 'goal-1',
        key_result_id: 'kr-1',
        version: 3,
        deleted_at: null,
      },
    ],
    task_occurrences: [
      {
        id: 'to-1',
        identity_id: GUEST_ID,
        plan_id: 'tp-1',
        occurrence_key: '2026-12-26',
        status: 'PENDING',
        version: 2,
        deleted_at: null,
      },
    ],
    goal_records: [
      {
        id: 'gr-1',
        identity_id: GUEST_ID,
        goal_id: 'goal-1',
        key_result_id: 'kr-1',
        source_type: 'task_occurrence',
        source_id: 'to-1',
        value: 10,
      },
    ],
    task_labels: [{ id: 'tl-1', identity_id: GUEST_ID, task_plan_id: 'tp-1', label_id: 'lbl-1' }],
    notifications: [
      {
        id: 'n-1',
        identity_id: GUEST_ID,
        idempotency_key: 'orig-idem-1',
        related_entity_type: 'task_plan',
        related_entity_id: 'tp-1',
        title: 'Reminder',
        version: 5,
        deleted_at: null,
      },
    ],
    notification_interactions: [
      {
        id: 'ni-1',
        identity_id: GUEST_ID,
        notification_id: 'n-1',
        idempotency_key: 'orig-ni-1',
        action_key: 'ack',
      },
    ],
  };
}

describe('guest export and import', () => {
  it('exports read-only, ignores ps_* and soft-deleted rows, and copies with remapped FKs', async () => {
    const guestData = sampleGuestData();
    const guestSnapshotBefore = structuredClone(guestData);
    const exportSnapshot = await readGuestDatabaseExport(createFakeReadOnlyDb(guestData), GUEST_ID);

    expect(exportSnapshot.summary.totalCount).toBe(10);
    expect(exportSnapshot.summary.categories).toEqual({
      labels: 1,
      goals: 1,
      keyResults: 1,
      goalRecords: 1,
      tasks: 1,
      taskOccurrences: 1,
      notifications: 1,
    });
    expect(exportSnapshot.tables.ps_crud).toBeUndefined();
    expect(exportSnapshot.tables.goals).toHaveLength(1);

    const { targetDb, store } = createFakeTargetDb();
    const journal = createInitialGuestMergeRecord({
      sourceIdentityId: GUEST_ID,
      sourceProfile: 'guest-device1',
      targetIdentityId: TARGET_ID,
      operationId: 'op-1',
    });

    const result = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal,
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: false, pendingUploadCount: 10 }),
      requestSync: vi.fn(),
    });

    expect(result.status).toBe('waiting_sync');
    expect(result.copiedCount).toBe(10);
    expect(result.skippedCount).toBe(0);
    expect(result.pendingUploadCount).toBe(10);

    // Guest source data stays completely untouched.
    expect(guestData).toEqual(guestSnapshotBefore);

    // Parent-child foreign keys and identity_id are cleanly remapped, version reset to 1.
    const copiedGoal = store.goals![0]!;
    const copiedLabel = store.labels![0]!;
    const copiedKr = store.key_results![0]!;
    const copiedTask = store.task_plans![0]!;
    const copiedOcc = store.task_occurrences![0]!;
    const copiedRecord = store.goal_records![0]!;
    const copiedNotif = store.notifications![0]!;
    const copiedInteraction = store.notification_interactions![0]!;

    expect(copiedGoal.identity_id).toBe(TARGET_ID);
    expect(copiedGoal.version).toBe(1);
    expect(copiedGoal.id).not.toBe('goal-1');
    expect(copiedKr.goal_id).toBe(copiedGoal.id);
    expect(store.goal_labels![0]!.goal_id).toBe(copiedGoal.id);
    expect(store.goal_labels![0]!.label_id).toBe(copiedLabel.id);
    expect(copiedTask.goal_id).toBe(copiedGoal.id);
    expect(copiedTask.key_result_id).toBe(copiedKr.id);
    expect(copiedTask.version).toBe(1);
    expect(copiedOcc.plan_id).toBe(copiedTask.id);
    expect(copiedRecord.source_id).toBe(copiedOcc.id);
    expect(store.task_labels![0]!.task_plan_id).toBe(copiedTask.id);
    expect(copiedNotif.related_entity_id).toBe(copiedTask.id);
    expect(copiedNotif.idempotency_key).not.toBe('orig-idem-1');
    expect(copiedInteraction.notification_id).toBe(copiedNotif.id);
    expect(copiedInteraction.idempotency_key).not.toBe('orig-ni-1');
  });

  it('skips already merged rows on repeat runs without duplicating data', async () => {
    const exportSnapshot = await readGuestDatabaseExport(
      createFakeReadOnlyDb(sampleGuestData()),
      GUEST_ID,
    );
    const { targetDb, store } = createFakeTargetDb();
    const journal = createInitialGuestMergeRecord({
      sourceIdentityId: GUEST_ID,
      sourceProfile: 'guest-device1',
      targetIdentityId: TARGET_ID,
    });

    const first = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal,
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: true, pendingUploadCount: 0 }),
    });
    expect(first.status).toBe('synced');
    expect(first.copiedCount).toBe(10);

    // Run a second time with the saved journal (and even once with a fresh journal).
    const second = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: first.journal,
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: true, pendingUploadCount: 0 }),
    });
    expect(second.skippedCount).toBe(10);
    expect(second.copiedCount).toBe(10);

    const rebuilt = createFakeTargetDb();
    const restored = await importGuestDataToTarget({
      exportSnapshot,
      targetDb: rebuilt.targetDb,
      journal: first.journal,
      getCurrentIdentityId: () => TARGET_ID,
    });
    expect(restored.status).not.toBe('failed');
    expect(rebuilt.store).toEqual(store);
    expect(restored.copiedCount).toBe(10);
    const third = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: second.journal,
      getCurrentIdentityId: () => TARGET_ID,
    });
    expect(third.skippedCount).toBe(10);
    const wrongGuest = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: { ...journal, sourceIdentityId: 'local-guest:other' },
      getCurrentIdentityId: () => TARGET_ID,
    });
    expect(wrongGuest.errorCode).toBe('INVALID_SOURCE_IDENTITY');

    const freshReplay = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: createInitialGuestMergeRecord({
        sourceIdentityId: GUEST_ID,
        sourceProfile: 'guest-device1',
        targetIdentityId: TARGET_ID,
      }),
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: true, pendingUploadCount: 0 }),
    });
    expect(freshReplay.copiedCount).toBe(0);
    expect(freshReplay.skippedCount).toBe(10);

    for (const spec of GUEST_MERGE_COPY_TABLES) {
      const expected = exportSnapshot.tables[spec.table]?.length ?? 0;
      expect((store[spec.table] ?? []).length).toBe(expected);
    }
  });

  it('reports unsupported tables and orphan rows as pending instead of claiming full success', async () => {
    const data: TableRows = {
      labels: [{ id: 'lbl-1', identity_id: GUEST_ID, name: 'Keep' }],
      key_results: [{ id: 'kr-orphan', identity_id: GUEST_ID, goal_id: 'missing-goal' }],
      user_preference_records: [{ id: 'pref-1', identity_id: GUEST_ID, namespace: 'ui' }],
      ai_local_conversations: [{ id: 'ai-1', identity_id: GUEST_ID }],
    };
    const exportSnapshot = await readGuestDatabaseExport(createFakeReadOnlyDb(data), GUEST_ID);
    const { targetDb, store } = createFakeTargetDb();
    const result = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: createInitialGuestMergeRecord({
        sourceIdentityId: GUEST_ID,
        sourceProfile: 'guest-device1',
        targetIdentityId: TARGET_ID,
      }),
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: true, pendingUploadCount: 0 }),
    });

    expect(result.status).toBe('partial');
    expect(result.copiedCount).toBe(1);
    expect(store.key_results ?? []).toHaveLength(0);
    expect(result.pendingItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'user_preference_records',
          reason: 'unsupported_safe_append',
          count: 1,
        }),
        expect.objectContaining({
          table: 'ai_local_conversations',
          reason: 'unsupported_safe_append',
          count: 1,
        }),
        expect.objectContaining({ table: 'key_results', reason: 'missing_parent', count: 1 }),
      ]),
    );
  });

  it('preserves checkpointed progress on failure and finishes cleanly on retry', async () => {
    const exportSnapshot = await readGuestDatabaseExport(
      createFakeReadOnlyDb(sampleGuestData()),
      GUEST_ID,
    );
    const { targetDb, store } = createFakeTargetDb({ failOnTable: 'task_plans' });
    const checkpoints: Array<{ phase: string; completedTables: readonly string[] }> = [];
    const journal = createInitialGuestMergeRecord({
      sourceIdentityId: GUEST_ID,
      sourceProfile: 'guest-device1',
      targetIdentityId: TARGET_ID,
    });

    const failed = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal,
      getCurrentIdentityId: () => TARGET_ID,
      onCheckpoint: (cp) => {
        checkpoints.push({ phase: cp.phase, completedTables: cp.completedTables });
      },
    });
    expect(failed.status).toBe('failed');
    expect(failed.journal.completedTables).toContain('goals');
    expect(failed.journal.completedTables).not.toContain('task_plans');
    expect(store.goals).toHaveLength(1);
    expect(store.task_plans ?? []).toHaveLength(0);

    const retried = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: failed.journal,
      getCurrentIdentityId: () => TARGET_ID,
      getSyncState: async () => ({ connected: false, pendingUploadCount: 3 }),
    });
    expect(retried.status).toBe('waiting_sync');
    expect(store.goals).toHaveLength(1);
    expect(store.task_plans).toHaveLength(1);
    expect(store.task_occurrences).toHaveLength(1);
    expect(retried.copiedCount).toBe(10);
  });

  it('stops immediately with account_switched when active identity changes mid-merge', async () => {
    const exportSnapshot = await readGuestDatabaseExport(
      createFakeReadOnlyDb(sampleGuestData()),
      GUEST_ID,
    );
    let currentIdentity = TARGET_ID;
    const { targetDb, store } = createFakeTargetDb({
      onBeforeTransaction: (table) => {
        if (table === 'task_plans') {
          currentIdentity = 'cloud-user-2';
        }
      },
    });

    const result = await importGuestDataToTarget({
      exportSnapshot,
      targetDb,
      journal: createInitialGuestMergeRecord({
        sourceIdentityId: GUEST_ID,
        sourceProfile: 'guest-device1',
        targetIdentityId: TARGET_ID,
      }),
      getCurrentIdentityId: () => currentIdentity,
    });

    expect(result.status).toBe('account_switched');
    expect(store.task_plans ?? []).toHaveLength(0);
    expect(store.task_occurrences ?? []).toHaveLength(0);
  });
});

it('exports PowerSync business views without reading internal tables or other owners', async () => {
  const fixture = createPowerSyncSqliteFixture();
  try {
    fixture.sql.exec(`
      ALTER TABLE task_plans RENAME TO ps_data__task_plans;
      CREATE VIEW task_plans AS SELECT * FROM ps_data__task_plans;
      INSERT INTO ps_data__task_plans (id, identity_id, name) VALUES
        ('guest-task', 'local-guest:device-1', 'offline'), ('foreign-task', 'other', 'private');
    `);
    const result = await readGuestDatabaseExport(fixture.db, GUEST_ID);
    expect(result.tables.task_plans).toEqual([
      expect.objectContaining({ id: 'guest-task', name: 'offline' }),
    ]);
  } finally {
    fixture.close();
  }
});
