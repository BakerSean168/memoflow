/**
 * Idempotent append-copy importer for mobile guest data (#1689 / #1690 E2-b).
 *
 * Guarantees:
 * - Source guest data is strictly read-only and never modified or deleted.
 * - No blind `UPDATE ... SET identity_id = ?` across tables.
 * - Target rows receive deterministic RFC 4122 v5-shaped UUIDs derived from
 *   `(sourceIdentityId, targetIdentityId, table, sourceId)`.
 * - Parent -> child foreign keys are remapped through `idMap`; rows with missing
 *   required parents are recorded in `pendingItems` instead of inserting dangling
 *   references.
 * - Already-mapped / already-existing deterministic rows are skipped (idempotent).
 * - Checks active target identity before every table transaction and stops
 *   immediately with `account_switched` if the signed-in account changed.
 * - Checkpoints journal state after every table so failures retain progress for
 *   safe retry/recovery.
 * - Distinguishes `waiting_sync` vs `synced` vs `partial` truthfully.
 */
import type {
  MobileGuestMergePendingItem,
  MobileGuestMergeProgress,
} from '@memoflow/app-vue/web-core';
import { GUEST_IDENTITY_PREFIX } from '../guest-profile';
import {
  deriveMergedIdempotencyKey,
  deriveMergedRowId,
  type GuestMergeJournalRecord,
} from '../guest-merge-journal';
import {
  GUEST_MERGE_COPY_TABLES,
  quoteSqlIdentifier,
  type GuestExportRow,
  type GuestExportSnapshot,
  type GuestMergeTableSpec,
} from './guest-export';

export interface GuestImportTransaction {
  execute(sql: string, parameters?: unknown[]): Promise<unknown>;
}

export interface GuestImportTargetDb {
  getOptional<T>(sql: string, parameters?: unknown[]): Promise<T | null | undefined>;
  writeTransaction<T>(callback: (tx: GuestImportTransaction) => Promise<T>): Promise<T>;
}

export interface GuestImportSyncState {
  readonly connected: boolean;
  readonly pendingUploadCount: number;
}

export interface GuestImportOptions {
  readonly exportSnapshot: GuestExportSnapshot;
  readonly targetDb: GuestImportTargetDb;
  readonly journal: GuestMergeJournalRecord;
  readonly getCurrentIdentityId: () => string;
  readonly getSyncState?: () => Promise<GuestImportSyncState>;
  readonly requestSync?: (reason: string) => void;
  readonly onProgress?: (progress: MobileGuestMergeProgress) => void;
  readonly onCheckpoint?: (journal: GuestMergeJournalRecord) => void | Promise<void>;
  readonly now?: () => Date;
}

export type GuestImportOutcomeStatus =
  | 'waiting_sync'
  | 'synced'
  | 'partial'
  | 'account_switched'
  | 'failed';

