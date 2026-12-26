/**
 * Persistent journal for mobile guest-to-account data merge (#1689 / #1690 E2-b).
 *
 * Stores ONLY non-secret metadata scoped per target database and `(sourceIdentityId, targetIdentityId)`:
 * decision, operation ID, phase, completed tables, deterministic source→target
 * ID map (for idempotent skip & FK preservation), counts, pending items and last
 * failure metadata. Never stores tokens, pairing credentials or row payloads.
 */
import type {
  MobileGuestMergeDecision,
  MobileGuestMergePendingItem,
  MobileGuestMergePhase,
} from '@memoflow/app-vue/web-core';
import { sha256Hex } from '@memoflow/shared-primitives';

export const GUEST_MERGE_JOURNAL_STORAGE_KEY = 'memoflow.mobile.guest-merge-journal:v1';
export const GUEST_MERGE_JOURNAL_SCHEMA_VERSION = 1 as const;

export interface GuestMergeJournalRecord {
  readonly schemaVersion: typeof GUEST_MERGE_JOURNAL_SCHEMA_VERSION;
  readonly operationId: string;
  readonly sourceIdentityId: string;
  readonly sourceProfile: string;
  readonly targetIdentityId: string;
  readonly decision: MobileGuestMergeDecision;
  readonly phase: MobileGuestMergePhase;
  readonly completedTables: readonly string[];
  readonly idMap: Record<string, Record<string, string>>;
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly pendingItems: readonly MobileGuestMergePendingItem[];
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly updatedAt: string;
}

export interface GuestMergeJournalStore {
  readonly schemaVersion: typeof GUEST_MERGE_JOURNAL_SCHEMA_VERSION;
  readonly records: Record<string, GuestMergeJournalRecord>;
}

function storageOrUndefined(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function guestMergePairKey(sourceIdentityId: string, targetIdentityId: string): string {
  return `${sourceIdentityId}\u0000${targetIdentityId}`;
}

export function createGuestMergeOperationId(uuid?: () => string): string {
  if (uuid) return uuid();
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  return `gm-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Deterministic RFC 4122 v5-shaped UUID derived from source/target identities,
 * table name and source row ID. Guarantees:
 * - parent-child / FK remapping is stable across retries and restarts;
 * - re-running a merge targets the exact same IDs so duplicates are impossible;
 * - output satisfies UUID validators across SQLite, API and Postgres.
 */
export async function deriveMergedRowId(input: {
  readonly sourceIdentityId: string;
  readonly targetIdentityId: string;
  readonly table: string;
  readonly sourceId: string;
}): Promise<string> {
  const digest = await sha256Hex(
    [
      'memoflow-guest-merge-v1',
      input.sourceIdentityId,
      input.targetIdentityId,
      input.table,
      input.sourceId,
    ].join('\0'),
  );
  const variant = ((Number.parseInt(digest.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, '0');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(18, 20)}`,
    digest.slice(20, 32),
  ].join('-');
}

export async function deriveMergedIdempotencyKey(input: {
  readonly sourceIdentityId: string;
  readonly targetIdentityId: string;
  readonly table: string;
  readonly sourceId: string;
}): Promise<string> {
  const digest = await sha256Hex(
    [
      'memoflow-guest-merge-idem-v1',
      input.sourceIdentityId,
      input.targetIdentityId,
      input.table,
      input.sourceId,
    ].join('\0'),
  );
  return `gm:${digest.slice(0, 32)}`;
}

function isValidDecision(value: unknown): value is MobileGuestMergeDecision {
  return (
    value === 'pending' || value === 'deferred' || value === 'declined' || value === 'accepted'
  );
}

function isValidPhase(value: unknown): value is MobileGuestMergePhase {
  return (
    value === 'idle' ||
    value === 'prompt' ||
    value === 'running' ||
    value === 'waiting_sync' ||
    value === 'synced' ||
    value === 'partial' ||
    value === 'failed' ||
    value === 'account_switched' ||
    value === 'unreadable' ||
    value === 'empty'
  );
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeIdMap(value: unknown): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  if (!isRecordObject(value)) return result;
  for (const [table, mapping] of Object.entries(value)) {
    if (!isRecordObject(mapping)) continue;
    const entries: Record<string, string> = {};
    for (const [sourceId, targetId] of Object.entries(mapping)) {
      if (typeof targetId === 'string' && targetId.length > 0) {
        entries[sourceId] = targetId;
      }
    }
    result[table] = entries;
  }
  return result;
}

function sanitizePendingItems(value: unknown): MobileGuestMergePendingItem[] {
  if (!Array.isArray(value)) return [];
  const items: MobileGuestMergePendingItem[] = [];
  for (const raw of value) {
    if (!isRecordObject(raw)) continue;
    if (
      typeof raw.table === 'string' &&
      typeof raw.category === 'string' &&
      typeof raw.count === 'number' &&
      Number.isFinite(raw.count) &&
      raw.count > 0 &&
      (raw.reason === 'unsupported_safe_append' || raw.reason === 'missing_parent')
    ) {
      items.push({
        table: raw.table,
        category: raw.category,
        count: raw.count,
        reason: raw.reason,
      });
    }
  }
  return items;
}

