import { resolveDesktopStorageRoots } from '../paths';
import { mkdtemp, mkdir, rm, readFile, access, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { PowerSyncDatabase } from '@powersync/node';
import { BusinessDataOwnerSchema } from '@memoflow/account-contracts';
import { DesktopPowerSyncConnector } from '../database/powersync';
import type { ProfileImportCheckpointObservation } from '../database/profile-import-checkpoint';
import { profileImportSyncReadbackKey } from '../database/profile-import-staging';
import {
  ProfileImportSyncRequestSchema,
  type ProfileImportSyncReceipt,
  type ProfileImportSyncRequest,
} from '@memoflow/data-portability-contracts';
import { profileImportDigest } from '@memoflow/data-portability';
import { createProfilePathResolver } from '../paths';
import { DesktopProfileImportService } from './desktop-profile-import-service';
import { ProfileImportJournal } from './profile-import-journal';
import { markProfileImportOpportunity } from './profile-import-opportunity';

const sync = vi.hoisted(() => ({
  checkpoint: vi.fn(),
  transaction: vi.fn(),
  upload: vi.fn(),
}));
vi.mock('../database/powersync', async (load) => ({
  ...(await load<typeof import('../database/powersync')>()),
  readCurrentProfileImportCheckpoint: sync.checkpoint,
  withCurrentProfileImportTransaction: sync.transaction,
  uploadCurrentProfileImport: sync.upload,
}));
vi.mock('../utils/api-config', () => ({ getApiBaseUrl: () => 'https://memo.test/api/v1' }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
type Observed = Extract<ProfileImportCheckpointObservation, { state: 'observed' }>;
const sourceId = 'p_111111111111111111111111';
const targetId = 'p_222222222222222222222222';
const requestId = 'copy-request-1234';

function initialize(filename: string, identityId: string) {
  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  for (const [name, table] of Object.entries(PowerSyncAppSchema.props)) {
    db.exec(
      `CREATE TABLE "${name}" (id TEXT PRIMARY KEY, ${table.columns.map((column) => `"${column.name}" ${column.type}`).join(', ')})`,
    );
  }
  db.prepare(
    'INSERT INTO accounts (id, status, profile, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    identityId,
    'Active',
    JSON.stringify({
      nickname: 'Same',
      realName: null,
      avatarUrl: null,
      bio: null,
      gender: 'PreferNotToSay',
      birthday: null,
    }),
    '2026-10-09T00:00:00Z',
    '2026-10-09T00:00:00Z',
  );
  return db;
}
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'profile-copy-'));
  const roots = {
    ...resolveDesktopStorageRoots({
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      channel: 'test',
      home: root,
      env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: root },
    }),
    dataRoot: root,
  };
  const source = createProfilePathResolver(roots, sourceId);
  const target = createProfilePathResolver(roots, targetId);
  await mkdir(source.dbDir, { recursive: true });
  await mkdir(target.dbDir, { recursive: true });
  const src = initialize(source.dbPath, 'IdentityId_11111111-1111-4111-8111-111111111111');
  const sourceIdentity = 'IdentityId_11111111-1111-4111-8111-111111111111';
  src
    .prepare(
      'INSERT INTO labels (id, identity_id, name, normalized_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      'label-source',
      sourceIdentity,
      'Travel',
      'travel',
      '2026-10-09T00:00:00Z',
      '2026-10-09T00:00:00Z',
    );
  const identity = 'IdentityId_22222222-2222-4222-8222-222222222222';
  const targetDb = new PowerSyncDatabase({
    database: { dbLocation: target.dbDir, dbFilename: path.basename(target.dbPath) },
    schema: PowerSyncAppSchema,
  });
  await targetDb.init();
  await targetDb.execute(
    'INSERT INTO accounts (id, status, profile, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    [
      identity,
      'Active',
      JSON.stringify({
        nickname: 'Same',
        realName: null,
        avatarUrl: null,
        bio: null,
        gender: 'PreferNotToSay',
        birthday: null,
      }),
      '2026-10-09T00:00:00Z',
      '2026-10-09T00:00:00Z',
    ],
  );
  const clearFixtureQueue = async () => {
    let queued = await targetDb.getNextCrudTransaction();
    while (queued) {
      await queued.complete();
      queued = await targetDb.getNextCrudTransaction();
    }
  };
  await clearFixtureQueue();
  const descriptor = {
    profileId: targetId,
    profileKind: 'registered',
    localOwnerId: identity,
    cloudBinding: { cloudAccountId: identity },
  };
  const sourceDescriptor = {
    lastActiveAt: 1,
    profileId: sourceId,
    profileKind: 'local',
    localOwnerId: 'IdentityId_11111111-1111-4111-8111-111111111111',
  };
  const remove = vi.fn(async () => undefined);
  const runtime = {
    runExclusive: <T>(fn: () => Promise<T>) => fn(),
    getProfileGeneration: () => 0,
    getActiveProfileDescriptorSync: () => descriptor,
    getActiveProfileResolver: () => target,
    getSharedResolver: () => ({ roots }),
    listProfiles: async () => [descriptor, sourceDescriptor],
    hasCredential: async () => false,
    hasRememberedKey: async (_id?: string) => false,
    isProfileCleanupPending: async () => false,
    withActiveProfileKey: <T>(_id: string, work: (key: Buffer) => Promise<T>) =>
      work(Buffer.alloc(32, 1)),
    withInactiveLocalAccount: <T>(
      _id: string,
      _password: string | undefined,
      work: (profile: typeof sourceDescriptor, paths: typeof source) => Promise<T>,
    ) => work(sourceDescriptor, source),
    removeImportedLocalAccount: remove,
  };
  const sessions = {
    load: async () => ({
      token: 'private-token',
      account: { id: identity },
      expiresAt: '2030-01-01T00:00:00Z',
    }),
  };
  const service = (enabled = true) =>
    new DesktopProfileImportService(runtime as never, sessions as never, {
      enableLocalImport: enabled,
    });
  let uploadAttempts = 0;
  let accepted: ProfileImportSyncReceipt | undefined;
  let pending: ProfileImportSyncRequest | undefined;
  let replicated = false;
  let ready = true;
  let loseResponse = false;
  let rejectUpload = false;
  const observation: { -readonly [K in keyof Observed]: Observed[K] } = {
    state: 'observed',
    proof: {
      profileId: targetId,
      identityId: identity,
      profileGeneration: 'test-generation',
      stream: 'user_data',
      coverageVersion: 1,
      revisionCoverageVersion: 1,
      businessRevision: '10',
      checkpoint: 1,
      watermarks: [{ name: 'user_data[1]', applied: '1' }],
      writeGeneration: '0',
    },
    summary: {
      schemaVersion: 1,
      state: 'empty',
      observedAt: new Date().toISOString(),
      owners: BusinessDataOwnerSchema.options.map((owner) => ({ owner, state: 'empty' })),
    },
  };
  const observe = async (key?: ReturnType<typeof profileImportSyncReadbackKey>) => {
    if (!ready || (key && (!accepted || !replicated))) return { state: 'unknown' };
    if (key && accepted) {
      expect(key).toMatchObject(profileImportSyncReadbackKey(pending!));
      return { ...observation, replicatedAcceptance: accepted };
    }
    return observation;
  };
  sync.checkpoint.mockImplementation(observe);
  sync.transaction.mockImplementation((mode, work) =>
    mode === 'write'
      ? targetDb.writeTransaction((tx) => work(tx, observe))
      : targetDb.readTransaction((tx) => work(tx, observe)),
  );
  const http = vi.fn(async (url: string, options?: RequestInit) => {
    expect(url).toBe('https://memo.test/api/v1/powersync/crud');
    expect(options?.method).toBe('PUT');
    expect(await targetDb.getNextCrudTransaction()).toBeNull();
    expect(await targetDb.getAll('SELECT id FROM labels')).toEqual([]);
    const input = ProfileImportSyncRequestSchema.parse(JSON.parse(String(options?.body ?? '{}')));
    uploadAttempts++;
    if (rejectUpload)
      return Response.json(
        { ok: false, error: { code: 'CONFLICT', context: { code: 'TARGET_NOT_EMPTY' } } },
        { status: 409 },
      );
    if (pending) expect(input).toEqual(pending);
    pending = input;
    accepted ??= {
      protocolVersion: 1,
      ...profileImportSyncReadbackKey(input),
      acceptedRevision: '11',
    };
    if (loseResponse) {
      loseResponse = false;
      throw new Error('connection dropped after commit');
    }
    return Response.json({ ok: true, data: { profileImportReceipt: accepted } });
  });
  vi.stubGlobal('fetch', http);
  const connector = new DesktopPowerSyncConnector(
    { getAccessToken: async () => 'private-token' },
    new AbortController().signal,
  );
  sync.upload.mockImplementation((_scope, request) => connector.uploadProfileImport(request));
  return {
    root,
    src,
    source,
    target,
    service,
    remove,
    http,
    runtime,
    sourceDescriptor,
    observation,
    setReady: (value: boolean) => {
      ready = value;
    },
    setReject: () => {
      rejectUpload = true;
    },
    loseResponse: () => {
      loseResponse = true;
    },
    commits: () => uploadAttempts,
    sync: async (includeRows = true) => {
      for (const op of includeRows ? pending!.transactions[0].ops : []) {
        // Fixture transport feeds committed rows; app code never replays them
        // itself. The separate SDK checkpoint specs cover real NDJSON input.
        const keys = Object.keys(op.data);
        await targetDb.execute(
          `INSERT INTO "${op.type}" (id,${keys.map((key) => '"' + key + '"').join(',')}) VALUES (${keys
            .map(() => '?')
            .concat('?')
            .join(',')})`,
          [op.id, ...keys.map((key) => op.data[key])],
        );
      }
      await clearFixtureQueue();
      observation.proof = { ...observation.proof, businessRevision: '11', checkpoint: 2 };
      replicated = true;
    },
    dispose: async () => {
      if (src.open) src.close();
      await targetDb.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it('recovers after a lost commit response, waits for actual local contents, and never repeats apply', async () => {
  const f = await fixture();
  try {
    const prepared = await f
      .service()
      .prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
    expect(prepared.blockers).toEqual([]);
    const directory = path.join(f.root, 'shared/profiles/imports', targetId);
    expect(await readFile(path.join(directory, `${requestId}.json`), 'utf8')).not.toContain(
      'Travel',
    );
    expect(
      (await readFile(path.join(directory, `${requestId}.bin`))).includes(Buffer.from('Travel')),
    ).toBe(false);
    f.loseResponse();
    await expect(
      f.service().commit({ requestId, targetProfileId: targetId, deleteSource: false }),
    ).rejects.toMatchObject({ code: 'IMPORT_SYNC_INTERRUPTED' });
    const pending = await f.service().recover({ requestId, targetProfileId: targetId });
    expect(pending).toMatchObject({
      phase: 'committed',
      serverVerified: false,
      localVerified: false,
    });
    expect(f.commits()).toBe(2);
    await f.sync();
    expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
      phase: 'verified',
      localVerified: true,
    });
    expect(f.commits()).toBe(2);
    expect(f.remove).not.toHaveBeenCalled();
    await access(f.source.dbPath);
  } finally {
    await f.dispose();
  }
});

