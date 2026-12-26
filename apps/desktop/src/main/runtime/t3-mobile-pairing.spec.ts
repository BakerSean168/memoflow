import { describe, expect, it, vi } from 'vitest';
import {
  bindT3MobilePairing,
  createT3MobilePairingBinding,
  type T3MobileClientSession,
  type T3MobilePairingCapability,
  type T3MobilePairingEntry,
  type T3MobilePairingGrant,
} from './t3-mobile-pairing';

function createRawPairing(overrides: Partial<T3MobilePairingCapability> = {}) {
  const grants = new Map<string, { credential: string; scopes: readonly string[] }>();
  let sequence = 0;
  const raw: T3MobilePairingCapability = {
    profileId: 'profile-a',
    identityId: 'identity-a',
    environmentId: 'environment-a',
    async createGrant(input): Promise<T3MobilePairingGrant> {
      sequence += 1;
      const id = `grant-${sequence}`;
      const grant = {
        id,
        credential: `CREDENTIAL${sequence}`,
        scopes: [...input.scopes],
        ...(input.label ? { label: input.label } : {}),
        profileId: raw.profileId,
        identityId: raw.identityId,
        environmentId: raw.environmentId,
        expiresAt: '2026-12-23T12:05:00.000Z',
      };
      grants.set(id, { credential: grant.credential, scopes: grant.scopes });
      return grant;
    },
    async listGrants(): Promise<readonly T3MobilePairingEntry[]> {
      return [...grants.entries()].map(([id, grant]) => ({
        id,
        scopes: grant.scopes,
        createdAt: '2026-12-23T12:00:00.000Z',
        expiresAt: '2026-12-23T12:05:00.000Z',
        profileId: raw.profileId,
        identityId: raw.identityId,
        environmentId: raw.environmentId,
      }));
    },
    async revokeGrant(id) {
      return grants.delete(id);
    },
    async dispose() {
      const revoked = grants.size;
      grants.clear();
      return { revoked, failed: 0 };
    },
    ...overrides,
  };
  return { raw, grants };
}

const openSignal = () => new AbortController().signal;