function sanitizeRecord(value: unknown): GuestMergeJournalRecord | null {
  if (!isRecordObject(value)) return null;
  if (value.schemaVersion !== GUEST_MERGE_JOURNAL_SCHEMA_VERSION) return null;
  if (
    typeof value.operationId !== 'string' ||
    !value.operationId ||
    typeof value.sourceIdentityId !== 'string' ||
    !value.sourceIdentityId ||
    typeof value.sourceProfile !== 'string' ||
    !value.sourceProfile ||
    typeof value.targetIdentityId !== 'string' ||
    !value.targetIdentityId ||
    !isValidDecision(value.decision) ||
    !isValidPhase(value.phase) ||
    typeof value.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION,
    operationId: value.operationId,
    sourceIdentityId: value.sourceIdentityId,
    sourceProfile: value.sourceProfile,
    targetIdentityId: value.targetIdentityId,
    decision: value.decision,
    phase: value.phase,
    completedTables: Array.isArray(value.completedTables)
      ? value.completedTables.filter((t): t is string => typeof t === 'string')
      : [],
    idMap: sanitizeIdMap(value.idMap),
    copiedCount:
      typeof value.copiedCount === 'number' && Number.isFinite(value.copiedCount)
        ? Math.max(0, Math.floor(value.copiedCount))
        : 0,
    skippedCount:
      typeof value.skippedCount === 'number' && Number.isFinite(value.skippedCount)
        ? Math.max(0, Math.floor(value.skippedCount))
        : 0,
    pendingItems: sanitizePendingItems(value.pendingItems),
    errorCode: typeof value.errorCode === 'string' ? value.errorCode : null,
    errorMessage: typeof value.errorMessage === 'string' ? value.errorMessage : null,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
    finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : null,
    updatedAt: value.updatedAt,
  };
}

export function loadGuestMergeJournal(storage?: Storage): GuestMergeJournalStore {
  const store = storageOrUndefined(storage);
  if (!store) return { schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION, records: {} };
  try {
    const raw = store.getItem(GUEST_MERGE_JOURNAL_STORAGE_KEY);
    if (!raw) return { schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION, records: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecordObject(parsed) || parsed.schemaVersion !== GUEST_MERGE_JOURNAL_SCHEMA_VERSION) {
      return { schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION, records: {} };
    }
    const records: Record<string, GuestMergeJournalRecord> = {};
    if (isRecordObject(parsed.records)) {
      for (const [key, item] of Object.entries(parsed.records)) {
        const sanitized = sanitizeRecord(item);
        if (sanitized) records[key] = sanitized;
      }
    }
    return { schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION, records };
  } catch {
    return { schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION, records: {} };
  }
}

export function saveGuestMergeJournal(journal: GuestMergeJournalStore, storage?: Storage): void {
  const store = storageOrUndefined(storage);
  if (!store) return;
  try {
    store.setItem(GUEST_MERGE_JOURNAL_STORAGE_KEY, JSON.stringify(journal));
  } catch {
    // Best-effort local journal persistence; never mutate or clear guest data.
  }
}

function journalKey(source: string, target: string, database?: string): string {
  return database ? JSON.stringify([database, source, target]) : guestMergePairKey(source, target);
}

export function getGuestMergeRecord(
  sourceIdentityId: string,
  targetIdentityId: string,
  storage?: Storage,
  database?: string,
): GuestMergeJournalRecord | null {
  const journal = loadGuestMergeJournal(storage);
  const record = journal.records[journalKey(sourceIdentityId, targetIdentityId, database)];
  return record?.sourceIdentityId === sourceIdentityId &&
    record.targetIdentityId === targetIdentityId
    ? record
    : null;
}

export function upsertGuestMergeRecord(
  record: GuestMergeJournalRecord,
  storage?: Storage,
  database?: string,
): GuestMergeJournalRecord {
  const journal = loadGuestMergeJournal(storage);
  const key = journalKey(record.sourceIdentityId, record.targetIdentityId, database);
  const next: GuestMergeJournalStore = {
    schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION,
    records: {
      ...journal.records,
      [key]: record,
    },
  };
  saveGuestMergeJournal(next, storage);
  return record;
}

export function createInitialGuestMergeRecord(input: {
  readonly sourceIdentityId: string;
  readonly sourceProfile: string;
  readonly targetIdentityId: string;
  readonly operationId?: string;
  readonly now?: () => Date;
}): GuestMergeJournalRecord {
  const timestamp = (input.now ?? (() => new Date()))().toISOString();
  return {
    schemaVersion: GUEST_MERGE_JOURNAL_SCHEMA_VERSION,
    operationId: input.operationId ?? createGuestMergeOperationId(),
    sourceIdentityId: input.sourceIdentityId,
    sourceProfile: input.sourceProfile,
    targetIdentityId: input.targetIdentityId,
    decision: 'pending',
    phase: 'prompt',
    completedTables: [],
    idMap: {},
    copiedCount: 0,
    skippedCount: 0,
    pendingItems: [],
    errorCode: null,
    errorMessage: null,
    startedAt: null,
    finishedAt: null,
    updatedAt: timestamp,
  };
}
