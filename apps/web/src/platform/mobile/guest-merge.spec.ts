import { describe, expect, it, vi } from 'vitest';
import {
  GUEST_LOGIN_ORIGIN_STORAGE_KEY,
  GUEST_PROFILE_STORAGE_KEY,
  readGuestProfile,
  recordGuestLoginOrigin,
  writeGuestProfile,
} from './guest-profile';
import { getGuestMergeRecord, upsertGuestMergeRecord } from './guest-merge-journal';
import { createMobileGuestMergeController } from './guest-merge';
import type { GuestExportSnapshot } from './offline/guest-export';
import type { GuestImportTargetDb, GuestImportTransaction } from './offline/guest-import';

const GUEST_PROFILE = {
  identityId: 'local-guest:abc-123',
  profile: 'guest-abc123',
  createdAt: '2026-12-20T00:00:00.000Z',
};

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

function seedGuestOrigin(storage: Storage): void {
  writeGuestProfile(GUEST_PROFILE, storage);
  recordGuestLoginOrigin(storage);
}

function makeExport(hasData: boolean): GuestExportSnapshot {
  if (!hasData) {
    return {
      sourceIdentityId: GUEST_PROFILE.identityId,
      tables: {},
      summary: {
        totalCount: 0,
        categories: {},
        pendingItems: [],
        pendingCount: 0,
        hasImportableData: false,
      },
    };
  }
  return {
    sourceIdentityId: GUEST_PROFILE.identityId,
    tables: {
      labels: [
        {
          id: 'lbl-1',
          identity_id: GUEST_PROFILE.identityId,
          name: 'Work',
          normalized_name: 'work',
          color: '#123456',
          created_at: '2026-12-20T00:00:00.000Z',
          updated_at: '2026-12-20T00:00:00.000Z',
        },
      ],
    },
    summary: {
      totalCount: 1,
      categories: { labels: 1 },
      pendingItems: [],
      pendingCount: 0,
      hasImportableData: true,
    },
  };
}

function makeTargetDb(): { db: GuestImportTargetDb; rows: Array<Record<string, unknown>> } {
  const rows: Array<Record<string, unknown>> = [];
  const db: GuestImportTargetDb = {
    async getOptional<T>(_sql: string, parameters: unknown[] = []): Promise<T | null> {
      const hit = rows.find((row) => row.id === parameters[0]);
      return (hit as T | undefined) ?? null;
    },
    async writeTransaction<T>(callback: (tx: GuestImportTransaction) => Promise<T>): Promise<T> {
      return callback({
        async execute(_sql: string, parameters: unknown[] = []) {
          rows.push({ id: parameters[0], identity_id: parameters[1], name: parameters[2] });
        },
      });
    },
  };
  return { db, rows };
}