it('refuses opted-in cleanup when the source changed after the snapshot', async () => {
  const f = await fixture();
  try {
    await f.service().prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
    await f.service().commit({ requestId, targetProfileId: targetId, deleteSource: true });
    f.src.prepare("UPDATE labels SET name = 'Edited', normalized_name = 'edited'").run();
    await f.sync();
    expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
      phase: 'verified',
      sourceUnchanged: false,
    });
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('binds the encrypted snapshot to its source, target and request', async () => {
  const f = await fixture();
  try {
    await f.service().prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
    const journal = new ProfileImportJournal(f.root, targetId);
    const entry = (await journal.load(requestId))!;
    const content = await journal.readSnapshot(entry, Buffer.alloc(32, 1));
    expect(profileImportDigest(JSON.parse(content))).toBe(entry.sourceDigest);
    await expect(
      journal.readSnapshot({ ...entry, sourceProfileId: targetId }, Buffer.alloc(32, 1)),
    ).rejects.toThrow();
  } finally {
    await f.dispose();
  }
});

it('cleans up only after server, local and unchanged-source verification all succeed', async () => {
  const f = await fixture();
  try {
    await f.service().prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
    await f.service().commit({ requestId, targetProfileId: targetId, deleteSource: true });
    expect(f.remove).not.toHaveBeenCalled();
    await f.sync();
    expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
      phase: 'completed',
      serverVerified: true,
      localVerified: true,
      sourceUnchanged: true,
    });
    expect(f.remove).toHaveBeenCalledExactlyOnceWith(sourceId);
    await expect(
      access(path.join(f.root, 'shared/profiles/imports', targetId, `${requestId}.bin`)),
    ).rejects.toThrow();
    await f.service().recover({ requestId, targetProfileId: targetId });
    expect(f.remove).toHaveBeenCalledTimes(1);
  } finally {
    await f.dispose();
  }
});

