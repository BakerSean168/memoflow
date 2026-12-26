/**
 * Desktop-side binding and lifecycle guard for the T3 mobile pairing adapter.
 *
 * Pairing grants are only manageable while the Profile that opened the T3
 * connection is still the active unlocked Profile, and every grant remains
 * tied to that Profile id, its verified account identity and the T3
 * environmentId. Teardown always delegates to the runtime adapter so pending
 * grants can be revoked even after the Profile is no longer current.
 */
export interface T3MobilePairingGrant {
  readonly id: string;
  readonly credential: string;
  readonly scopes: readonly string[];
  readonly label?: string;
  readonly profileId: string;
  readonly identityId: string;
  readonly environmentId: string;
  readonly expiresAt: string;
}

export interface T3MobilePairingEntry {
  readonly id: string;
  readonly scopes: readonly string[];
  readonly label?: string;
  readonly subject?: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly profileId: string;
  readonly identityId: string;
  readonly environmentId: string;
}

export interface T3MobilePairingDisposeResult {
  readonly revoked: number;
  readonly failed: number;
}

export interface T3MobileClientSessionMetadata {
  readonly label?: string;
  readonly ipAddress?: string;
  readonly userAgent?: string;
  readonly deviceType?: string;
  readonly os?: string;
  readonly browser?: string;
}

export interface T3MobileClientSession {
  readonly sessionId: string;
  readonly subject: string;
  readonly method: string;
  readonly scopes: readonly string[];
  readonly client: T3MobileClientSessionMetadata;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly lastConnectedAt: string | null;
  readonly connected: boolean;
  readonly current: boolean;
  readonly isBrowserSession: boolean;
  readonly isRemoteBrowserSession: boolean;
  readonly profileId: string;
  readonly identityId: string;
  readonly environmentId: string;
}

export interface T3MobilePairingCapability {
  readonly profileId: string;
  readonly identityId: string;
  readonly environmentId: string;
  createGrant(input: { scopes: readonly string[]; label?: string }): Promise<T3MobilePairingGrant>;
  listGrants(): Promise<readonly T3MobilePairingEntry[]>;
  listClientSessions?(): Promise<readonly T3MobileClientSession[]>;
  revokeGrant(id: string): Promise<boolean>;
  revokeClientSession?(sessionId: string): Promise<boolean>;
  revokeRemoteBrowserSessions?(): Promise<T3MobilePairingDisposeResult>;
  /** Fixed-purpose revoke of the phone's own exchanged client session. */
  revokeSelf?(accessToken: string): Promise<boolean>;
  dispose(): Promise<T3MobilePairingDisposeResult>;
}

export interface T3MobilePairingBinding {
  readonly profileId: string;
  readonly identityId: string;
  readonly isCurrent: () => boolean;
}

export interface T3MobilePairingConnection {
  readonly environmentId: string;
  readonly signal: AbortSignal;
  pairing?: T3MobilePairingCapability;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`T3 mobile pairing binding requires ${field}`);
  }
  return value;
}

export function createT3MobilePairingBinding(input: {
  profileId: string;
  identityId: string;
  isCurrent: () => boolean;
}): T3MobilePairingBinding {
  if (!input || typeof input !== 'object') throw new Error('T3 mobile pairing binding is required');
  if (typeof input.isCurrent !== 'function') {
    throw new Error('T3 mobile pairing binding requires isCurrent');
  }
  return Object.freeze({
    profileId: requireNonEmpty(input.profileId, 'profileId'),
    identityId: requireNonEmpty(input.identityId, 'identityId'),
    isCurrent: input.isCurrent,
  });
}

/**
 * Derives the guarded pairing capability on a T3ProfileConnection. Without a
 * runtime pairing capability (the default until pairing is opened) the
 * connection is returned unchanged.
 */
export function bindT3MobilePairing<T extends T3MobilePairingConnection>(
  connection: T,
  binding: T3MobilePairingBinding,
): T {
  const raw = connection.pairing;
  if (!raw) return connection;
  if (
    raw.profileId !== binding.profileId ||
    raw.identityId !== binding.identityId ||
    raw.environmentId !== connection.environmentId
  ) {
    throw new Error('T3 mobile pairing binding does not match the active Profile');
  }

  const assertUnlocked = () => {
    let current = false;
    try {
      current = binding.isCurrent() === true;
    } catch {
      current = false;
    }
    if (!current || connection.signal.aborted) {
      throw new Error(
        'PROFILE_UNAVAILABLE: T3 mobile pairing requires the current unlocked Profile',
      );
    }
  };

  const guarded: T3MobilePairingCapability = Object.freeze({
    profileId: raw.profileId,
    identityId: raw.identityId,
    environmentId: raw.environmentId,
    async createGrant(input: { scopes: readonly string[]; label?: string }) {
      assertUnlocked();
      return raw.createGrant(input);
    },
    async listGrants() {
      assertUnlocked();
      return raw.listGrants();
    },
    async listClientSessions() {
      assertUnlocked();
      if (typeof raw.listClientSessions !== 'function') {
        throw new Error('T3 mobile pairing listClientSessions is unavailable');
      }
      return raw.listClientSessions();
    },
    async revokeGrant(id: string) {
      assertUnlocked();
      return raw.revokeGrant(id);
    },
    async revokeClientSession(sessionId: string) {
      assertUnlocked();
      if (typeof raw.revokeClientSession !== 'function') {
        throw new Error('T3 mobile pairing revokeClientSession is unavailable');
      }
      return raw.revokeClientSession(sessionId);
    },
    async revokeRemoteBrowserSessions() {
      assertUnlocked();
      if (typeof raw.revokeRemoteBrowserSessions !== 'function') {
        throw new Error('T3 mobile pairing revokeRemoteBrowserSessions is unavailable');
      }
      return raw.revokeRemoteBrowserSessions();
    },
    async revokeSelf(accessToken: string) {
      assertUnlocked();
      if (typeof raw.revokeSelf !== 'function') {
        throw new Error('T3 mobile pairing revokeSelf is unavailable');
      }
      return raw.revokeSelf(accessToken);
    },
    async dispose() {
      return raw.dispose();
    },
  });
  Object.defineProperty(connection, 'pairing', {
    value: guarded,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  return connection;
}
