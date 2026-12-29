import { openDesktopT3 } from '../runtime/t3-profile';
import { decodeMobilePairingInvite } from '@memoflow/desktop-contracts';
import { ProfileAutoEnterPreference } from './profile-auto-enter-preference';
import Database from 'better-sqlite3';
import {
  createProfilePathResolver,
  createSharedPathResolver,
  resolveDesktopStorageRoots,
} from '../paths';
import fs from 'node:fs';
import { session } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SharedPathResolver } from '../paths';
import { ProfileRegistry } from './profile-registry';
import { DesktopProfileRuntimeManager } from './desktop-profile-runtime-manager';
import { DesktopPerformanceSettings } from '../lifecycle/desktop-performance-settings';
import { CloudSessionStore } from './cloud-session-store';
import { DesktopCloudConnectionManager } from './desktop-cloud-connection-manager';
import { createFixedClock } from '@memoflow/time';
import { ensurePowerSyncSyncMode, openPowerSyncLocalOnly } from '../database/powersync';

vi.mock('../utils/api-config', () => ({
  getApiBaseUrl: () => 'https://profiles.example.test/api/v1',
}));

vi.mock('../runtime/t3-profile', () => ({ openDesktopT3: vi.fn() }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    networkInterfaces: vi.fn(() => ({
      eth0: [
        {
          address: '192.168.50.10',
          family: 'IPv4',
          internal: false,
          netmask: '',
          mac: '',
          cidr: null,
        },
      ],
      lo: [
        { address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '', mac: '', cidr: null },
      ],
    })),
  };
});

const mocks = vi.hoisted(() => ({
  shutdownPowerSync: vi.fn(),
  getPendingUploadCount: vi.fn(async () => 0),
  moduleRegistration: vi.fn(),
  bootstrapInit: vi.fn(),
  bootstrapDestroy: vi.fn(),
  accountRows: new Map<string, unknown[]>(),
  execute: vi.fn(),
  getOptional: vi.fn(),
  writeTransaction: vi.fn(),
}));

vi.mock('../database/powersync', () => ({
  openPowerSyncLocalOnly: vi.fn(async () => ({
    getOptional: mocks.getOptional,
    execute: mocks.execute,
    writeTransaction: mocks.writeTransaction,
  })),
  ensurePowerSyncSyncMode: vi.fn(async () => undefined),
  disablePowerSyncSyncMode: vi.fn(async () => undefined),
  getPendingUploadCount: mocks.getPendingUploadCount,
  shutdownPowerSync: mocks.shutdownPowerSync,
}));

vi.mock('./profile-snapshot-service', () => ({
  ProfileSnapshotService: class {
    hydrateIfNeeded = vi.fn(async () => ({
      hydrated: false,
      skippedReason: 'none',
      metadata: null,
    }));
  },
}));

vi.mock('../bootstrap', () => ({
  ElectronBootstrapper: class {
    init = mocks.bootstrapInit;
    destroy = mocks.bootstrapDestroy;
  },
}));

function sharedResolver(rootDir: string): SharedPathResolver {
  return createSharedPathResolver(
    resolveDesktopStorageRoots({
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      channel: 'test',
      home: rootDir,
      env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: rootDir },
    }),
  );
}

const LOCAL_PASSWORD = 'local-account-password';