it.each(['reopened', 'changed-before-tombstone'] as const)(
  'retains a source that was %s before cleanup',
  async (change) => {
    const f = await fixture();
    try {
      await f
        .service()
        .prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
      await f.service().commit({ requestId, targetProfileId: targetId, deleteSource: true });
      await f.sync();
      if (change === 'reopened') f.sourceDescriptor.lastActiveAt += 1;
      else {
        const journal = new ProfileImportJournal(f.root, targetId);
        await journal.save({ ...(await journal.load(requestId))!, phase: 'cleanup_pending' });
        f.src.prepare("UPDATE labels SET name = 'Changed', normalized_name = 'changed'").run();
      }
      expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
        phase: 'verified',
        sourceUnchanged: false,
      });
      expect(f.remove).not.toHaveBeenCalled();
    } finally {
      await f.dispose();
    }
  },
);

it('blocks manual prepare and defers invitation until this connection proves an empty account', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  try {
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    f.setReady(false);
    expect(await f.service().consumePrompt(targetId)).toBeNull();
    await expect(f.service().prepare(input)).rejects.toMatchObject({ code: 'TARGET_UNKNOWN' });
    f.setReady(true);
    await expect(f.service(false).prepare(input)).rejects.toMatchObject({
      code: 'TARGET_UNAVAILABLE',
    });
    expect(await f.service().consumePrompt(targetId)).toEqual({ sourceProfileId: sourceId });
    expect(f.http).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('keeps the source when target changes after preflight or upload is rejected', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  try {
    await f.service().prepare(input);
    f.observation.proof = { ...f.observation.proof, businessRevision: '11' };
    await expect(f.service().commit({ ...input, deleteSource: true })).rejects.toMatchObject({
      code: 'TARGET_CHANGED',
    });
    expect(f.http).not.toHaveBeenCalled();
    await f.service().recover(input);
    f.setReject();
    await expect(f.service().commit({ ...input, deleteSource: true })).rejects.toMatchObject({
      code: 'TARGET_NOT_EMPTY',
    });
    expect(f.http).toHaveBeenCalledOnce();
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('never treats a sync receipt as manifest proof or skips source password authorization', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  try {
    await f.service().prepare(input);
    await f.service().commit({ ...input, deleteSource: true });
    await f.sync(false);
    expect(await f.service().recover(input)).toMatchObject({
      phase: 'committed',
      serverVerified: true,
      localVerified: false,
    });
    await f.sync();
    f.runtime.withInactiveLocalAccount = async () => {
      throw new Error('SOURCE_PASSWORD_REQUIRED');
    };
    await expect(f.service().recover(input)).rejects.toThrow('SOURCE_PASSWORD_REQUIRED');
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('treats a legacy transcript sidecar as ordinary ignored data during prepare', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  await mkdir(f.source.storageDir, { recursive: true });
  const mastra = new Database(path.join(f.source.storageDir, 'mastra.db'));
  try {
    mastra.exec(`
      CREATE TABLE mastra_threads (id TEXT PRIMARY KEY, metadata TEXT);
      INSERT INTO mastra_threads VALUES ('old-thread', NULL);
      CREATE TABLE mastra_messages (id TEXT PRIMARY KEY, thread_id TEXT);
      INSERT INTO mastra_messages VALUES ('local-message','old-thread');
    `);
    const prepared = await f.service().prepare(input);
    expect(prepared.blockers.some((blocker) => blocker.field.startsWith('storage/mastra.db'))).toBe(
      false,
    );
    expect(f.http).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    mastra.close();
    await f.dispose();
  }
});

it('preserves ambiguous legacy commits without invoking any server business route', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  try {
    await f.service().prepare(input);
    const journal = new ProfileImportJournal(f.root, targetId);
    await journal.save({
      ...(await journal.load(requestId))!,
      schemaVersion: 1,
      phase: 'committing',
    });
    await expect(f.service().recover(input)).rejects.toMatchObject({
      code: 'IMPORT_NOT_COMMITTED',
    });
    expect(f.http).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('consumes a new-account invitation once, before displaying it', async () => {
  const f = await fixture();
  try {
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toEqual({ sourceProfileId: sourceId });
    expect(await f.service().consumePrompt(targetId)).toBeNull();
  } finally {
    await f.dispose();
  }
});

it('requires selection when multiple local accounts contain business data and skips password-locked candidates', async () => {
  const f = await fixture();
  try {
    const secondId = 'p_333333333333333333333333';
    const profiles = await f.runtime.listProfiles();
    f.runtime.listProfiles = async () => [
      ...profiles,
      { ...f.sourceDescriptor, profileId: secondId },
    ];
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toEqual({ sourceProfileId: null });
    f.runtime.hasCredential = async (id?: string) => id === secondId;
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toEqual({ sourceProfileId: sourceId });
    f.runtime.hasCredential = async () => true;
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toBeNull();
  } finally {
    await f.dispose();
  }
});

it('invites remembered password-protected sources and skips unreadable remembered copies', async () => {
  const f = await fixture();
  try {
    f.runtime.hasCredential = async () => true;
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toBeNull();

    f.runtime.hasRememberedKey = async () => true;
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toEqual({ sourceProfileId: sourceId });

    f.runtime.withInactiveLocalAccount = async () => {
      throw new Error('SOURCE_PASSWORD_REQUIRED');
    };
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toBeNull();
  } finally {
    await f.dispose();
  }
});

it('does not invite a guest containing only account and default preferences', async () => {
  const f = await fixture();
  try {
    f.src.exec('DELETE FROM labels');
    await markProfileImportOpportunity(f.root, targetId, sourceId);
    expect(await f.service().consumePrompt(targetId)).toBeNull();
  } finally {
    await f.dispose();
  }
});

it('completes an epoch-and-cache-only local profile import to a registered target and removes its source after real manifest verification', async () => {
  const f = await fixture();
  const phases: Array<{ phase: string }> = [];
  const save = ProfileImportJournal.prototype.save;
  const journalSpy = vi
    .spyOn(ProfileImportJournal.prototype, 'save')
    .mockImplementation(async function (this: ProfileImportJournal, entry) {
      phases.push(JSON.parse(JSON.stringify(entry)));
      return save.call(this, entry);
    });
  await mkdir(path.join(f.source.storageDir, 'local-agents/model-catalog'), { recursive: true });
  const mastra = new Database(path.join(f.source.storageDir, 'mastra.db'));
  try {
    mastra.pragma('journal_mode = WAL');
    mastra.exec(`CREATE TABLE memoflow_goal_event_meta(id INTEGER PRIMARY KEY CHECK(id=1),epoch TEXT NOT NULL);
      INSERT INTO memoflow_goal_event_meta VALUES(1,'00000000-0000-4000-8000-000000000865');`);
    await writeFile(
      path.join(f.source.storageDir, 'local-agents/model-catalog', 'a'.repeat(64) + '.json'),
      '{"revision":1}',
    );
    f.remove.mockImplementation(async () => {
      mastra.close();
      f.src.close();
      await rm(f.source.profileDir, { recursive: true });
    });
    const prepared = await f
      .service()
      .prepare({ requestId, sourceProfileId: sourceId, targetProfileId: targetId });
    expect(prepared.blockers).toEqual([]);
    expect(
      await f.service().commit({ requestId, targetProfileId: targetId, deleteSource: true }),
    ).toMatchObject({ phase: 'committed', localVerified: false });
    expect(f.remove).not.toHaveBeenCalled();
    await f.sync();
    expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
      phase: 'completed',
      serverVerified: true,
      localVerified: true,
      sourceUnchanged: true,
      blockers: [],
    });
    await expect(access(f.source.profileDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.remove).toHaveBeenCalledOnce();
    expect(phases.map((entry) => entry.phase)).toEqual(
      expect.arrayContaining([
        'prepared',
        'preflight',
        'committing',
        'committed',
        'verified',
        'cleanup_pending',
        'completed',
      ]),
    );
    if (process.env.VERIFY_865_DIR)
      await writeFile(
        path.join(process.env.VERIFY_865_DIR, 'service-journal-phases.json'),
        JSON.stringify(phases, null, 2),
      );
  } finally {
    journalSpy.mockRestore();
    if (mastra.open) mastra.close();
    await f.dispose();
  }
});

it('copies business data while preserving the T3 home only in the source Profile', async () => {
  const f = await fixture();
  const input = { requestId, sourceProfileId: sourceId, targetProfileId: targetId };
  try {
    const home = path.join(f.source.profileDir, 't3code', 'userdata');
    await mkdir(home, { recursive: true });
    const state = path.join(home, 'statev2.sqlite');
    await writeFile(state, 'isolated T3 data');
    const prepared = await f.service().prepare(input);
    expect(prepared.blockers).toEqual([
      { capability: 'local-source', field: 't3code', reason: 'preserved_target' },
    ]);
    await expect(
      f.service().commit({ requestId, targetProfileId: targetId, deleteSource: true }),
    ).rejects.toMatchObject({ code: 'IMPORT_UNSUPPORTED_CAPABILITY' });
    await f.service().commit({ requestId, targetProfileId: targetId, deleteSource: false });
    await f.sync();
    expect(await f.service().recover({ requestId, targetProfileId: targetId })).toMatchObject({
      phase: 'verified',
    });
    expect(await readFile(state, 'utf8')).toBe('isolated T3 data');
    await expect(
      access(path.join(f.target.profileDir, 't3code', 'userdata', 'statev2.sqlite')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.remove).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});
