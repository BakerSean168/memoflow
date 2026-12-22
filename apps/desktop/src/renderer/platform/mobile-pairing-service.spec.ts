import { describe, expect, it, vi } from 'vitest';
import { MobilePairingChannels } from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { createMobilePairingService } from './mobile-pairing-service';

const status = {
  profileId: 'profile-a',
  remoteAccessEnabled: true,
  lanBaseUrls: ['http://192.168.1.20:4001'],
};

const invite = {
  code: 'MFPAIR1:pairing-code',
  qrUri: 'memoflow://pair?code=MFPAIR1%3Apairing-code',
  baseUrl: 'http://192.168.1.20:4001',
  expiresAt: '2026-12-23T12:10:05.000Z',
};

const grant = {
  id: 'grant-1',
  scopes: ['orchestration:read'],
  label: 'Phone',
  createdAt: '2026-12-23T12:00:00.000Z',
  expiresAt: '2026-12-23T12:10:00.000Z',
  profileId: 'profile-a',
  identityId: 'identity-a',
  environmentId: 'environment-a',
};

function harness() {
  return {
    invoke: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
  };
}

describe('desktop mobile pairing renderer adapter', () => {
  it('invokes every channel with the contract payload and validates responses', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(ok(status))
      .mockResolvedValueOnce(ok(status))
      .mockResolvedValueOnce(ok(invite))
      .mockResolvedValueOnce(ok([grant]))
      .mockResolvedValueOnce(ok({ revoked: true }))
      .mockResolvedValueOnce(ok({ revoked: 1, failed: 0 }));
    const service = createMobilePairingService(
      { invoke } as IResultIpcClient,
      harness() as unknown as ElectronBridge,
    );

    expect(await service.getStatus('profile-a')).toEqual(ok(status));
    expect(await service.setRemoteAccess('profile-a', true)).toEqual(ok(status));
    expect(await service.createInvite('profile-a')).toEqual(ok(invite));
    expect(await service.listGrants('profile-a')).toEqual(ok([grant]));
    expect(await service.revokeGrant('profile-a', 'grant-1')).toEqual(ok({ revoked: true }));
    expect(await service.revokeAll('profile-a')).toEqual(ok({ revoked: 1, failed: 0 }));

    expect(invoke.mock.calls).toEqual([
      [MobilePairingChannels.GET_STATUS, { profileId: 'profile-a' }],
      [MobilePairingChannels.SET_REMOTE_ACCESS, { profileId: 'profile-a', enabled: true }],
      [MobilePairingChannels.CREATE_INVITE, { profileId: 'profile-a' }],
      [MobilePairingChannels.LIST_GRANTS, { profileId: 'profile-a' }],
      [MobilePairingChannels.REVOKE_GRANT, { profileId: 'profile-a', grantId: 'grant-1' }],
      [MobilePairingChannels.REVOKE_ALL, { profileId: 'profile-a' }],
    ]);
  });

  it('passes failures through and rejects malformed responses', async () => {
    const failure = fail({ code: 'PROFILE_UNAVAILABLE', message: '当前账户不可用' });
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok('not-an-array'))
      .mockResolvedValueOnce(ok([{ id: 'grant-1' }]))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({}));
    const service = createMobilePairingService(
      { invoke } as IResultIpcClient,
      harness() as unknown as ElectronBridge,
    );

    expect(await service.getStatus('profile-a')).toEqual(failure);
    expect((await service.setRemoteAccess('profile-a', false)).ok).toBe(false);
    expect((await service.createInvite('profile-a')).ok).toBe(false);
    expect((await service.listGrants('profile-a')).ok).toBe(false);
    expect((await service.listGrants('profile-a')).ok).toBe(false);
    expect((await service.revokeGrant('profile-a', 'grant-1')).ok).toBe(false);
    expect((await service.revokeAll('profile-a')).ok).toBe(false);
  });

  it('delivers validated CHANGED statuses and unsubscribes with off', () => {
    const bridge = harness();
    const service = createMobilePairingService(
      { invoke: vi.fn() } as IResultIpcClient,
      bridge as unknown as ElectronBridge,
    );
    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    const handler = bridge.on.mock.calls[0]![1] as (...args: unknown[]) => void;

    handler({});
    handler(status);
    expect(listener).toHaveBeenCalledExactlyOnceWith(status);

    unsubscribe();
    handler(status);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bridge.off).toHaveBeenCalledWith(MobilePairingChannels.CHANGED, handler);
  });
});