describe('DesktopProfileRuntimeManager', () => {
  let autoEnterPreference: ProfileAutoEnterPreference;
  let rootDir: string;
  let registry: ProfileRegistry;
  let runtime: DesktopProfileRuntimeManager;

  /** A cloud-bound Profile keeps its safeStorage key copy and needs no password. */
  const seedRegistered = (id = 'IdentityId_seed') => registry.register(id, 'Seed');
  const openSeeded = async (id = 'IdentityId_seed') =>
    runtime.openProfile((await seedRegistered(id)).profileId);

  const teardown = () => ({
    drain: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    commit: vi.fn(async () => {}),
  });

  const createLocal = (displayName: string) =>
    runtime.createLocalAccount(displayName, LOCAL_PASSWORD);

  it('requires the source password before invoking an inactive local reader and leaves the target active', async () => {
    const source = await createLocal('Source');
    const target = await createLocal('Target');
    await runtime.openProfile(source.profileId, LOCAL_PASSWORD);
    await runtime.openProfile(target.profileId, LOCAL_PASSWORD);
    const read = vi.fn(async () => 'read');
    await expect(
      runtime.runExclusive(() =>
        runtime.withInactiveLocalAccount(source.profileId, undefined, read),
      ),
    ).rejects.toThrow('SOURCE_PASSWORD_REQUIRED');
    await expect(
      runtime.runExclusive(() =>
        runtime.withInactiveLocalAccount(source.profileId, 'wrong-password', read),
      ),
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(
      await runtime.runExclusive(() =>
        runtime.withInactiveLocalAccount(source.profileId, LOCAL_PASSWORD, read),
      ),
    ).toBe('read');
    expect(runtime.getActiveProfileId()).toBe(target.profileId);
    await expect(
      runtime.runExclusive(() =>
        runtime.withInactiveLocalAccount(target.profileId, undefined, read),
      ),
    ).rejects.toThrow('SOURCE_PROFILE_ACTIVE');
  }, 15_000);

  beforeEach(async () => {
    rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'profile-runtime-'));
    registry = new ProfileRegistry(sharedResolver(rootDir));
    autoEnterPreference = new ProfileAutoEnterPreference(path.join(rootDir, 'auto-enter.json'));
    runtime = new DesktopProfileRuntimeManager(
      sharedResolver(rootDir),
      registry,
      createFixedClock(1_700_000_000_000),
      autoEnterPreference,
    );
    runtime.setModuleRegistration(mocks.moduleRegistration);
    vi.clearAllMocks();
    mocks.getPendingUploadCount.mockReset();
    mocks.getPendingUploadCount.mockResolvedValue(0);
    mocks.bootstrapInit.mockResolvedValue(undefined);
    mocks.bootstrapDestroy.mockResolvedValue(undefined);
    mocks.shutdownPowerSync.mockResolvedValue(undefined);
    mocks.getOptional.mockResolvedValue(null);
    mocks.execute.mockResolvedValue(undefined);
    mocks.writeTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        getOptional: mocks.getOptional,
        execute: mocks.execute,
      }),
    );
  });

  afterEach(async () => fs.promises.rm(rootDir, { recursive: true, force: true }));

  it('owns one T3 session per unlocked Profile and drains it before switching', async () => {
    const first = await openSeeded();
    const id = first.descriptor.profileId;
    const close = vi.fn(async () => {});
    const connection = { close, closed: new Promise<void>(() => {}) };
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    await expect(runtime.openT3Session('wrong-profile')).rejects.toThrow();
    const sessions = await Promise.all([runtime.openT3Session(id), runtime.openT3Session(id)]);
    expect(sessions[0]).toBe(sessions[1]);
    expect(openDesktopT3).toHaveBeenCalledTimes(1);
    const [dir, signal] = vi.mocked(openDesktopT3).mock.calls[0]!;
    expect(dir).toBe(runtime.getActiveProfileResolver()?.profileDir);
    await openSeeded('next');
    expect(signal.aborted).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    await expect(runtime.openT3Session(id)).rejects.toThrow();
  });

  it('completes Profile teardown even if closing T3 fails', async () => {
    const { descriptor } = await openSeeded();
    vi.mocked(openDesktopT3).mockResolvedValueOnce({
      closed: new Promise<void>(() => {}),
      close: vi.fn().mockRejectedValue(new Error('shutdown failure')),
    } as unknown as Awaited<ReturnType<typeof openDesktopT3>>);
    await runtime.openT3Session(descriptor.profileId);
    mocks.shutdownPowerSync.mockClear();
    await runtime.deactivateProfile();
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();
    expect(runtime.getActiveProfileId()).toBeNull();
  });

  it('aborts a pending T3 launch on lock and permits retry after a startup failure', async () => {
    const { descriptor } = await openSeeded();
    vi.mocked(openDesktopT3).mockRejectedValueOnce(new Error('offline'));
    await expect(runtime.openT3Session(descriptor.profileId)).rejects.toThrow('offline');
    vi.mocked(openDesktopT3).mockImplementationOnce(
      (_dir, signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        }),
    );
    const launch = expect(runtime.openT3Session(descriptor.profileId)).rejects.toThrow('cancelled');
    await runtime.deactivateProfile();
    await launch;
    await expect(runtime.openT3Session(descriptor.profileId)).rejects.toThrow();
    expect(openDesktopT3).toHaveBeenCalledTimes(2);
  });

  it('never seeds legacy providers when opening new or existing Profiles', async () => {
    const first = await createLocal('Fresh');
    const existing = await seedRegistered('existing');
    await registry.markReady(existing.profileId);
    const inserts = () =>
      mocks.execute.mock.calls.filter(([sql]) =>
        sql.includes('INSERT INTO ai_local_agent_connections'),
      );
    await runtime.openProfile(first.profileId, LOCAL_PASSWORD);
    expect(inserts()).toHaveLength(0);
    await runtime.openProfile(existing.profileId);
    await runtime.openProfile(first.profileId, LOCAL_PASSWORD);
    expect(inserts()).toHaveLength(0);
  }, 15000);

  it('requires the old password, invalidates it and disables remembered unlock after change', async () => {
    const profile = await createLocal('Change password');
    await runtime.openProfile(profile.profileId, LOCAL_PASSWORD, {
      remember: true,
    });
    await expect(
      runtime.setCurrentProfilePassword('replacement-password', 'incorrect-password'),
    ).rejects.toThrow();
    expect(await runtime.hasRememberedKey(profile.profileId)).toBe(true);
    await runtime.setCurrentProfilePassword('replacement-password', LOCAL_PASSWORD);
    expect(await runtime.hasRememberedKey(profile.profileId)).toBe(false);
    await runtime.deactivateProfile();
    await expect(runtime.openProfile(profile.profileId, LOCAL_PASSWORD)).rejects.toThrow();
    await expect(runtime.openProfile(profile.profileId)).rejects.toThrow();
    expect(
      (await runtime.openProfile(profile.profileId, 'replacement-password')).descriptor.profileId,
    ).toBe(profile.profileId);
  }, 15_000);

  it('opens local accounts only with their password and cannot restart one without it', async () => {
    const first = await createLocal('First');
    const second = await createLocal('Work');
    await runtime.openProfile(second.profileId, LOCAL_PASSWORD);
    await runtime.openProfile(first.profileId, LOCAL_PASSWORD);
    await expect(runtime.openProfile(second.profileId, 'wrong-password')).rejects.toThrow();
    expect(runtime.getActiveProfileId()).toBe(first.profileId);
    await runtime.openProfile(second.profileId, LOCAL_PASSWORD);
    expect(runtime.getActiveProfileId()).toBe(second.profileId);
    await runtime.deactivateProfile({ preserveSelection: true });
    expect((await runtime.getStartupProfile())?.profileId).toBe(second.profileId);
    await expect(runtime.openProfile(second.profileId)).rejects.toThrow('密码');
    await runtime.openProfile(second.profileId, LOCAL_PASSWORD);
    expect(runtime.getActiveProfileId()).toBe(second.profileId);
  }, 15_000);

  it('opens a remembered local account without its password and asks again without a copy', async () => {
    const remembered = await createLocal('Remembered');
    const notRemembered = await createLocal('Not remembered');

    await runtime.openProfile(remembered.profileId, LOCAL_PASSWORD, {
      remember: true,
    });
    await runtime.deactivateProfile({ preserveSelection: true });
    await expect(runtime.openProfile(notRemembered.profileId)).rejects.toMatchObject({
      code: 'PROFILE_PASSWORD_REQUIRED',
    });
    const reopened = await runtime.openProfile(remembered.profileId);
    expect(reopened.descriptor.profileId).toBe(remembered.profileId);
    await runtime.openProfile(notRemembered.profileId, LOCAL_PASSWORD);
    expect(
      await runtime.runExclusive(() =>
        runtime.withInactiveLocalAccount(remembered.profileId, undefined, async () => 'read'),
      ),
    ).toBe('read');
  });

  it('never stores the password in the remembered key copy', async () => {
    const account = await createLocal('Remembered');
    await runtime.openProfile(account.profileId, LOCAL_PASSWORD, {
      remember: true,
    });

    const copyPath = path.join(
      runtime.getSharedResolver().roots.dataRoot,
      'shared',
      'secure',
      'profile-keys',
      'remembered',
      `${account.profileId}.bin`,
    );
    const raw = await fs.promises.readFile(copyPath);
    expect(raw.includes(Buffer.from(LOCAL_PASSWORD, 'utf8'))).toBe(false);
    expect(raw.includes(Buffer.from(account.profileId, 'utf8'))).toBe(false);
  });

  it('falls back to the password state when the remembered copy cannot be unsealed', async () => {
    const account = await createLocal('Broken remember');
    await runtime.openProfile(account.profileId, LOCAL_PASSWORD, {
      remember: true,
    });
    await runtime.deactivateProfile({ preserveSelection: true });
    const copyPath = path.join(
      runtime.getSharedResolver().roots.dataRoot,
      'shared',
      'secure',
      'profile-keys',
      'remembered',
      `${account.profileId}.bin`,
    );
    await fs.promises.writeFile(copyPath, Buffer.from('not an envelope'));

    await expect(runtime.openProfile(account.profileId)).rejects.toMatchObject({
      code: 'PROFILE_PASSWORD_REQUIRED',
    });
    // The unreadable copy is kept: no silent deletion of the user's choice.
    await expect(fs.promises.readFile(copyPath)).resolves.toBeTruthy();
    const reopened = await runtime.openProfile(account.profileId, LOCAL_PASSWORD);
    expect(reopened.descriptor.profileId).toBe(account.profileId);
  });

  it('never opens or reads a target database on a missing or incorrect password', async () => {
    const source = await createLocal('Source');
    const target = await createLocal('Same name');
    await runtime.openProfile(target.profileId, LOCAL_PASSWORD);
    await runtime.openProfile(source.profileId, LOCAL_PASSWORD);
    vi.clearAllMocks();
    await expect(runtime.openProfile(target.profileId)).rejects.toThrow('密码');
    await expect(runtime.openProfile(target.profileId, 'wrong-password')).rejects.toThrow('密码');
    expect(openPowerSyncLocalOnly).not.toHaveBeenCalled();
    expect(mocks.getOptional).not.toHaveBeenCalled();
    expect(mocks.bootstrapDestroy).not.toHaveBeenCalled();
    expect(runtime.getActiveProfileId()).toBe(source.profileId);
  }, 15_000);

  it('isolates two local accounts and two cloud owners while retiring each previous runtime', async () => {
    const profiles = [
      await createLocal('Same name'),
      await createLocal('Same name'),
      await registry.register('IdentityId_cloud_a', 'Same name', 'a@example.com'),
      await registry.register('IdentityId_cloud_b', 'Same name', 'b@example.com'),
    ];
    const sessions = new CloudSessionStore(path.join(rootDir, 'data'));
    for (const profile of profiles.filter((item) => item.cloudBinding)) {
      await sessions.save(
        profile.profileId,
        {
          token: 'token-' + profile.profileId,
          sessionId: 'session-' + profile.profileId,
          account: {
            id: profile.localOwnerId,
            email: profile.identifier!,
            name: profile.displayName,
            emailVerified: true,
          },
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
        { persist: true },
      );
    }
    const cloud = new DesktopCloudConnectionManager(sessions, runtime, async (_url, init) => {
      const active = runtime.getActiveProfileDescriptorSync()!;
      expect(init?.headers).toEqual({
        authorization: 'Bearer token-' + active.profileId,
      });
      return new Response(
        JSON.stringify({
          session: {
            id: 'session-' + active.profileId,
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
          user: {
            id: active.localOwnerId,
            email: active.identifier,
            name: active.displayName,
            emailVerified: true,
          },
        }),
      );
    });
    runtime.setBeforeDeactivation(() => ({ ...teardown(), commit: () => cloud.cancel() }));
    runtime.setAfterActivation(async (profile) => {
      await cloud.restore(profile);
    });
    const contexts = new Set<unknown>();
    const retiredCredentials: Array<{
      getAccessToken: () => Promise<string | null>;
    }> = [];
    const paths = new Set<string>();
    for (const [index, profile] of profiles.entries()) {
      const prepared = await runtime.openProfile(
        profile.profileId,
        profile.profileKind === 'local' ? LOCAL_PASSWORD : undefined,
      );
      expect(runtime.getCurrentIdentityId()).toBe(profile.localOwnerId);
      expect(prepared.profileResolver.dbPath).toContain(profile.profileId);
      expect(mocks.bootstrapDestroy).toHaveBeenCalledTimes(index);
      expect(mocks.shutdownPowerSync).toHaveBeenCalledTimes(index);
      if (index > 0) {
        expect(mocks.shutdownPowerSync.mock.invocationCallOrder[index - 1]).toBeLessThan(
          vi.mocked(openPowerSyncLocalOnly).mock.invocationCallOrder[index]!,
        );
      }
      for (const credentials of retiredCredentials)
        expect(await credentials.getAccessToken()).toBeNull();
      if (profile.cloudBinding) {
        expect(await cloud.getState(profile)).toBe('ONLINE');
        const credentials = vi.mocked(ensurePowerSyncSyncMode).mock.calls.at(-1)![0];
        expect(await credentials.getAccessToken()).toBe('token-' + profile.profileId);
        retiredCredentials.push(credentials);
      } else {
        expect(await sessions.load(profile.profileId)).toBeNull();
        expect(await cloud.getState(profile)).toBe('UNBOUND');
      }
      contexts.add(runtime.getActiveProfileAccessContext());
      paths.add(prepared.profileResolver.dbPath);
    }
    await runtime.openProfile(profiles[0]!.profileId, LOCAL_PASSWORD);
    for (const credentials of retiredCredentials)
      expect(await credentials.getAccessToken()).toBeNull();
    for (const profile of profiles.filter((item) => item.cloudBinding)) {
      expect((await sessions.load(profile.profileId))?.account.id).toBe(profile.localOwnerId);
    }
    expect(contexts.size).toBe(4);
    expect(paths.size).toBe(4);
    expect(new Set(profiles.map((profile) => profile.localOwnerId)).size).toBe(4);
  });

  it('creates a local account that opens only with its password and never writes safeStorage keys', async () => {
    const created = await createLocal('Local');
    expect(created.profileKind).toBe('local');
    expect(await runtime.hasCredential(created.profileId)).toBe(true);
    expect(
      fs.existsSync(
        path.join(rootDir, 'data', 'shared', 'secure', 'profile-keys', `${created.profileId}.bin`),
      ),
    ).toBe(false);

    const prepared = await runtime.openProfile(created.profileId, LOCAL_PASSWORD);

    expect(prepared.descriptor.profileKind).toBe('local');
    expect(prepared.descriptor.localOwnerId).toMatch(/^IdentityId_/);
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO accounts'),
      expect.arrayContaining([prepared.descriptor.localOwnerId]),
    );
    expect(runtime.getActiveProfileId()).toBe(prepared.descriptor.profileId);
    expect(mocks.moduleRegistration).toHaveBeenCalledOnce();
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO accounts'),
      expect.arrayContaining([
        expect.stringContaining(`\"nickname\":\"${prepared.descriptor.displayName}\"`),
      ]),
    );
  });

  it('seeds a missing local Account only once and keeps edited profile data on reopen', async () => {
    const { descriptor } = await openSeeded();
    const [id, status, profile, created_at, updated_at, closed_at] =
      mocks.execute.mock.calls[0]![1];
    await runtime.deactivateProfile();
    mocks.execute.mockClear();
    mocks.getOptional.mockResolvedValue({
      id,
      status,
      created_at,
      updated_at,
      closed_at,
      profile: JSON.stringify({ ...JSON.parse(profile), nickname: 'Updated', bio: 'Not the seed' }),
    });

    await runtime.openProfile(descriptor.profileId);
    expect((await runtime.getCurrentLocalAccount()).profile).toMatchObject({
      nickname: 'Updated',
      bio: 'Not the seed',
    });
    expect(mocks.getOptional).toHaveBeenLastCalledWith(
      expect.stringContaining('SELECT * FROM accounts'),
      [descriptor.localOwnerId],
    );
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('locks the Profile without deleting its directory or registry entry', async () => {
    const prepared = await openSeeded();
    await runtime.deactivateProfile();

    expect(runtime.getActiveProfileId()).toBeNull();
    expect(fs.existsSync(prepared.profileResolver.profileDir)).toBe(true);
    expect((await registry.findByOwnerId(prepared.descriptor.localOwnerId))?.profileId).toBe(
      prepared.descriptor.profileId,
    );
  });

  it('preserves the selected Profile when releasing runtime resources for shutdown', async () => {
    const prepared = await openSeeded();

    await runtime.deactivateProfile({ preserveSelection: true });

    expect(runtime.getActiveProfileId()).toBeNull();
    expect(await registry.getActiveProfileId()).toBe(prepared.descriptor.profileId);
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();
  });

  it('withdraws local access after teardown even if the database close fails, and retries the close', async () => {
    await openSeeded();
    mocks.shutdownPowerSync.mockRejectedValueOnce(new Error('database close failed'));
    await expect(runtime.deactivateProfile()).rejects.toThrow('database close failed');
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(runtime.getActiveProfileAccessContext()).toBeNull();
    await runtime.deactivateProfile();
    expect(mocks.shutdownPowerSync).toHaveBeenCalledTimes(2);
    expect(mocks.bootstrapDestroy).toHaveBeenCalledTimes(1);
  });

  it('retires a failed prepared database before retrying the same Profile', async () => {
    const profile = await createLocal('Local');
    mocks.getOptional.mockRejectedValueOnce(new Error('account read failed'));
    mocks.shutdownPowerSync.mockRejectedValueOnce(new Error('database close failed'));
    await expect(runtime.openProfile(profile.profileId, LOCAL_PASSWORD)).rejects.toThrow(
      'database close failed',
    );
    expect(runtime.getCurrentIdentityId()).toBeNull();
    const replacement = await runtime.openProfile(profile.profileId, LOCAL_PASSWORD);
    expect(replacement.descriptor.profileId).toBe(profile.profileId);
    expect(mocks.shutdownPowerSync).toHaveBeenCalledTimes(2);
    expect(mocks.bootstrapInit).toHaveBeenCalledOnce();
  });

  it('closes a database when preparation fails before publishing its runtime', async () => {
    const profile = await createLocal('Local');
    mocks.getOptional.mockRejectedValueOnce(new Error('adoption recovery failed'));
    await expect(runtime.openProfile(profile.profileId, LOCAL_PASSWORD)).rejects.toThrow(
      'adoption recovery failed',
    );
    expect(runtime.getCurrentIdentityId()).toBeNull();
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();
    await runtime.openProfile(profile.profileId, LOCAL_PASSWORD);
    expect(runtime.getActiveProfileId()).not.toBeNull();
  });

  it('finishes a lock only after in-flight activation has been retired', async () => {
    let finishInit!: () => void;
    mocks.bootstrapInit.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInit = resolve;
        }),
    );
    const activation = openSeeded();
    await vi.waitFor(() => expect(mocks.bootstrapInit).toHaveBeenCalledOnce());
    let locked = false;
    const locking = runtime.deactivateProfile().then(() => {
      locked = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(locked).toBe(false);
    finishInit();
    await Promise.all([activation, locking]);
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(mocks.bootstrapDestroy).toHaveBeenCalledOnce();
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();
  });

  it('drains preparation before locking so an earlier selection cannot activate afterward', async () => {
    const database = {
      getOptional: mocks.getOptional,
      execute: mocks.execute,
      writeTransaction: mocks.writeTransaction,
    };
    let finishOpen!: () => void;
    vi.mocked(openPowerSyncLocalOnly).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOpen = () => resolve(database as never);
        }),
    );
    const selection = openSeeded();
    await vi.waitFor(() => expect(openPowerSyncLocalOnly).toHaveBeenCalledOnce());
    let locked = false;
    const locking = runtime.deactivateProfile().then(() => {
      locked = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(locked).toBe(false);
    finishOpen();
    await locking;
    await selection;
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(runtime.getCurrentIdentityId()).toBeNull();
    expect(mocks.bootstrapInit).toHaveBeenCalledOnce();
    expect(mocks.bootstrapDestroy).toHaveBeenCalledOnce();
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();
  });

  it('waits for activation started by an earlier selection before preparing the next Profile', async () => {
    let finishOpen!: () => void;
    vi.mocked(openPowerSyncLocalOnly).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOpen = () =>
            resolve({
              getOptional: mocks.getOptional,
              execute: mocks.execute,
              writeTransaction: mocks.writeTransaction,
            } as never);
        }),
    );
    let finishInit!: () => void;
    let bootstrapFinished = false;
    let closedDuringBootstrap = false;
    mocks.bootstrapInit.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishInit = () => {
            bootstrapFinished = true;
            resolve();
          };
        }),
    );
    mocks.shutdownPowerSync.mockImplementation(async () => {
      closedDuringBootstrap ||= !bootstrapFinished;
    });
    const firstSelection = openSeeded();
    await vi.waitFor(() => expect(openPowerSyncLocalOnly).toHaveBeenCalledOnce());
    const secondProfile = await registry.register('IdentityId_other', 'Other');
    const secondPreparation = runtime.openProfile(secondProfile.profileId);
    finishOpen();
    await vi.waitFor(() => expect(mocks.bootstrapInit).toHaveBeenCalledOnce());
    finishInit();
    const [, next] = await Promise.all([firstSelection, secondPreparation]);
    expect(closedDuringBootstrap).toBe(false);
    expect(runtime.getActiveProfileId()).toBe(next.descriptor.profileId);
  });

  it('starts the Profile scheduler before publishing local readiness without a renderer', async () => {
    const ready = Promise.withResolvers<void>();
    const start = vi.fn(() => ready.promise);
    const stop = vi.fn(async () => {});
    mocks.moduleRegistration.mockImplementationOnce(async () => {
      runtime.setScheduleRuntimeController({ start, stop });
    });
    const opening = openSeeded();
    await vi.waitFor(() => expect(mocks.bootstrapInit).toHaveBeenCalledOnce());
    try {
      expect(start).toHaveBeenCalledOnce();
      expect(runtime.getActiveProfileId()).toBeNull();
      expect(start.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.bootstrapInit.mock.invocationCallOrder[0]!,
      );
    } finally {
      ready.resolve();
      await opening;
    }
    expect(runtime.getActiveProfileId()).not.toBeNull();
    await runtime.deactivateProfile();
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.bootstrapDestroy.mock.invocationCallOrder[0]!,
    );
    expect(mocks.bootstrapDestroy.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.shutdownPowerSync.mock.invocationCallOrder[0]!,
    );
  });

  it('rolls back a failed scheduler startup and never reuses the failed controller', async () => {
    const start = vi.fn(async () => {
      throw new Error('scheduler startup failed');
    });
    const stop = vi.fn(async () => {});
    mocks.moduleRegistration.mockImplementationOnce(async () => {
      runtime.setScheduleRuntimeController({ start, stop });
    });
    await expect(openSeeded()).rejects.toThrow('scheduler startup failed');
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.bootstrapDestroy.mock.invocationCallOrder[0]!,
    );
    expect(mocks.shutdownPowerSync).toHaveBeenCalledOnce();

    const nextStart = vi.fn(async () => {});
    const nextStop = vi.fn(async () => {});
    mocks.moduleRegistration.mockImplementationOnce(async () => {
      runtime.setScheduleRuntimeController({
        start: nextStart,
        stop: nextStop,
      });
    });
    await openSeeded();
    expect(nextStart).toHaveBeenCalledOnce();
    await runtime.deactivateProfile();
    expect(stop).toHaveBeenCalledOnce();
    expect(nextStop).toHaveBeenCalledOnce();
  });

  it('discards an activation whose owning window closed before activation settled', async () => {
    const controller = new AbortController();
    mocks.moduleRegistration.mockImplementationOnce(async () => {
      // The login window is destroyed while modules initialize.
      controller.abort();
    });
    const late = await seedRegistered('IdentityId_late');

    await expect(
      runtime.openProfile(late.profileId, undefined, { signal: controller.signal }),
    ).rejects.toThrow();
    // A late result must never become a background account.
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(mocks.bootstrapDestroy).toHaveBeenCalled();
  });

  it('refuses an activation whose owning Profile generation already changed', async () => {
    const first = await seedRegistered('IdentityId_first');
    await runtime.openProfile(first.profileId);
    const generation = runtime.getProfileGeneration();
    await runtime.deactivateProfile();
    const next = await seedRegistered('IdentityId_next');

    await expect(
      runtime.openProfile(next.profileId, undefined, { expectedProfileGeneration: generation }),
    ).rejects.toMatchObject({ code: 'PROFILE_CHANGED' });
    expect(runtime.getActiveProfileId()).toBeNull();
  });

  it('clears shell-held references before the bootstrapper destroys modules', async () => {
    const beforeDeactivation = vi.fn(teardown);
    runtime.setBeforeDeactivation(beforeDeactivation);

    await openSeeded();
    await runtime.deactivateProfile();

    expect(beforeDeactivation).toHaveBeenCalledOnce();
    expect(beforeDeactivation.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.bootstrapDestroy.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps the active Profile intact when the deactivation durability hook fails', async () => {
    const hooks = teardown();
    hooks.drain.mockRejectedValueOnce(new Error('routine occurrence flush failed'));
    runtime.setBeforeDeactivation(() => hooks);

    const prepared = await openSeeded();

    await expect(runtime.deactivateProfile()).rejects.toThrow('routine occurrence flush failed');

    expect(runtime.getActiveProfileId()).toBe(prepared.descriptor.profileId);
    expect(mocks.bootstrapDestroy).not.toHaveBeenCalled();
    expect(mocks.shutdownPowerSync).not.toHaveBeenCalled();
    expect(await registry.getActiveProfileId()).toBe(prepared.descriptor.profileId);
  });

  it('fires the deactivation hook when activation fails so stale repositories are cleared', async () => {
    const beforeDeactivation = vi.fn(teardown);
    runtime.setBeforeDeactivation(beforeDeactivation);
    mocks.bootstrapInit.mockRejectedValueOnce(new Error('init failed'));
    await expect(openSeeded()).rejects.toThrow('init failed');

    expect(beforeDeactivation).toHaveBeenCalledOnce();
    expect(beforeDeactivation.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.shutdownPowerSync.mock.invocationCallOrder[0]!,
    );
  });

  it('keeps local access active when cloud restore fails', async () => {
    runtime.setAfterActivation(async () => {
      throw new Error('offline');
    });
    const prepared = await openSeeded();
    expect(runtime.getActiveProfileId()).toBe(prepared.descriptor.profileId);
  });

  it('serializes concurrent switches and lock without leaving an active runtime', async () => {
    const first = await registry.register('IdentityId_first', 'First');
    const second = await registry.register('IdentityId_second', 'Second');
    await Promise.all([
      runtime.openProfile(first.profileId),
      runtime.openProfile(second.profileId),
      runtime.deactivateProfile(),
    ]);
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(mocks.bootstrapInit).toHaveBeenCalledTimes(2);
    expect(mocks.bootstrapDestroy).toHaveBeenCalledTimes(2);
    expect(mocks.shutdownPowerSync).toHaveBeenCalledTimes(2);
  });

  it('locks on a database-close failure and retries cleanup before the next open', async () => {
    const first = await registry.register('IdentityId_first', 'First');
    const second = await registry.register('IdentityId_second', 'Second');
    await runtime.openProfile(first.profileId);
    mocks.shutdownPowerSync.mockRejectedValueOnce(new Error('close failed'));
    await expect(runtime.openProfile(second.profileId)).rejects.toThrow('close failed');
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(mocks.bootstrapInit).toHaveBeenCalledTimes(1);
    await runtime.openProfile(second.profileId);
    expect(runtime.getActiveProfileId()).toBe(second.profileId);
    expect(mocks.bootstrapInit).toHaveBeenCalledTimes(2);
  });

  it('removes a non-active Profile with its local data and secure credentials', async () => {
    const descriptor = await registry.register('cloud-1', 'Cloud User', 'user@example.com');
    const profileDir = path.join(rootDir, 'data', 'profiles', descriptor.profileId);
    const keyPath = path.join(
      rootDir,
      'data',
      'shared',
      'secure',
      'profile-keys',
      `${descriptor.profileId}.bin`,
    );
    const passwordPath = path.join(
      rootDir,
      'data',
      'shared',
      'secure',
      'profile-passwords',
      `${descriptor.profileId}.json`,
    );
    const sessionPath = path.join(
      rootDir,
      'data',
      'shared',
      'secure',
      'cloud-sessions',
      `${descriptor.profileId}.bin`,
    );
    await Promise.all([
      fs.promises.mkdir(profileDir, { recursive: true }),
      fs.promises.mkdir(path.dirname(keyPath), { recursive: true }),
      fs.promises.mkdir(path.dirname(passwordPath), { recursive: true }),
      fs.promises.mkdir(path.dirname(sessionPath), { recursive: true }),
    ]);
    await Promise.all([
      fs.promises.writeFile(keyPath, 'key'),
      fs.promises.writeFile(passwordPath, '{}'),
      fs.promises.writeFile(sessionPath, 'session'),
    ]);

    const staging = path.join(rootDir, 'cache', 'snapshot-staging', descriptor.profileId);
    await fs.promises.mkdir(staging, { recursive: true });
    await fs.promises.writeFile(path.join(staging, 'old-snapshot'), 'old account');
    const roots = sharedResolver(rootDir).roots;
    const partitionDir = path.join(
      roots.electronSessionData,
      'Partitions',
      `profile-${descriptor.profileId}`,
    );
    await fs.promises.mkdir(partitionDir, { recursive: true });
    await fs.promises.writeFile(path.join(partitionDir, 'Cookies'), 'old session');
    const outcome = await runtime.removeProfile(descriptor.profileId);
    expect(session.fromPartition).toHaveBeenLastCalledWith(
      `persist:profile-${descriptor.profileId}`,
    );
    const cleared = vi.mocked(session.fromPartition).mock.results.at(-1)?.value;
    expect(cleared.clearStorageData).toHaveBeenCalledOnce();
    expect(cleared.clearCache).toHaveBeenCalledOnce();
    expect(fs.existsSync(staging)).toBe(false);

    expect(await registry.findByCloudAccountId('cloud-1')).toBeNull();
    expect(fs.existsSync(profileDir)).toBe(false);
    expect(fs.existsSync(keyPath)).toBe(false);
    expect(fs.existsSync(passwordPath)).toBe(false);
    expect(fs.existsSync(sessionPath)).toBe(false);
    // The live Session may still hold the directory; completion is reported as
    // pending instead of claimed, and the tombstone survives for cold start.
    expect(outcome).toEqual({ partitionRemoved: false });
    expect(await runtime.isProfileCleanupPending(descriptor.profileId)).toBe(true);
    expect(fs.existsSync(path.join(partitionDir, 'Cookies'))).toBe(true);

    await expect(runtime.recoverPendingCleanups()).resolves.toEqual({
      attempted: 1,
      completed: 1,
      pending: 0,
    });
    expect(fs.existsSync(partitionDir)).toBe(false);
    expect(await runtime.isProfileCleanupPending(descriptor.profileId)).toBe(false);
    const readded = await registry.register('cloud-1', 'Cloud User', 'user@example.com');
    expect(readded.profileId).toBe(descriptor.profileId);
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('deletes two inactive accounts in a row and leaves the active and neighbouring accounts intact', async () => {
    const first = await createLocal('First');
    const second = await createLocal('Second');
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const roots = sharedResolver(rootDir).roots;
    const partitions = new Map(
      [first, second, current].map((profile) => {
        const dir = path.join(
          roots.electronSessionData,
          'Partitions',
          `profile-${profile.profileId}`,
        );
        return [profile.profileId, dir];
      }),
    );
    for (const [profileId, dir] of partitions) {
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'Cookies'), profileId);
    }

    await expect(runtime.removeProfile(first.profileId)).resolves.toEqual({
      partitionRemoved: false,
    });
    await expect(runtime.removeProfile(second.profileId)).resolves.toEqual({
      partitionRemoved: false,
    });

    expect(runtime.getActiveProfileId()).toBe(current.profileId);
    expect((await registry.list()).map((profile) => profile.profileId)).toEqual([
      current.profileId,
    ]);
    expect(await runtime.hasCredential(current.profileId)).toBe(true);
    // Both deletions converge on the same cold start without touching neighbours.
    await expect(runtime.recoverPendingCleanups()).resolves.toEqual({
      attempted: 2,
      completed: 2,
      pending: 0,
    });
    for (const profile of [first, second]) {
      expect(fs.existsSync(partitions.get(profile.profileId)!)).toBe(false);
      expect(await runtime.isProfileCleanupPending(profile.profileId)).toBe(false);
    }
    expect(
      await fs.promises.readFile(path.join(partitions.get(current.profileId)!, 'Cookies'), 'utf8'),
    ).toBe(current.profileId);
    expect(await runtime.hasCredential(current.profileId)).toBe(true);
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  it('refuses to reopen a Profile whose deletion was accepted earlier in the same launch', async () => {
    const doomed = await createLocal('Doomed');
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const roots = sharedResolver(rootDir).roots;
    await fs.promises.mkdir(
      path.join(roots.electronSessionData, 'Partitions', `profile-${doomed.profileId}`),
      { recursive: true },
    );

    await runtime.removeProfile(doomed.profileId);

    expect(await runtime.isProfileCleanupPending(doomed.profileId)).toBe(true);
    expect((await registry.list()).map((profile) => profile.profileId)).toEqual([
      current.profileId,
    ]);
    await expect(runtime.openProfile(doomed.profileId, LOCAL_PASSWORD)).rejects.toThrow();
  }, 15_000);

  it('refuses to sign out when no Profile is active', async () => {
    const invalidate = vi.fn(async () => undefined);

    await expect(runtime.signOutActiveProfile(invalidate)).rejects.toMatchObject({
      code: 'PROFILE_NOT_ACTIVE',
    });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('invalidates the cloud session before deactivating, then removes the Profile like the chooser', async () => {
    const descriptor = await seedRegistered('cloud-sign-out');
    await runtime.openProfile(descriptor.profileId);
    const profileDir = path.join(rootDir, 'data', 'profiles', descriptor.profileId);
    const observed: Array<{
      activeId: string | null;
      stillRegistered: boolean;
    }> = [];

    await runtime.signOutActiveProfile(async (active) => {
      observed.push({
        activeId: runtime.getActiveProfileId(),
        stillRegistered: (await registry.list()).some(
          (profile) => profile.profileId === active.profileId,
        ),
      });
    });

    expect(observed).toEqual([{ activeId: descriptor.profileId, stillRegistered: true }]);
    expect(runtime.getActiveProfileId()).toBeNull();
    expect(await registry.findByCloudAccountId('cloud-sign-out')).toBeNull();
    expect(fs.existsSync(profileDir)).toBe(false);
  });

  it('reports SIGN_OUT_PARTIAL when the deactivated Profile cannot be removed', async () => {
    await openSeeded('cloud-partial');
    vi.spyOn(registry, 'remove').mockRejectedValueOnce(new Error('disk full'));

    await expect(runtime.signOutActiveProfile(async () => undefined)).rejects.toMatchObject({
      code: 'SIGN_OUT_PARTIAL',
      // The stage is now part of the structured failure instead of a raw message.
      message: expect.stringContaining('registry'),
    });
    expect(runtime.getActiveProfileId()).toBeNull();
  });

  it('drains producers before checking debt and restores the same Profile on veto', async () => {
    const scheduler = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    runtime.setScheduleRuntimeController(scheduler);
    const { descriptor, profileAccessContext } = await openSeeded();
    const generation = runtime.getProfileGeneration();
    const hooks = teardown();
    let pending = 0;
    hooks.drain.mockImplementation(async () => {
      expect(scheduler.stop).toHaveBeenCalled();
      expect(runtime.getCurrentIdentityId()).toBeNull();
      expect(await profileAccessContext.getRequestContext()).toBeNull();
      pending = 1;
    });
    runtime.setBeforeDeactivation(() => hooks);
    mocks.getPendingUploadCount.mockImplementation(async () => pending);
    const invalidate = vi.fn(async () => {});

    await expect(runtime.signOutActiveProfile(invalidate)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 1 },
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(hooks.commit).not.toHaveBeenCalled();
    expect(hooks.resume).toHaveBeenCalledOnce();
    expect(mocks.shutdownPowerSync).not.toHaveBeenCalled();
    expect(mocks.bootstrapDestroy).not.toHaveBeenCalled();
    expect(scheduler.start).toHaveBeenCalledTimes(2);
    expect(runtime.getProfileGeneration()).toBe(generation);
    expect(runtime.getActiveProfileId()).toBe(descriptor.profileId);
    expect(await profileAccessContext.requireIdentityId()).toBe(descriptor.localOwnerId);

    await runtime.signOutActiveProfile(invalidate, { confirmPendingUploads: true });
    expect(hooks.drain).toHaveBeenCalledTimes(2);
    expect(scheduler.stop).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(hooks.commit).toHaveBeenCalledOnce();
    expect(hooks.resume).toHaveBeenCalledOnce();
    expect(await profileAccessContext.getIdentityId()).toBeNull();
  });

  it('never disconnects on a failed drain or an unreadable final queue, even with confirmation', async () => {
    const { descriptor } = await openSeeded();
    const hooks = teardown();
    hooks.drain.mockRejectedValueOnce(new Error('flush failed'));
    runtime.setBeforeDeactivation(() => hooks);
    const invalidate = vi.fn(async () => {});
    const signOut = () => runtime.signOutActiveProfile(invalidate, { confirmPendingUploads: true });
    await expect(signOut()).rejects.toThrow('flush failed');
    expect(mocks.getPendingUploadCount).not.toHaveBeenCalled();
    mocks.getPendingUploadCount.mockRejectedValueOnce(new Error('queue failure'));
    await expect(signOut()).rejects.toMatchObject({ code: 'PROFILE_SYNC_CHECK_FAILED' });
    expect(hooks.resume).toHaveBeenCalledTimes(2);
    expect(hooks.commit).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(runtime.getActiveProfileId()).toBe(descriptor.profileId);
  });

  it('keeps a recoverable Profile if an admitted write commits during disposal', async () => {
    const { descriptor, profileResolver } = await openSeeded();
    mocks.bootstrapDestroy.mockImplementationOnce(async () => {
      const queue = new Database(profileResolver.dbPath);
      try {
        queue.exec('CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT)');
        queue
          .prepare('INSERT INTO ps_crud (data) VALUES (?)')
          .run(JSON.stringify({ type: 'goals', op: 'PUT', id: 'goal-late' }));
      } finally {
        queue.close();
      }
    });
    await expect(runtime.signOutActiveProfile(async () => {})).rejects.toMatchObject({
      code: 'SIGN_OUT_PARTIAL',
    });
    expect(runtime.getActiveProfileId()).toBeNull();
    expect((await registry.list()).some((p) => p.profileId === descriptor.profileId)).toBe(true);
    expect(fs.existsSync(profileResolver.dbPath)).toBe(true);
    await expect(runtime.removeProfile(descriptor.profileId)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 1 },
    });
  });

  it('blocks sign-out while uploads are pending and proceeds only after explicit confirmation', async () => {
    const descriptor = await seedRegistered('cloud-pending-sign-out');
    await runtime.openProfile(descriptor.profileId);
    const invalidate = vi.fn(async () => undefined);
    mocks.getPendingUploadCount.mockResolvedValueOnce(4);

    await expect(runtime.signOutActiveProfile(invalidate)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 4 },
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(runtime.getActiveProfileId()).toBe(descriptor.profileId);

    await runtime.signOutActiveProfile(invalidate, {
      confirmPendingUploads: true,
    });
    expect(invalidate).toHaveBeenCalledOnce();
    expect(runtime.getActiveProfileId()).toBeNull();
  }, 15_000);

  it('blocks deleting an inactive Profile with syncable queued rows and proceeds after confirmation', async () => {
    const doomed = await createLocal('Unsynced');
    autoEnterPreference.set(doomed.profileId);
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const { dbPath } = createProfilePathResolver(sharedResolver(rootDir).roots, doomed.profileId);
    await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
    const queue = new Database(dbPath);
    queue.exec('CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT)');
    queue
      .prepare('INSERT INTO ps_crud (data) VALUES (?)')
      .run(JSON.stringify({ type: 'goals', op: 'PUT', id: 'goal-1' }));
    // Local-only rows never upload and must not count as sync debt.
    queue
      .prepare('INSERT INTO ps_crud (data) VALUES (?)')
      .run(JSON.stringify({ type: 'accounts', op: 'PUT', id: 'account-1' }));
    queue.close();

    await expect(runtime.removeProfile(doomed.profileId)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 1 },
    });
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(true);

    expect(autoEnterPreference.get()).toBe(doomed.profileId);
    await runtime.removeProfile(doomed.profileId, {
      confirmPendingUploads: true,
    });
    expect(autoEnterPreference.get()).toBeNull();
    expect(new ProfileAutoEnterPreference(path.join(rootDir, 'auto-enter.json')).get()).toBeNull();
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(false);
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  it('deletes an inactive Profile whose upload queue holds no syncable row', async () => {
    const doomed = await createLocal('Empty queue');
    const current = await createLocal('Current');
    autoEnterPreference.set(current.profileId);
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const { dbPath } = createProfilePathResolver(sharedResolver(rootDir).roots, doomed.profileId);
    await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
    const queue = new Database(dbPath);
    queue.exec('CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT)');
    queue.close();

    await expect(runtime.removeProfile(doomed.profileId)).resolves.toEqual({
      partitionRemoved: true,
    });
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(false);
    expect(autoEnterPreference.get()).toBe(current.profileId);
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  it('blocks deleting an inactive Profile whose only debt is the profile-sync outbox', async () => {
    const doomed = await createLocal('Offline profile edit');
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const { dbPath } = createProfilePathResolver(sharedResolver(rootDir).roots, doomed.profileId);
    await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
    const queue = new Database(dbPath);
    queue.exec(`
      CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT);
      CREATE TABLE account_profile_sync_outbox (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        revision INTEGER,
        requested_at INTEGER
      );
    `);
    queue
      .prepare(
        `INSERT INTO account_profile_sync_outbox (id, owner_id, revision, requested_at)
         VALUES ('current', 'cloud-1', 1, 1)`,
      )
      .run();
    queue.close();

    // A nickname/bio edit only lives in the outbox; the CRUD queue is empty.
    await expect(runtime.removeProfile(doomed.profileId)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 1 },
    });
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(true);
    await runtime.removeProfile(doomed.profileId, { confirmPendingUploads: true });
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  it('blocks deleting an inactive Profile whose only debt is an unsynced avatar', async () => {
    const doomed = await createLocal('Offline avatar edit');
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const { dbPath } = createProfilePathResolver(sharedResolver(rootDir).roots, doomed.profileId);
    await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
    const queue = new Database(dbPath);
    queue.exec(`
      CREATE TABLE ps_crud (id INTEGER PRIMARY KEY, data TEXT);
      CREATE TABLE account_profile_avatar_sync (
        id TEXT PRIMARY KEY,
        owner_id TEXT,
        pending INTEGER,
        pending_revision INTEGER,
        last_synced_at INTEGER,
        last_aligned_at INTEGER
      );
    `);
    queue
      .prepare(
        `INSERT INTO account_profile_avatar_sync
           (id, owner_id, pending, pending_revision, last_synced_at, last_aligned_at)
         VALUES ('current', 'cloud-1', 1, 1, NULL, NULL)`,
      )
      .run();
    queue.close();

    await expect(runtime.removeProfile(doomed.profileId)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_PENDING',
      context: { pendingCount: 1 },
    });
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(true);
    await runtime.removeProfile(doomed.profileId, { confirmPendingUploads: true });
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  it('aborts sign-out when the upload queue cannot be read and keeps the Profile', async () => {
    const descriptor = await seedRegistered('cloud-queue-unreadable');
    await runtime.openProfile(descriptor.profileId);
    const profileDir = path.join(rootDir, 'data', 'profiles', descriptor.profileId);
    const invalidate = vi.fn(async () => undefined);
    mocks.getPendingUploadCount.mockRejectedValueOnce(new Error('upload queue read failed'));

    await expect(runtime.signOutActiveProfile(invalidate)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_CHECK_FAILED',
    });
    expect(invalidate).not.toHaveBeenCalled();
    expect(runtime.getActiveProfileId()).toBe(descriptor.profileId);
    expect((await registry.list()).some((p) => p.profileId === descriptor.profileId)).toBe(true);
    expect(fs.existsSync(profileDir)).toBe(true);
  }, 15_000);

  it('aborts deleting an inactive Profile when its upload queue cannot be read', async () => {
    const doomed = await createLocal('Unreadable queue');
    const current = await createLocal('Current');
    await runtime.openProfile(current.profileId, LOCAL_PASSWORD);
    const { dbPath } = createProfilePathResolver(sharedResolver(rootDir).roots, doomed.profileId);
    await fs.promises.mkdir(path.dirname(dbPath), { recursive: true });
    // The queue table exists but its payload column does not, so reading the
    // upload debt fails: the pending count is unknown, never zero.
    const queue = new Database(dbPath);
    queue.exec('CREATE TABLE ps_crud (id INTEGER PRIMARY KEY)');
    queue.close();

    await expect(runtime.removeProfile(doomed.profileId)).rejects.toMatchObject({
      code: 'PROFILE_SYNC_CHECK_FAILED',
    });
    expect((await registry.list()).some((p) => p.profileId === doomed.profileId)).toBe(true);
    expect(fs.existsSync(dbPath)).toBe(true);
    expect(runtime.getActiveProfileId()).toBe(current.profileId);
  }, 15_000);

  function memorySaverPolicy() {
    const performance = new DesktopPerformanceSettings(
      path.join(rootDir, 'desktop-performance.json'),
    );
    performance.update({ memoryPolicy: 'memory-saver' });
    return performance;
  }

  function sleepableConnection(
    options: {
      probe?: () => Promise<{ safe: boolean; reasons?: string[] }>;
      suspend?: () => Promise<void>;
    } = {},
  ) {
    const base = fakeT3Connection();
    const probeActivity = vi.fn(options.probe ?? (async () => ({ safe: true, reasons: [] })));
    const suspend = vi.fn(options.suspend ?? (async () => {}));
    Object.assign(base.connection, { probeActivity, suspend });
    return { ...base, probeActivity, suspend };
  }

  function fakeT3Connection(grantOverrides: { expiresAt?: string } = {}) {
    const grants = new Map<
      string,
      {
        credential: string;
        scopes: readonly string[];
        id: string;
        createdAt: string;
        expiresAt: string;
      }
    >();
    let sequence = 0;
    let resolveClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const close = vi.fn(async () => {
      resolveClosed();
    });
    const pairing = {
      profileId: '',
      identityId: '',
      environmentId: 'environment-a',
      createGrant: vi.fn(async (input: { scopes: readonly string[]; label?: string }) => {
        sequence += 1;
        const id = `grant-${sequence}`;
        const credential = `CREDENTIAL_SECRET_${sequence}`;
        const grant = {
          id,
          credential,
          scopes: [...input.scopes],
          ...(input.label ? { label: input.label } : {}),
          profileId: pairing.profileId,
          identityId: pairing.identityId,
          environmentId: pairing.environmentId,
          expiresAt: grantOverrides.expiresAt ?? '2099-01-01T00:00:00.000Z',
        };
        grants.set(id, {
          credential,
          scopes: grant.scopes,
          id,
          createdAt: '2026-12-23T12:00:00.000Z',
          expiresAt: grant.expiresAt,
        });
        return grant;
      }),
      listGrants: vi.fn(async () => {
        return [...grants.values()].map((grant) => ({
          id: grant.id,
          scopes: [...grant.scopes],
          createdAt: grant.createdAt,
          expiresAt: grant.expiresAt,
          profileId: pairing.profileId,
          identityId: pairing.identityId,
          environmentId: pairing.environmentId,
        }));
      }),
      revokeGrant: vi.fn(async (id: string) => {
        return grants.delete(id);
      }),
      dispose: vi.fn(async () => {
        const revoked = grants.size;
        grants.clear();
        return { revoked, failed: 0 };
      }),
    };
    const controller = new AbortController();
    const connection = {
      environmentId: 'environment-a',
      httpBaseUrl: 'http://127.0.0.1:4001',
      signal: controller.signal,
      closed,
      close,
      authenticate: vi.fn(async () => {}),
      pairing,
    };
    return { connection, pairing, grants, controller };
  }

  it('keeps remote access off by default and does not open grant management without opt-in', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const first = fakeT3Connection();
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    const generation = runtime.getProfileGeneration();
    await runtime.openT3Session(id);
    expect(vi.mocked(openDesktopT3).mock.calls[0]?.[3]).toMatchObject({
      profileId: id,
      identityId: descriptor.localOwnerId,
      remoteAccessEnabled: false,
    });
    expect(runtime.getMobilePairingStatus(id, generation)).toEqual({
      profileId: id,
      remoteAccessEnabled: false,
      lanBaseUrls: [],
    });
    await expect(runtime.createMobilePairingInvite(id, generation)).rejects.toMatchObject({
      code: 'REMOTE_ACCESS_DISABLED',
    });
    expect(first.pairing.createGrant).not.toHaveBeenCalled();
  });

  it('rejects pairing changes for a stale generation or non-active Profile', async () => {
    const { descriptor } = await openSeeded();
    const generation = runtime.getProfileGeneration();
    await expect(
      runtime.setMobilePairingRemoteAccess('other-profile', generation, true),
    ).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    await expect(
      runtime.createMobilePairingInvite(descriptor.profileId, generation + 1),
    ).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    await runtime.deactivateProfile();
    await expect(
      runtime.setMobilePairingRemoteAccess(descriptor.profileId, generation, true),
    ).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
    await expect(
      runtime.listMobilePairingGrants(descriptor.profileId, generation),
    ).rejects.toMatchObject({ code: 'PROFILE_UNAVAILABLE' });
  });

  it('enables LAN reachability only on explicit opt-in and restarts T3 on toggle', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const first = fakeT3Connection();
    const second = fakeT3Connection();
    vi.mocked(openDesktopT3)
      .mockResolvedValueOnce(
        first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      )
      .mockResolvedValueOnce(
        second.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
    await runtime.openT3Session(id);
    const generation = runtime.getProfileGeneration();
    const status = await runtime.setMobilePairingRemoteAccess(id, generation, true);
    expect(first.pairing.dispose).toHaveBeenCalledOnce();
    expect(vi.mocked(openDesktopT3).mock.calls[0]?.[1].aborted).toBe(true);
    expect(first.connection.close).toHaveBeenCalledOnce();
    expect(vi.mocked(openDesktopT3).mock.calls[1]?.[3]).toMatchObject({
      remoteAccessEnabled: true,
    });
    expect(status).toEqual({
      profileId: id,
      remoteAccessEnabled: true,
      lanBaseUrls: ['http://192.168.50.10:4001'],
    });
  });

  it('creates a restricted one-time invite without persisting or logging its credential', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const generation = runtime.getProfileGeneration();
    await runtime.setMobilePairingRemoteAccess(id, generation, true);
    const first = fakeT3Connection();
    first.pairing.profileId = id;
    first.pairing.identityId = descriptor.localOwnerId;
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const invite = await runtime.createMobilePairingInvite(id, generation, { label: 'Phone' });
      expect(first.pairing.createGrant).toHaveBeenCalledWith({
        scopes: ['orchestration:read', 'orchestration:operate'],
        label: 'Phone',
      });
      const payload = decodeMobilePairingInvite(invite.code);
      expect(payload).toMatchObject({
        version: 1,
        baseUrl: 'http://192.168.50.10:4001',
        environmentId: 'environment-a',
        identityId: descriptor.localOwnerId,
        profileId: id,
        grantId: 'grant-1',
        credential: 'CREDENTIAL_SECRET_1',
        label: 'Phone',
      });
      expect(invite.qrUri.startsWith('memoflow://pair?code=')).toBe(true);

      const preferencePath = path.join(
        runtime.getSharedResolver().roots.dataRoot,
        'mobile-pairing-preferences.json',
      );
      expect(fs.readFileSync(preferencePath, 'utf8')).not.toContain('CREDENTIAL_SECRET_1');
      for (const spy of [consoleLog, consoleInfo, consoleWarn]) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain('CREDENTIAL_SECRET_1');
        }
      }

      const grants = await runtime.listMobilePairingGrants(id, generation);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        id: 'grant-1',
        scopes: ['orchestration:read', 'orchestration:operate'],
      });
      expect(JSON.stringify(grants)).not.toContain('CREDENTIAL_SECRET_1');
      expect(await runtime.revokeMobilePairingGrant(id, generation, 'grant-1')).toBe(true);
      expect(await runtime.listMobilePairingGrants(id, generation)).toEqual([]);
    } finally {
      consoleLog.mockRestore();
      consoleInfo.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it('revokes unconsumed grants and returns to loopback when remote access is disabled', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const generation = runtime.getProfileGeneration();
    const off = fakeT3Connection();
    const on = fakeT3Connection();
    const backOff = fakeT3Connection();
    on.pairing.profileId = id;
    on.pairing.identityId = descriptor.localOwnerId;
    vi.mocked(openDesktopT3)
      .mockResolvedValueOnce(off.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>)
      .mockResolvedValueOnce(on.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>)
      .mockResolvedValueOnce(
        backOff.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
    await runtime.openT3Session(id);
    await runtime.setMobilePairingRemoteAccess(id, generation, true);
    await runtime.createMobilePairingInvite(id, generation);
    expect(on.grants.size).toBe(1);

    const status = await runtime.setMobilePairingRemoteAccess(id, generation, false);
    expect(on.pairing.dispose).toHaveBeenCalledOnce();
    expect(on.grants.size).toBe(0);
    expect(on.connection.close).toHaveBeenCalledOnce();
    expect(vi.mocked(openDesktopT3).mock.calls[2]?.[3]).toMatchObject({
      remoteAccessEnabled: false,
    });
    expect(status).toEqual({ profileId: id, remoteAccessEnabled: false, lanBaseUrls: [] });
    expect(await runtime.listMobilePairingGrants(id, generation)).toEqual([]);
  });

  it('refuses to mint an invite when the adapter widens the restricted scope set', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const generation = runtime.getProfileGeneration();
    await runtime.setMobilePairingRemoteAccess(id, generation, true);
    const widened = fakeT3Connection();
    widened.pairing.profileId = id;
    widened.pairing.identityId = descriptor.localOwnerId;
    widened.pairing.createGrant.mockImplementationOnce(async (input) => {
      const grant = {
        id: 'grant-wide',
        credential: 'CREDENTIAL_WIDE_SECRET',
        scopes: [...input.scopes, 'settings:write'],
        profileId: widened.pairing.profileId,
        identityId: widened.pairing.identityId,
        environmentId: widened.pairing.environmentId,
        expiresAt: '2099-01-01T00:00:00.000Z',
      };
      widened.grants.set(grant.id, {
        id: grant.id,
        credential: grant.credential,
        scopes: grant.scopes,
        createdAt: '2026-12-23T12:00:00.000Z',
        expiresAt: grant.expiresAt,
      });
      return grant;
    });
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      widened.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    await expect(runtime.createMobilePairingInvite(id, generation)).rejects.toMatchObject({
      code: 'PAIRING_SCOPE_REJECTED',
    });
    expect(widened.pairing.revokeGrant).toHaveBeenCalledWith('grant-wide');
  });

  it('revokes all unconsumed grants on lock/deactivation', async () => {
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const generation = runtime.getProfileGeneration();
    await runtime.setMobilePairingRemoteAccess(id, generation, true);
    const active = fakeT3Connection();
    active.pairing.profileId = id;
    active.pairing.identityId = descriptor.localOwnerId;
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      active.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    await runtime.createMobilePairingInvite(id, generation);
    expect(active.grants.size).toBe(1);
    await runtime.deactivateProfile();
    expect(active.pairing.dispose).toHaveBeenCalledOnce();
    expect(active.grants.size).toBe(0);
  });

  it('sleeps the owned T3 service only after the memory-saver idle delay and wakes it once', async () => {
    const performance = new DesktopPerformanceSettings(
      path.join(rootDir, 'desktop-performance.json'),
    );
    runtime.configurePerformance(performance);
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const first = sleepableConnection();
    const second = sleepableConnection();
    vi.mocked(openDesktopT3)
      .mockResolvedValueOnce(
        first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      )
      .mockResolvedValueOnce(
        second.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
    vi.useFakeTimers();
    try {
      await runtime.openT3Session(id);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(first.suspend).not.toHaveBeenCalled();

      performance.update({ memoryPolicy: 'memory-saver' });
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
      expect(first.probeActivity).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(first.probeActivity).toHaveBeenCalledOnce();
      expect(first.suspend).toHaveBeenCalledOnce();
      expect(first.pairing.dispose).not.toHaveBeenCalled();
      expect(runtime.getManagedT3Processes()).toEqual([]);

      const [one, two] = await Promise.all([runtime.openT3Session(id), runtime.openT3Session(id)]);
      expect(one).toBe(second.connection);
      expect(two).toBe(second.connection);
      expect(vi.mocked(openDesktopT3)).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the service resident while probes report users or active work', async () => {
    const performance = memorySaverPolicy();
    runtime.configurePerformance(performance);
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    let report: { safe: boolean; reasons: string[] } = {
      safe: false,
      reasons: ['connected-client'],
    };
    const first = sleepableConnection({ probe: async () => report });
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    const logs: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(
          args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '),
        );
      }),
    );
    vi.useFakeTimers();
    try {
      await runtime.openT3Session(id);
      for (const reason of [
        'connected-client',
        'active-run',
        'terminal-active',
        'pending-approval',
        'background-task',
        'mcp-request',
      ]) {
        report = { safe: false, reasons: [reason] };
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        await Promise.resolve();
        expect(first.suspend).not.toHaveBeenCalled();
        expect(logs.some((line) => line.includes(reason))).toBe(true);
      }

      report = { safe: true, reasons: [] };
      let viewsActive = true;
      runtime.setT3ViewPresence(() => viewsActive);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      expect(first.suspend).not.toHaveBeenCalled();
      expect(logs.some((line) => line.includes('views-active'))).toBe(true);

      viewsActive = false;
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      expect(first.suspend).toHaveBeenCalledOnce();
    } finally {
      for (const spy of spies) spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('waits for a stopping service and shares one restart on concurrent wake', async () => {
    const performance = memorySaverPolicy();
    runtime.configurePerformance(performance);
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const stop = Promise.withResolvers<void>();
    const first = sleepableConnection({ suspend: () => stop.promise });
    const second = sleepableConnection();
    vi.mocked(openDesktopT3)
      .mockResolvedValueOnce(
        first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      )
      .mockResolvedValueOnce(
        second.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
    vi.useFakeTimers();
    try {
      await runtime.openT3Session(id);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      expect(first.suspend).toHaveBeenCalledOnce();
      expect(vi.mocked(openDesktopT3)).toHaveBeenCalledTimes(1);

      const wakes = [runtime.openT3Session(id), runtime.openT3Session(id)];
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.mocked(openDesktopT3)).toHaveBeenCalledTimes(1);
      stop.resolve();
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      const [one, two] = await Promise.all(wakes);
      expect(one).toBe(second.connection);
      expect(two).toBe(second.connection);
      expect(vi.mocked(openDesktopT3)).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates the idle timer on Profile switch and lock', async () => {
    const performance = memorySaverPolicy();
    runtime.configurePerformance(performance);
    const firstProfile = await openSeeded('IdentityId_a');
    const first = sleepableConnection();
    vi.mocked(openDesktopT3).mockResolvedValueOnce(
      first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
    );
    vi.useFakeTimers();
    try {
      await runtime.openT3Session(firstProfile.descriptor.profileId);
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      const secondProfile = await openSeeded('IdentityId_b');
      expect(first.pairing.dispose).toHaveBeenCalledOnce();
      expect(first.connection.close).toHaveBeenCalledOnce();
      const second = sleepableConnection();
      vi.mocked(openDesktopT3).mockResolvedValueOnce(
        second.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
      await runtime.openT3Session(secondProfile.descriptor.profileId);

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await Promise.resolve();
      expect(first.suspend).not.toHaveBeenCalled();
      expect(second.suspend).not.toHaveBeenCalled();

      await runtime.deactivateProfile();
      expect(second.pairing.dispose).toHaveBeenCalledOnce();
      expect(second.connection.close).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      await Promise.resolve();
      expect(second.suspend).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed T3 startup after idle sleep', async () => {
    const performance = memorySaverPolicy();
    runtime.configurePerformance(performance);
    const { descriptor } = await openSeeded();
    const id = descriptor.profileId;
    const first = sleepableConnection();
    const third = sleepableConnection();
    vi.mocked(openDesktopT3)
      .mockResolvedValueOnce(
        first.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      )
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(
        third.connection as unknown as Awaited<ReturnType<typeof openDesktopT3>>,
      );
    vi.useFakeTimers();
    try {
      await runtime.openT3Session(id);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      await Promise.resolve();
      expect(first.suspend).toHaveBeenCalledOnce();
      await expect(runtime.openT3Session(id)).rejects.toThrow('offline');
      await expect(runtime.openT3Session(id)).resolves.toBe(third.connection);
      expect(vi.mocked(openDesktopT3)).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