describe('mobile guest merge controller', () => {
  it('does not prompt for non-guest logins, failed auth or empty guest profiles', async () => {
    const storage = fakeStorage();
    const { db } = makeTargetDb();

    // Non-guest login (no origin key).
    const nonGuest = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(true),
    });
    expect((await nonGuest.checkAfterMount()).visible).toBe(false);

    // Failed auth (not authenticated).
    seedGuestOrigin(storage);
    const unauth = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => false,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(true),
    });
    expect((await unauth.checkAfterMount()).visible).toBe(false);

    // Empty guest data.
    const empty = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(false),
    });
    const emptySnap = await empty.checkAfterMount();
    expect(emptySnap.visible).toBe(false);
    expect(emptySnap.phase).toBe('empty');
    expect(emptySnap.hasEntryPoint).toBe(false);
  });

  it('persists decline, defer (close/backdrop) and keeps guest profile intact', async () => {
    const storage = fakeStorage();
    seedGuestOrigin(storage);
    const { db } = makeTargetDb();

    const controller = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(true),
    });

    const firstPrompt = await controller.checkAfterMount();
    expect(firstPrompt.visible).toBe(true);
    expect(firstPrompt.phase).toBe('prompt');
    expect(firstPrompt.targetAccountLabel).toBe('Alice');

    // Close/backdrop/back during prompt acts as defer.
    controller.dismiss();
    const afterDefer = controller.getSnapshot();
    expect(afterDefer.visible).toBe(false);
    expect(afterDefer.decision).toBe('deferred');
    expect(afterDefer.hasEntryPoint).toBe(true);
    expect(getGuestMergeRecord(GUEST_PROFILE.identityId, 'user-a', storage)?.decision).toBe(
      'deferred',
    );
    // Does not pop again in the same session.
    expect((await controller.checkAfterMount()).visible).toBe(false);

    // Re-open from「我」and decline.
    await controller.open();
    expect(controller.getSnapshot().visible).toBe(true);
    controller.decline();
    expect(controller.getSnapshot().visible).toBe(false);
    expect(controller.getSnapshot().decision).toBe('declined');
    expect(controller.getSnapshot().hasEntryPoint).toBe(false);
    // Guest profile & origin stay preserved.
    expect(readGuestProfile(storage)).toEqual(GUEST_PROFILE);
    expect(storage.getItem(GUEST_PROFILE_STORAGE_KEY)).toBeTruthy();
    expect(storage.getItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY)).toBeTruthy();

    // Even a brand new controller instance (next restart) honors the declined decision.
    const nextBoot = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(true),
    });
    expect((await nextBoot.checkAfterMount()).visible).toBe(false);
  });

  it('merges data, distinguishes waiting_sync vs synced, and upgrades when uploaded', async () => {
    const storage = fakeStorage();
    seedGuestOrigin(storage);
    const { db, rows } = makeTargetDb();
    let syncState = { connected: false, pendingUploadCount: 1 };
    const requestSync = vi.fn();

    const controller = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      getSyncState: async () => syncState,
      requestSync,
      storage,
      readGuestExport: async () => makeExport(true),
    });

    await controller.checkAfterMount();
    await controller.merge();

    const waiting = controller.getSnapshot();
    expect(waiting.phase).toBe('waiting_sync');
    expect(waiting.copiedCount).toBe(1);
    expect(waiting.hasEntryPoint).toBe(true);
    expect(rows).toHaveLength(1);
    expect(requestSync).toHaveBeenCalledWith('guest-merge');
    expect(readGuestProfile(storage)).toEqual(GUEST_PROFILE);

    // Once PowerSync connects and clears pending uploads, status upgrades to synced.
    syncState = { connected: true, pendingUploadCount: 0 };
    await controller.open();
    expect(controller.getSnapshot().phase).toBe('synced');
    expect(controller.getSnapshot().hasEntryPoint).toBe(false);
  });

  it('surfaces unreadable guest DB errors cleanly and recovers interrupted running records', async () => {
    const storage = fakeStorage();
    seedGuestOrigin(storage);
    const { db } = makeTargetDb();

    const unreadable = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => {
        throw new Error('disk locked');
      },
    });
    const snap = await unreadable.checkAfterMount();
    expect(snap.visible).toBe(true);
    expect(snap.phase).toBe('unreadable');
    expect(readGuestProfile(storage)).toEqual(GUEST_PROFILE);

    // Simulate a previous session interrupted mid-run.
    upsertGuestMergeRecord(
      {
        ...getGuestMergeRecord(GUEST_PROFILE.identityId, 'user-a', storage)!,
        decision: 'accepted',
        phase: 'running',
      },
      storage,
    );
    const recovered = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => 'user-a',
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => makeExport(true),
    });
    const recSnap = await recovered.checkAfterMount();
    expect(recSnap.visible).toBe(true);
    expect(recSnap.phase).toBe('failed');
    expect(recSnap.errorCode).toBe('MERGE_INTERRUPTED');
  });

  it('stops when account switches before reading finishes', async () => {
    const storage = fakeStorage();
    seedGuestOrigin(storage);
    const { db, rows } = makeTargetDb();
    let currentIdentity = 'user-a';

    const controller = createMobileGuestMergeController({
      isBundled: () => true,
      isGuestMode: () => false,
      isAuthenticated: () => true,
      getTargetIdentityId: () => currentIdentity,
      getTargetAccountLabel: () => 'Alice',
      getTargetDb: () => db,
      storage,
      readGuestExport: async () => {
        currentIdentity = 'user-b';
        return makeExport(true);
      },
    });

    await controller.checkAfterMount();
    expect(controller.getSnapshot().visible).toBe(false);
    expect(rows).toHaveLength(0);
  });
});

it('does not transfer consent to a different guest profile', async () => {
  const storage = fakeStorage();
  seedGuestOrigin(storage);
  const { db, rows } = makeTargetDb();
  const controller = createMobileGuestMergeController({
    isBundled: () => true,
    isGuestMode: () => false,
    isAuthenticated: () => true,
    getTargetIdentityId: () => 'user-a',
    getTargetAccountLabel: () => 'Alice',
    getTargetDb: () => db,
    readGuestExport: async () => makeExport(true),
    storage,
  });
  await controller.checkAfterMount();
  writeGuestProfile(
    { ...GUEST_PROFILE, identityId: 'local-guest:other', profile: 'guest-other' },
    storage,
  );
  recordGuestLoginOrigin(storage);
  await controller.merge();
  expect(rows).toHaveLength(0);
});
