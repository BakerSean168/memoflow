import { describe, expect, it, vi } from 'vitest';
import type { openDesktopT3, T3ProfileConnection } from '../runtime/t3-profile';
import { T3SessionSupervisor, type T3ActiveProfile } from './t3-session-supervisor';
import { MobilePairingService } from './mobile-pairing-service';

function fixture() {
  let active: T3ActiveProfile | null = {
    descriptor: { profileId: 'test-profile', localOwnerId: 'test-identity' },
    profileResolver: { profileDir: '/isolated-test-profile' },
    db: {},
  } as T3ActiveProfile;
  const close = vi.fn().mockResolvedValue(undefined);
  const disposePairing = vi.fn().mockResolvedValue({ revoked: 1, failed: 0 });
  const connection = {
    httpBaseUrl: 'http://127.0.0.1:12345',
    signal: new AbortController().signal,
    closed: new Promise<void>(() => {}),
    close,
    pairing: { dispose: disposePairing },
  } as unknown as T3ProfileConnection;
  const open = vi.fn<typeof openDesktopT3>().mockResolvedValue(connection);
  const supervisor = new T3SessionSupervisor(
    {
      active: () => active,
      generation: () => 1,
      signingOut: () => false,
      remoteAccessEnabled: () => false,
    },
    open,
  );
  return {
    supervisor,
    open,
    connection,
    close,
    disposePairing,
    deactivate: () => {
      active = null;
    },
    active: () => active!,
  };
}

describe('standalone Profile services', () => {
  it('shares startup and revokes pairing before closing the owned connection', async () => {
    const f = fixture();
    const [first, second] = await Promise.all([
      f.supervisor.openT3Session('test-profile'),
      f.supervisor.openT3Session('test-profile'),
    ]);
    expect(first).toBe(second);
    expect(f.open).toHaveBeenCalledOnce();
    f.disposePairing.mockImplementation(async () => {
      expect(f.close).not.toHaveBeenCalled();
      return { revoked: 1, failed: 0 };
    });
    f.deactivate();
    await f.supervisor.stop();
    expect(f.disposePairing).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.supervisor.getT3ServiceSnapshot().state).toBe('stopped');
  });

  it('retries startup failure and rejects access after Profile ownership changes', async () => {
    const f = fixture();
    f.open.mockRejectedValueOnce(new Error('injected startup failure'));
    await expect(f.supervisor.openT3Session('test-profile')).rejects.toThrow('startup failure');
    await expect(f.supervisor.openT3Session('test-profile')).resolves.toBe(f.connection);
    f.deactivate();
    await expect(f.supervisor.openT3Session('test-profile')).rejects.toThrow('Profile');
    await f.supervisor.stop();
  });

  it('constructs pairing with narrow capabilities and rejects a stale generation before opening T3', async () => {
    const f = fixture();
    const requireActiveProfile = vi.fn((profileId: string, generation: number) => {
      if (profileId !== 'test-profile' || generation !== 1) throw new Error('stale Profile');
      return f.active();
    });
    const pairing = new MobilePairingService(
      {
        requireActiveProfile,
        runExclusive: (work) => work(),
      },
      f.supervisor,
      { get: () => false, set: vi.fn() },
    );
    await expect(pairing.createMobilePairingInvite('test-profile', 2)).rejects.toThrow('stale');
    await expect(pairing.createMobilePairingInvite('test-profile', 1)).rejects.toMatchObject({
      code: 'REMOTE_ACCESS_DISABLED',
    });
    expect(f.open).not.toHaveBeenCalled();
    expect(pairing.getMobilePairingStatus('test-profile', 1)).toEqual({
      profileId: 'test-profile',
      remoteAccessEnabled: false,
      lanBaseUrls: [],
    });
  });
});