describe('T3 mobile pairing binding', () => {
  it('validates the profile, account identity and current-profile guard', () => {
    expect(() =>
      createT3MobilePairingBinding({ profileId: '', identityId: 'i', isCurrent: () => true }),
    ).toThrow();
    expect(() =>
      createT3MobilePairingBinding({ profileId: 'p', identityId: ' ', isCurrent: () => true }),
    ).toThrow();
    expect(() =>
      createT3MobilePairingBinding({
        profileId: 'p',
        identityId: 'i',
        isCurrent: null as unknown as () => boolean,
      }),
    ).toThrow();
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => true,
    });
    expect(binding.profileId).toBe('profile-a');
    expect(binding.identityId).toBe('identity-a');
  });

  it('keeps pairing optional when the desktop has not opened a remote pairing capability', () => {
    const connection = { environmentId: 'environment-a', signal: openSignal() };
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => true,
    });
    expect(bindT3MobilePairing(connection, binding)).toBe(connection);
    expect(connection.pairing).toBeUndefined();
  });

  it('rejects a capability bound to another profile, identity or T3 environment', () => {
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => true,
    });
    const wrongEnvironment = {
      environmentId: 'environment-b',
      signal: openSignal(),
      pairing: createRawPairing().raw,
    };
    expect(() => bindT3MobilePairing(wrongEnvironment, binding)).toThrow(/does not match/);
    const wrongProfile = {
      environmentId: 'environment-a',
      signal: openSignal(),
      pairing: createRawPairing({ profileId: 'profile-b' }).raw,
    };
    expect(() => bindT3MobilePairing(wrongProfile, binding)).toThrow(/does not match/);
    const wrongIdentity = {
      environmentId: 'environment-a',
      signal: openSignal(),
      pairing: createRawPairing({ identityId: 'identity-b' }).raw,
    };
    expect(() => bindT3MobilePairing(wrongIdentity, binding)).toThrow(/does not match/);
  });

  it('rejects grant management for a locked Profile or aborted connection', async () => {
    const { raw } = createRawPairing();
    const create = vi.spyOn(raw, 'createGrant');
    const list = vi.spyOn(raw, 'listGrants');
    const revoke = vi.spyOn(raw, 'revokeGrant');
    const controller = new AbortController();
    let unlocked = false;
    const connection = {
      environmentId: 'environment-a',
      signal: controller.signal,
      pairing: raw,
    };
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => unlocked && !controller.signal.aborted,
    });
    bindT3MobilePairing(connection, binding);
    const pairing = connection.pairing!;

    await expect(pairing.createGrant({ scopes: ['orchestration:read'] })).rejects.toThrow(
      /current unlocked Profile/,
    );
    await expect(pairing.listGrants()).rejects.toThrow(/current unlocked Profile/);
    await expect(pairing.revokeGrant('grant-1')).rejects.toThrow(/current unlocked Profile/);
    expect(create).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();

    unlocked = true;
    const created = await pairing.createGrant({ scopes: ['orchestration:read'] });
    expect(created.profileId).toBe('profile-a');
    controller.abort();
    await expect(pairing.createGrant({ scopes: ['orchestration:read'] })).rejects.toThrow(
      /current unlocked Profile/,
    );
    await expect(pairing.dispose()).resolves.toEqual({ revoked: 1, failed: 0 });
  });

  it('only delegates fixed-purpose revokeSelf while the Profile is unlocked', async () => {
    const { raw } = createRawPairing();
    let unlocked = true;
    const revokeSelf = vi.fn(async (token: string) => token === 'phone-token');
    const connection = {
      environmentId: 'environment-a',
      signal: openSignal(),
      pairing: { ...raw, revokeSelf },
    };
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => unlocked,
    });
    bindT3MobilePairing(connection, binding);
    await expect(connection.pairing!.revokeSelf!('phone-token')).resolves.toBe(true);
    expect(revokeSelf).toHaveBeenCalledWith('phone-token');
    unlocked = false;
    await expect(connection.pairing!.revokeSelf!('phone-token')).rejects.toThrow(
      /current unlocked Profile/,
    );
    expect(revokeSelf).toHaveBeenCalledTimes(1);
  });

  it('guards client session listing and revocation behind the active unlocked Profile', async () => {
    const { raw } = createRawPairing();
    let unlocked = true;
    const remoteSession: T3MobileClientSession = {
      sessionId: 'session-remote-1',
      subject: 'one-time-token',
      method: 'browser-session-cookie',
      scopes: ['orchestration:read', 'orchestration:operate'],
      client: { label: 'Phone', deviceType: 'mobile' },
      issuedAt: '2026-12-26T06:00:00.000Z',
      expiresAt: '2027-01-25T06:00:00.000Z',
      lastConnectedAt: '2026-12-26T06:05:00.000Z',
      connected: true,
      current: false,
      isBrowserSession: true,
      isRemoteBrowserSession: true,
      profileId: 'profile-a',
      identityId: 'identity-a',
      environmentId: 'environment-a',
    };
    const listClientSessions = vi.fn(async () => [remoteSession]);
    const revokeClientSession = vi.fn(
      async (sessionId: string) => sessionId === 'session-remote-1',
    );
    const revokeRemoteBrowserSessions = vi.fn(async () => ({ revoked: 1, failed: 0 }));
    const connection = {
      environmentId: 'environment-a',
      signal: openSignal(),
      pairing: {
        ...raw,
        listClientSessions,
        revokeClientSession,
        revokeRemoteBrowserSessions,
      },
    };
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => unlocked,
    });
    bindT3MobilePairing(connection, binding);

    await expect(connection.pairing!.listClientSessions!()).resolves.toEqual([remoteSession]);
    await expect(connection.pairing!.revokeClientSession!('session-remote-1')).resolves.toBe(true);
    await expect(connection.pairing!.revokeRemoteBrowserSessions!()).resolves.toEqual({
      revoked: 1,
      failed: 0,
    });

    unlocked = false;
    await expect(connection.pairing!.listClientSessions!()).rejects.toThrow(
      /current unlocked Profile/,
    );
    await expect(connection.pairing!.revokeClientSession!('session-remote-1')).rejects.toThrow(
      /current unlocked Profile/,
    );
    await expect(connection.pairing!.revokeRemoteBrowserSessions!()).rejects.toThrow(
      /current unlocked Profile/,
    );
    expect(listClientSessions).toHaveBeenCalledTimes(1);
    expect(revokeClientSession).toHaveBeenCalledTimes(1);
    expect(revokeRemoteBrowserSessions).toHaveBeenCalledTimes(1);
  });

  it('rejects the old capability after an account switch and revokes its outstanding grant', async () => {
    const { raw, grants } = createRawPairing();
    let currentProfile = 'profile-a';
    let currentIdentity = 'identity-a';
    const connection = {
      environmentId: 'environment-a',
      signal: openSignal(),
      pairing: raw,
    };
    const binding = createT3MobilePairingBinding({
      profileId: 'profile-a',
      identityId: 'identity-a',
      isCurrent: () => currentProfile === 'profile-a' && currentIdentity === 'identity-a',
    });
    bindT3MobilePairing(connection, binding);
    const pairing = connection.pairing!;
    const grant = await pairing.createGrant({ scopes: ['orchestration:read'], label: 'phone' });
    expect(grants.has(grant.id)).toBe(true);

    currentProfile = 'profile-b';
    currentIdentity = 'identity-b';
    await expect(pairing.listGrants()).rejects.toThrow(/current unlocked Profile/);
    await expect(pairing.createGrant({ scopes: ['orchestration:read'] })).rejects.toThrow(
      /current unlocked Profile/,
    );
    await expect(pairing.revokeGrant('grant-1')).rejects.toThrow(/current unlocked Profile/);
    expect(grants.has(grant.id)).toBe(true);

    await expect(pairing.dispose()).resolves.toEqual({ revoked: 1, failed: 0 });
    expect(grants.has(grant.id)).toBe(false);
    expect(raw.profileId).toBe('profile-a');
  });
});
