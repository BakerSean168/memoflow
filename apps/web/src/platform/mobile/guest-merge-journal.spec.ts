import { describe, expect, it } from 'vitest';
import {
  GUEST_MERGE_JOURNAL_STORAGE_KEY,
  createInitialGuestMergeRecord,
  deriveMergedIdempotencyKey,
  deriveMergedRowId,
  getGuestMergeRecord,
  loadGuestMergeJournal,
  upsertGuestMergeRecord,
} from './guest-merge-journal';

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

describe('guest merge journal', () => {
  it('isolates a decision and checkpoints for the same account ID on two servers', () => {
    const storage = fakeStorage();
    const record = createInitialGuestMergeRecord({
      sourceIdentityId: 'local-guest:src',
      sourceProfile: 'guest',
      targetIdentityId: 'account',
    });
    upsertGuestMergeRecord(record, storage, 'server-one.sqlite');
    const read = (database?: string) =>
      getGuestMergeRecord(record.sourceIdentityId, record.targetIdentityId, storage, database);
    expect(read('server-one.sqlite')).toEqual(record);
    expect(read('server-two.sqlite')).toBeNull();
    expect(read()).toBeNull();
  });

  it('derives deterministic RFC-4122-shaped row IDs and idempotency keys', async () => {
    const first = await deriveMergedRowId({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-a',
      table: 'task_plans',
      sourceId: 'task-1',
    });
    const second = await deriveMergedRowId({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-a',
      table: 'task_plans',
      sourceId: 'task-1',
    });
    const differentTarget = await deriveMergedRowId({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-b',
      table: 'task_plans',
      sourceId: 'task-1',
    });
    const differentTable = await deriveMergedRowId({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-a',
      table: 'goals',
      sourceId: 'task-1',
    });

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(differentTarget).not.toBe(first);
    expect(differentTable).not.toBe(first);

    const idem1 = await deriveMergedIdempotencyKey({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-a',
      table: 'notifications',
      sourceId: 'notif-1',
    });
    const idem2 = await deriveMergedIdempotencyKey({
      sourceIdentityId: 'local-guest:src-1',
      targetIdentityId: 'user-a',
      table: 'notifications',
      sourceId: 'notif-1',
    });
    expect(idem1).toBe(idem2);
    expect(idem1.startsWith('gm:')).toBe(true);
  });

  it('persists records isolated per (sourceIdentityId, targetIdentityId) pair', () => {
    const storage = fakeStorage();
    const recordA = {
      ...createInitialGuestMergeRecord({
        sourceIdentityId: 'local-guest:1',
        sourceProfile: 'guest-1111',
        targetIdentityId: 'user-a',
        operationId: 'op-a',
        now: () => new Date('2026-12-26T00:00:00.000Z'),
      }),
      decision: 'accepted' as const,
      phase: 'waiting_sync' as const,
      completedTables: ['labels', 'goals'],
      idMap: { goals: { 'g-1': 'mapped-g-1' } },
      copiedCount: 2,
      skippedCount: 1,
      pendingItems: [
        {
          table: 'user_preference_records',
          category: 'preferences',
          count: 1,
          reason: 'unsupported_safe_append' as const,
        },
      ],
    };
    const recordB = {
      ...createInitialGuestMergeRecord({
        sourceIdentityId: 'local-guest:1',
        sourceProfile: 'guest-1111',
        targetIdentityId: 'user-b',
        operationId: 'op-b',
        now: () => new Date('2026-12-26T00:01:00.000Z'),
      }),
      decision: 'declined' as const,
      phase: 'idle' as const,
    };

    upsertGuestMergeRecord(recordA, storage);
    upsertGuestMergeRecord(recordB, storage);

    expect(getGuestMergeRecord('local-guest:1', 'user-a', storage)).toEqual(recordA);
    expect(getGuestMergeRecord('local-guest:1', 'user-b', storage)).toEqual(recordB);
    expect(getGuestMergeRecord('local-guest:2', 'user-a', storage)).toBeNull();
  });

  it('recovers gracefully from corrupt journal JSON', () => {
    const storage = fakeStorage();
    storage.setItem(GUEST_MERGE_JOURNAL_STORAGE_KEY, '{not-json');
    expect(loadGuestMergeJournal(storage)).toEqual({ schemaVersion: 1, records: {} });
    expect(getGuestMergeRecord('local-guest:1', 'user-a', storage)).toBeNull();

    storage.setItem(
      GUEST_MERGE_JOURNAL_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 99, records: {} }),
    );
    expect(loadGuestMergeJournal(storage)).toEqual({ schemaVersion: 1, records: {} });
  });
});
