import { createApp, effectScope, nextTick, ref } from 'vue';
import { flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudAvatarScope } from '@memoflow/account-contracts';
import type { AccountClientPort } from '@memoflow/account-client';
import { fail, ok } from '@memoflow/transport-contracts/result';
import {
  ACCOUNT_AVATAR_STORE_KEY,
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  DESKTOP_BRIDGE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  LOGOUT_HANDLER_KEY,
  PROFILE_EDITOR_INTENT_KEY,
} from '@account-ui-test-host/di/keys';
import { bindAccountUiHost, type AccountUiHost } from '../../account-ui-host';
import { useAccountStore } from '../stores/account-store';
import { useAccountAvatar } from './useAccountAvatar';
import type { CloudAvatarSyncState, CloudAvatarSyncStateStore } from './cloud-avatar-sync';
import { toast } from 'vue-sonner';

vi.mock('vue-sonner', () => ({
  toast: { info: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

vi.mock('./avatar-image', () => ({
  processAvatarFile: vi.fn(
    async () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
  ),
}));

const SYNC_STORE_KEY = 'cloud-1';
const SCOPE = { accountKey: SYNC_STORE_KEY, profileId: null };

function createSyncStateStore(): CloudAvatarSyncStateStore & {
  values: Map<string, CloudAvatarSyncState>;
} {
  const values = new Map<string, CloudAvatarSyncState>();
  return {
    values,
    read: vi.fn(async ({ accountKey }: CloudAvatarScope) => values.get(accountKey) ?? null),
    write: vi.fn(async ({ accountKey }: CloudAvatarScope, state: CloudAvatarSyncState) => {
      values.set(accountKey, state);
    }),
  };
}

function createService() {
  return {
    getMyProfile: vi.fn(),
    updateMyProfile: vi.fn(),
    closeAccount: vi.fn(),
    getMyAvatarMeta: vi.fn(),
    downloadMyAvatar: vi.fn(),
    uploadMyAvatar: vi.fn(),
  } as unknown as AccountClientPort;
}

function mountAvatar(
  service: AccountClientPort,
  store: { load: unknown; save: unknown },
  syncStateStore: CloudAvatarSyncStateStore = createSyncStateStore(),
) {
  let avatar!: ReturnType<typeof useAccountAvatar>;
  const snapshot = ref<{ profile: { profileId: string; cloudAccountId: string } } | null>(null);
  const pinia = createPinia();
  setActivePinia(pinia);
  useAccountStore().setCurrentAccount({
    id: 'cloud-1',
    status: 'Active',
    profile: {
      nickname: 'Cloud User',
      realName: null,
      avatarUrl: null,
      bio: null,
      gender: 'PreferNotToSay',
      birthday: null,
    },
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
  });
  bindAccountUiHost({
    ACCOUNT_SERVICE_KEY,
    AUTH_SERVICE_KEY,
    EXTERNAL_AGENT_SERVICE_KEY,
    DESKTOP_ACCESS_SNAPSHOT_KEY,
    DESKTOP_BRIDGE_KEY,
    ACCOUNT_AVATAR_STORE_KEY,
    CLOUD_AVATAR_SYNC_STORE_KEY,
    PROFILE_EDITOR_INTENT_KEY,
    LOGOUT_HANDLER_KEY,
    components: {},
  } as unknown as AccountUiHost);

  const app = createApp({ render: () => null });
  app.use(pinia);
  app.provide(ACCOUNT_SERVICE_KEY as symbol, service);
  app.provide(ACCOUNT_AVATAR_STORE_KEY as symbol, store);
  app.provide(CLOUD_AVATAR_SYNC_STORE_KEY as symbol, syncStateStore);
  app.provide(DESKTOP_ACCESS_SNAPSHOT_KEY as symbol, snapshot);
  const scope = effectScope();
  scope.run(() => {
    avatar = app.runWithContext(() => useAccountAvatar());
  });
  return { avatar, snapshot, stop: () => scope.stop() };
}

async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

beforeEach(() => {
  setActivePinia(createPinia());
  useAccountStore().setCurrentAccount({
    id: 'cloud-1',
    status: 'Active',
    profile: {
      nickname: 'Cloud User',
      realName: null,
      avatarUrl: null,
      bio: null,
      gender: 'PreferNotToSay',
      birthday: null,
    },
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
  });
});

describe('useAccountAvatar cloud sync (Issue #859)', () => {
  it('pulls a newer cloud avatar onto a fresh device and caches it locally', async () => {
    const service = createService();
    let cached: string | null = null;
    const store = {
      load: vi.fn(async () => cached),
      save: vi.fn(async () => {
        cached = 'data:image/png;base64,bmV3';
        return cached;
      }),
    };
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: 5_000 }));
    vi.mocked(service.downloadMyAvatar).mockResolvedValue(
      ok({ dataUrl: 'data:image/png;base64,AQID', updatedAt: 5_000 }),
    );

    const sync = createSyncStateStore();
    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();

    expect(service.downloadMyAvatar).toHaveBeenCalledOnce();
    expect(store.save).toHaveBeenCalledWith('cloud-1', expect.any(Blob));
    expect(avatar.avatarUrl.value).toBe('data:image/png;base64,bmV3');
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: 5_000,
      pending: false,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    stop();
  });

  it('does not re-download when the local sync timestamp is current', async () => {
    const service = createService();
    const store = {
      load: vi.fn(async () => 'data:image/png;base64,bG9jYWw='),
      save: vi.fn(),
    };
    const sync = createSyncStateStore();
    sync.values.set(SYNC_STORE_KEY, {
      lastSyncedAt: 5_000,
      pending: false,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: 5_000 }));

    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();

    expect(service.downloadMyAvatar).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(avatar.avatarUrl.value).toBe('data:image/png;base64,bG9jYWw=');
    stop();
  });

  it('uploads after a local save and records the server timestamp', async () => {
    const service = createService();
    let cached: string | null = null;
    const store = {
      load: vi.fn(async () => cached),
      save: vi.fn(async () => {
        cached = 'data:image/png;base64,bmV3';
        return cached;
      }),
    };
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: null }));
    vi.mocked(service.uploadMyAvatar).mockResolvedValue(ok({ updatedAt: 9_000 }));

    const sync = createSyncStateStore();
    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();
    await avatar.upload(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await settle();

    expect(service.uploadMyAvatar).toHaveBeenCalledWith(SCOPE, {
      dataUrl: 'data:image/png;base64,bmV3',
    });
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: 9_000,
      pending: false,
      pendingRevision: 1,
      lastAlignedAt: null,
    });
    stop();
  });

  it('does not let the first upload receipt eat a second edit (audit 05)', async () => {
    const service = createService();
    let cached: string | null = null;
    let saves = 0;
    const store = {
      load: vi.fn(async () => cached),
      save: vi.fn(async () => {
        saves += 1;
        cached = `data:image/png;base64,edit-${saves}`;
        return cached;
      }),
    };
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: null }));
    let resolveFirst!: (value: ReturnType<typeof ok<{ updatedAt: number }>>) => void;
    vi.mocked(service.uploadMyAvatar)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue(ok({ updatedAt: 9_500 }));

    const sync = createSyncStateStore();
    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();
    await avatar.upload(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await settle();
    expect(service.uploadMyAvatar).toHaveBeenCalledTimes(1);

    // Second edit lands while the first upload is still in flight.
    await avatar.upload(new Blob([new Uint8Array([2])], { type: 'image/png' }));
    await settle();
    resolveFirst(ok({ updatedAt: 9_000 }));
    await settle();

    expect(service.uploadMyAvatar).toHaveBeenCalledTimes(2);
    expect(service.uploadMyAvatar).toHaveBeenLastCalledWith(SCOPE, {
      dataUrl: 'data:image/png;base64,edit-2',
    });
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: 9_500,
      pending: false,
      pendingRevision: 2,
      lastAlignedAt: null,
    });
    stop();
  });

  it('keeps the local avatar and marks a pending retry when upload fails', async () => {
    const service = createService();
    let cached: string | null = null;
    const store = {
      load: vi.fn(async () => cached),
      save: vi.fn(async () => {
        cached = 'data:image/png;base64,bmV3';
        return cached;
      }),
    };
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: null }));
    vi.mocked(service.uploadMyAvatar).mockResolvedValue(
      fail({ code: 'SERVICE_UNAVAILABLE', message: 'offline' }),
    );

    const sync = createSyncStateStore();
    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();
    const url = await avatar.upload(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    await settle();

    expect(url).toBe('data:image/png;base64,bmV3');
    expect(avatar.localUrl.value).toBe('data:image/png;base64,bmV3');
    expect(avatar.cloudSyncFailed.value).toBe(1);
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: null,
      pending: true,
      pendingRevision: 1,
      lastAlignedAt: null,
    });
    stop();
  });

  it('retries a pending upload on the next entry instead of pulling the cloud copy', async () => {
    const service = createService();
    const store = {
      load: vi.fn(async () => 'data:image/png;base64,bG9jYWw='),
      save: vi.fn(),
    };
    const sync = createSyncStateStore();
    sync.values.set(SYNC_STORE_KEY, {
      lastSyncedAt: null,
      pending: true,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: 8_000 }));
    vi.mocked(service.uploadMyAvatar).mockResolvedValue(ok({ updatedAt: 8_100 }));

    const { stop } = mountAvatar(service, store, sync);
    await settle();

    expect(service.uploadMyAvatar).toHaveBeenCalledWith(SCOPE, {
      dataUrl: 'data:image/png;base64,bG9jYWw=',
    });
    expect(service.downloadMyAvatar).not.toHaveBeenCalled();
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: 8_100,
      pending: false,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    stop();
  });

  it('pushes pending bytes without a metadata request and reports an offline attempt once', async () => {
    const service = createService();
    const store = { load: vi.fn(async () => 'local'), save: vi.fn() };
    const sync = createSyncStateStore();
    sync.values.set(SYNC_STORE_KEY, {
      lastSyncedAt: 100,
      pending: true,
      pendingRevision: 3,
      lastAlignedAt: null,
    });
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(
      fail({ code: 'SERVICE_UNAVAILABLE', message: 'offline' }),
    );
    vi.mocked(service.uploadMyAvatar).mockRejectedValue(new Error('offline'));
    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();
    expect(service.getMyAvatarMeta).not.toHaveBeenCalled();
    expect(service.uploadMyAvatar).toHaveBeenCalledOnce();
    expect(avatar.cloudSyncFailed.value).toBe(1);
    expect(avatar.cloudSyncPending.value).toBe(true);
    expect(sync.values.get(SYNC_STORE_KEY)?.pendingRevision).toBe(3);
    stop();
  });

  it('discards a late pull and refreshes the next profile without waiting for the previous one', async () => {
    const service = createService();
    const store = { load: vi.fn(async (key: string) => key), save: vi.fn() };
    const sync = createSyncStateStore();
    const delayed =
      Promise.withResolvers<Awaited<ReturnType<AccountClientPort['downloadMyAvatar']>>>();
    vi.mocked(service.getMyAvatarMeta)
      .mockResolvedValueOnce(ok({ updatedAt: 200 }))
      .mockResolvedValue(ok({ updatedAt: null }));
    vi.mocked(service.downloadMyAvatar).mockReturnValue(delayed.promise);
    const { avatar, snapshot, stop } = mountAvatar(service, store, sync);
    await settle();
    expect(service.downloadMyAvatar).toHaveBeenCalledOnce();
    snapshot.value = { profile: { profileId: 'profile-2', cloudAccountId: 'cloud-2' } };
    await settle();
    expect(service.getMyAvatarMeta).toHaveBeenCalledTimes(2);
    delayed.resolve(ok({ updatedAt: 200, dataUrl: 'data:image/png;base64,AQID' }));
    await settle();
    expect(store.save).not.toHaveBeenCalled();
    expect(sync.write).not.toHaveBeenCalled();
    expect(avatar.localUrl.value).toBe('profile-2');
    stop();
  });

  it('ignores an upload receipt after switching profiles even for the same cloud account', async () => {
    const service = createService();
    const store = { load: vi.fn(async (key: string) => key), save: vi.fn() };
    const sync = createSyncStateStore();
    const delayed =
      Promise.withResolvers<Awaited<ReturnType<AccountClientPort['uploadMyAvatar']>>>();
    sync.values.set(SYNC_STORE_KEY, {
      lastSyncedAt: null,
      pending: true,
      pendingRevision: 1,
      lastAlignedAt: null,
    });
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: null }));
    vi.mocked(service.uploadMyAvatar).mockReturnValue(delayed.promise);
    const { avatar, snapshot, stop } = mountAvatar(service, store, sync);
    await settle();
    expect(service.uploadMyAvatar).toHaveBeenCalledOnce();
    sync.values.clear();
    snapshot.value = { profile: { profileId: 'profile-2', cloudAccountId: 'cloud-1' } };
    await settle();
    delayed.resolve(ok({ updatedAt: 300 }));
    await settle();
    expect(sync.write).not.toHaveBeenCalled();
    expect(avatar.localUrl.value).toBe('profile-2');
    expect(avatar.cloudSyncPending.value).toBe(false);
    stop();
  });

  it('does not save an image prepared for a profile that has already switched', async () => {
    const service = createService();
    const store = { load: vi.fn(async (key: string) => key), save: vi.fn() };
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: null }));
    const { avatar, snapshot, stop } = mountAvatar(service, store);
    await settle();
    const upload = avatar.upload(new Blob(['test']));
    snapshot.value = { profile: { profileId: 'profile-2', cloudAccountId: 'cloud-2' } };
    await expect(upload).resolves.toBeNull();
    await settle();
    expect(store.save).not.toHaveBeenCalled();
    expect(service.uploadMyAvatar).not.toHaveBeenCalled();
    expect(avatar.localUrl.value).toBe('profile-2');
    stop();
  });

  it('records and surfaces a one-time notice when a newer cloud avatar replaces a known local copy', async () => {
    const service = createService();
    let cached: string | null = 'data:image/png;base64,b2xk';
    const store = {
      load: vi.fn(async () => cached),
      save: vi.fn(async () => {
        cached = 'data:image/png;base64,bmV3';
        return cached;
      }),
    };
    const sync = createSyncStateStore();
    sync.values.set(SYNC_STORE_KEY, {
      lastSyncedAt: 5_000,
      pending: false,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: 9_000 }));
    vi.mocked(service.downloadMyAvatar).mockResolvedValue(
      ok({ dataUrl: 'data:image/png;base64,AQID', updatedAt: 9_000 }),
    );
    vi.mocked(toast.info).mockClear();

    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();

    expect(avatar.cloudAlignedAt.value).toEqual(expect.any(Number));
    expect(avatar.avatarUrl.value).toBe('data:image/png;base64,bmV3');
    expect(toast.info).toHaveBeenCalledOnce();
    await expect(sync.read(SCOPE)).resolves.toMatchObject({
      lastSyncedAt: 9_000,
      pending: false,
      lastAlignedAt: expect.any(Number),
    });

    await avatar.dismissCloudAlignment();
    expect(avatar.cloudAlignedAt.value).toBeNull();
    await expect(sync.read(SCOPE)).resolves.toMatchObject({ lastAlignedAt: null });
    stop();
  });

  it('does not claim an overwrite on the first cloud pull of a fresh device', async () => {
    const service = createService();
    const store = {
      load: vi.fn(async () => null),
      save: vi.fn(async () => 'data:image/png;base64,bmV3'),
    };
    const sync = createSyncStateStore();
    vi.mocked(service.getMyAvatarMeta).mockResolvedValue(ok({ updatedAt: 9_000 }));
    vi.mocked(service.downloadMyAvatar).mockResolvedValue(
      ok({ dataUrl: 'data:image/png;base64,AQID', updatedAt: 9_000 }),
    );
    vi.mocked(toast.info).mockClear();

    const { avatar, stop } = mountAvatar(service, store, sync);
    await settle();

    expect(avatar.cloudAlignedAt.value).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
    await expect(sync.read(SCOPE)).resolves.toEqual({
      lastSyncedAt: 9_000,
      pending: false,
      pendingRevision: 0,
      lastAlignedAt: null,
    });
    stop();
  });
});