export interface GuestImportResult {
  readonly status: GuestImportOutcomeStatus;
  readonly journal: GuestMergeJournalRecord;
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly pendingItems: readonly MobileGuestMergePendingItem[];
  readonly pendingUploadCount: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

const RELATED_ENTITY_TABLE_MAP: Record<string, string> = {
  goal: 'goals',
  goals: 'goals',
  key_result: 'key_results',
  keyResult: 'key_results',
  key_results: 'key_results',
  task: 'task_plans',
  task_plan: 'task_plans',
  taskPlan: 'task_plans',
  task_plans: 'task_plans',
  task_occurrence: 'task_occurrences',
  taskOccurrence: 'task_occurrences',
  task_occurrences: 'task_occurrences',
  schedule: 'schedules',
  schedules: 'schedules',
  routine: 'routine_definitions',
  routine_definition: 'routine_definitions',
  routineDefinition: 'routine_definitions',
  routine_definitions: 'routine_definitions',
};

function cloneIdMap(
  source: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  const copy: Record<string, Record<string, string>> = {};
  for (const [table, mapping] of Object.entries(source)) {
    copy[table] = { ...mapping };
  }
  return copy;
}

function mergePendingItem(
  list: MobileGuestMergePendingItem[],
  item: MobileGuestMergePendingItem,
): void {
  const existingIndex = list.findIndex(
    (entry) => entry.table === item.table && entry.reason === item.reason,
  );
  if (existingIndex >= 0) {
    const existing = list[existingIndex]!;
    list[existingIndex] = { ...existing, count: existing.count + item.count };
    return;
  }
  list.push(item);
}

function lookupMappedId(
  idMap: Record<string, Record<string, string>>,
  table: string,
  sourceId: unknown,
): string | null {
  if (typeof sourceId !== 'string' || sourceId.length === 0) return null;
  return idMap[table]?.[sourceId] ?? null;
}

async function prepareRowValues(input: {
  readonly spec: GuestMergeTableSpec;
  readonly row: GuestExportRow;
  readonly sourceIdentityId: string;
  readonly targetIdentityId: string;
  readonly targetId: string;
  readonly idMap: Record<string, Record<string, string>>;
}): Promise<{ ok: true; values: unknown[] } | { ok: false; reason: 'missing_parent' }> {
  const { spec, row, sourceIdentityId, targetIdentityId, targetId, idMap } = input;
  const fkByColumn = new Map(spec.foreignKeys.map((fk) => [fk.column, fk]));
  const values: unknown[] = [targetId];

  for (const column of spec.columns) {
    if (column === 'identity_id') {
      values.push(targetIdentityId);
      continue;
    }
    if (column === 'version' && spec.versioned) {
      // Newly appended rows always start at version 1 so ADR-125 treats them as inserts.
      values.push(1);
      continue;
    }
    if (column === 'idempotency_key' && spec.remapIdempotencyKey) {
      const original = row[column];
      if (typeof original === 'string' && original.length > 0) {
        values.push(
          await deriveMergedIdempotencyKey({
            sourceIdentityId,
            targetIdentityId,
            table: spec.table,
            sourceId: row.id,
          }),
        );
      } else {
        values.push(original ?? null);
      }
      continue;
    }
    const fk = fkByColumn.get(column);
    if (fk) {
      const rawRef = row[column];
      if (rawRef === null || rawRef === undefined || rawRef === '') {
        if (fk.required) return { ok: false, reason: 'missing_parent' };
        values.push(null);
        continue;
      }
      const mapped = lookupMappedId(idMap, fk.targetTable, rawRef);
      if (!mapped) {
        if (fk.required) return { ok: false, reason: 'missing_parent' };
        values.push(null);
        continue;
      }
      values.push(mapped);
      continue;
    }
    if (spec.table === 'goal_records' && column === 'source_id') {
      const sourceType = typeof row.source_type === 'string' ? row.source_type : '';
      const rawSourceId = row.source_id;
      const mappedTable = RELATED_ENTITY_TABLE_MAP[sourceType];
      if (mappedTable && typeof rawSourceId === 'string' && rawSourceId.length > 0) {
        values.push(lookupMappedId(idMap, mappedTable, rawSourceId) ?? rawSourceId);
      } else {
        values.push(rawSourceId ?? null);
      }
      continue;
    }
    if (spec.table === 'notifications' && column === 'related_entity_id') {
      const entityType = typeof row.related_entity_type === 'string' ? row.related_entity_type : '';
      const rawEntityId = row.related_entity_id;
      const mappedTable = RELATED_ENTITY_TABLE_MAP[entityType];
      if (mappedTable && typeof rawEntityId === 'string' && rawEntityId.length > 0) {
        values.push(lookupMappedId(idMap, mappedTable, rawEntityId) ?? rawEntityId);
      } else {
        values.push(rawEntityId ?? null);
      }
      continue;
    }
    values.push(row[column] ?? null);
  }

  return { ok: true, values };
}

class GuestImportAccountSwitchedError extends Error {
  constructor() {
    super('ACCOUNT_SWITCHED');
    this.name = 'GuestImportAccountSwitchedError';
  }
}

export async function importGuestDataToTarget(
  options: GuestImportOptions,
): Promise<GuestImportResult> {
  const now = options.now ?? (() => new Date());
  const sourceIdentityId = options.exportSnapshot.sourceIdentityId;
  const targetIdentityId = options.journal.targetIdentityId;

  if (
    sourceIdentityId !== options.journal.sourceIdentityId ||
    !sourceIdentityId.startsWith(GUEST_IDENTITY_PREFIX)
  ) {
    const failedJournal: GuestMergeJournalRecord = {
      ...options.journal,
      phase: 'failed',
      errorCode: 'INVALID_SOURCE_IDENTITY',
      errorMessage: 'Source identity must be a local guest identity.',
      updatedAt: now().toISOString(),
    };
    await options.onCheckpoint?.(failedJournal);
    return {
      status: 'failed',
      journal: failedJournal,
      copiedCount: failedJournal.copiedCount,
      skippedCount: failedJournal.skippedCount,
      pendingItems: failedJournal.pendingItems,
      pendingUploadCount: null,
      errorCode: failedJournal.errorCode,
      errorMessage: failedJournal.errorMessage,
    };
  }

  if (!targetIdentityId || targetIdentityId.startsWith(GUEST_IDENTITY_PREFIX)) {
    const failedJournal: GuestMergeJournalRecord = {
      ...options.journal,
      phase: 'failed',
      errorCode: 'INVALID_TARGET_IDENTITY',
      errorMessage: 'Target identity must be an authenticated account identity.',
      updatedAt: now().toISOString(),
    };
    await options.onCheckpoint?.(failedJournal);
    return {
      status: 'failed',
      journal: failedJournal,
      copiedCount: failedJournal.copiedCount,
      skippedCount: failedJournal.skippedCount,
      pendingItems: failedJournal.pendingItems,
      pendingUploadCount: null,
      errorCode: failedJournal.errorCode,
      errorMessage: failedJournal.errorMessage,
    };
  }

  const idMap = cloneIdMap(options.journal.idMap);
  const completedTables = new Set(options.journal.completedTables);
  const pendingItems: MobileGuestMergePendingItem[] = [
    ...options.exportSnapshot.summary.pendingItems,
  ];
  let copiedCount = options.journal.copiedCount;
  // Skips describe this pass. Previously copied rows may need restoration after a rebuild.
  let skippedCount = 0;
  const verified: typeof idMap = {};

  const totalRows = Math.max(
    1,
    GUEST_MERGE_COPY_TABLES.reduce(
      (sum, spec) => sum + (options.exportSnapshot.tables[spec.table]?.length ?? 0),
      0,
    ),
  );
  let processedRows = 0;

  let currentJournal: GuestMergeJournalRecord = {
    ...options.journal,
    decision: 'accepted',
    phase: 'running',
    idMap,
    completedTables: [...completedTables],
    pendingItems,
    errorCode: null,
    errorMessage: null,
    startedAt: options.journal.startedAt ?? now().toISOString(),
    updatedAt: now().toISOString(),
  };
  await options.onCheckpoint?.(currentJournal);

  const stopAccountSwitched = async (): Promise<GuestImportResult> => {
    currentJournal = {
      ...currentJournal,
      phase: 'account_switched',
      completedTables: [...completedTables],
      idMap: cloneIdMap(idMap),
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      errorCode: 'ACCOUNT_SWITCHED',
      errorMessage: 'Active account changed during guest data merge.',
      updatedAt: now().toISOString(),
    };
    await options.onCheckpoint?.(currentJournal);
    return {
      status: 'account_switched',
      journal: currentJournal,
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      pendingUploadCount: null,
      errorCode: currentJournal.errorCode,
      errorMessage: currentJournal.errorMessage,
    };
  };

  try {
    for (const spec of GUEST_MERGE_COPY_TABLES) {
      if (options.getCurrentIdentityId() !== targetIdentityId) {
        return await stopAccountSwitched();
      }

      const rows = options.exportSnapshot.tables[spec.table] ?? [];
      if (rows.length === 0) {
        completedTables.add(spec.table);
        continue;
      }

      const tableMap = idMap[spec.table] ?? (idMap[spec.table] = {});
      const verifiedTable = (verified[spec.table] = {} as Record<string, string>);
      const stagedInserts: Array<{ sourceId: string; targetId: string; values: unknown[] }> = [];
      let tableSkipped = 0;
      let missingParents = 0;

      for (const row of rows) {
        if (options.getCurrentIdentityId() !== targetIdentityId) {
          return await stopAccountSwitched();
        }

        const existingMappedId = tableMap[row.id];
        const targetId =
          existingMappedId ??
          (await deriveMergedRowId({
            sourceIdentityId,
            targetIdentityId,
            table: spec.table,
            sourceId: row.id,
          }));

        // A checkpoint can outlive a rebuilt SQLite database. Verify the target row.
        const existingRow = await options.targetDb.getOptional<{ id: string; identity_id: string }>(
          `SELECT "id", "identity_id" FROM ${quoteSqlIdentifier(spec.table)} WHERE "id" = ?`,
          [targetId],
        );
        if (existingRow?.id) {
          if (existingRow.identity_id !== targetIdentityId)
            throw new GuestImportAccountSwitchedError();
          verifiedTable[row.id] = targetId;
          tableMap[row.id] = targetId;
          tableSkipped += 1;
          processedRows += 1;
          continue;
        }

        const prepared = await prepareRowValues({
          spec,
          row,
          sourceIdentityId,
          targetIdentityId,
          targetId,
          idMap: verified,
        });
        if (!prepared.ok) {
          missingParents += 1;
          processedRows += 1;
          continue;
        }
        stagedInserts.push({ sourceId: row.id, targetId, values: prepared.values });
        processedRows += 1;
      }

      if (missingParents > 0) {
        mergePendingItem(pendingItems, {
          table: spec.table,
          category: spec.category,
          count: missingParents,
          reason: 'missing_parent',
        });
      }

      if (stagedInserts.length > 0) {
        if (options.getCurrentIdentityId() !== targetIdentityId) {
          return await stopAccountSwitched();
        }
        const columnList = ['id', ...spec.columns].map(quoteSqlIdentifier).join(', ');
        const placeholders = ['id', ...spec.columns].map(() => '?').join(', ');
        const sql = `INSERT INTO ${quoteSqlIdentifier(spec.table)} (${columnList}) VALUES (${placeholders})`;

        await options.targetDb.writeTransaction(async (tx) => {
          for (const insert of stagedInserts) {
            if (options.getCurrentIdentityId() !== targetIdentityId) {
              throw new GuestImportAccountSwitchedError();
            }
            await tx.execute(sql, insert.values);
          }
          if (options.getCurrentIdentityId() !== targetIdentityId) {
            throw new GuestImportAccountSwitchedError();
          }
        });

        for (const insert of stagedInserts) {
          if (!tableMap[insert.sourceId]) copiedCount += 1;
          verifiedTable[insert.sourceId] = insert.targetId;
          tableMap[insert.sourceId] = insert.targetId;
        }
      }

      skippedCount += tableSkipped;
      completedTables.add(spec.table);
      options.onProgress?.({
        current: processedRows,
        total: totalRows,
        currentCategory: spec.category,
      });

      currentJournal = {
        ...currentJournal,
        completedTables: [...completedTables],
        idMap: cloneIdMap(idMap),
        copiedCount,
        skippedCount,
        pendingItems: [...pendingItems],
        updatedAt: now().toISOString(),
      };
      await options.onCheckpoint?.(currentJournal);
    }

    if (copiedCount > 0) {
      options.requestSync?.('guest-merge');
    }

    let pendingUploadCount: number | null = null;
    let connected = false;
    if (options.getSyncState) {
      try {
        const sync = await options.getSyncState();
        connected = sync.connected;
        pendingUploadCount = sync.pendingUploadCount;
      } catch {
        pendingUploadCount = null;
      }
    }

    if (options.getCurrentIdentityId() !== targetIdentityId) return await stopAccountSwitched();
    let status: GuestImportOutcomeStatus;
    if (pendingItems.length > 0) {
      status = 'partial';
    } else if (pendingUploadCount === 0 && connected) {
      status = 'synced';
    } else {
      status = 'waiting_sync';
    }

    currentJournal = {
      ...currentJournal,
      phase: status,
      completedTables: [...completedTables],
      idMap: cloneIdMap(idMap),
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      errorCode: null,
      errorMessage: null,
      finishedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    };
    await options.onCheckpoint?.(currentJournal);

    return {
      status,
      journal: currentJournal,
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      pendingUploadCount,
      errorCode: null,
      errorMessage: null,
    };
  } catch (cause) {
    if (cause instanceof GuestImportAccountSwitchedError) {
      return await stopAccountSwitched();
    }
    const message = cause instanceof Error ? cause.message : 'Guest data merge failed';
    currentJournal = {
      ...currentJournal,
      phase: 'failed',
      completedTables: [...completedTables],
      idMap: cloneIdMap(idMap),
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      errorCode: 'MERGE_FAILED',
      errorMessage: message,
      updatedAt: now().toISOString(),
    };
    await options.onCheckpoint?.(currentJournal);
    return {
      status: 'failed',
      journal: currentJournal,
      copiedCount,
      skippedCount,
      pendingItems: [...pendingItems],
      pendingUploadCount: null,
      errorCode: 'MERGE_FAILED',
      errorMessage: message,
    };
  }
}
