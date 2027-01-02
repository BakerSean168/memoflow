import type { T3ProfileConnection } from '../runtime/t3-profile';
import { networkInterfaces } from 'node:os';
import {
  createMobilePairingQrUri,
  encodeMobilePairingInvite,
  type MobilePairingGrantDTO,
  type MobilePairingInviteDTO,
  type MobilePairingInvitePayload,
  type MobilePairingRevokeAllResultDTO,
  type MobilePairingStatusDTO,
} from '@memoflow/desktop-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import { buildLanCandidateUrls } from '../runtime/t3-lan-addresses';
import { MobilePairingPreference } from './mobile-pairing-preference';
import { T3SessionSupervisor, type T3ActiveProfile } from './t3-session-supervisor';
export interface MobilePairingHost {
  requireActiveProfile(profileId: string, generation: number): Pick<T3ActiveProfile, 'descriptor'>;
  runExclusive<T>(work: () => Promise<T>): Promise<T>;
}
/**
 * Restricted scope set for mobile pairing (#1690 B2-a1, C-a-3a).
 * New pairings receive exactly read + operate. Legacy read-only records are not
 * upgraded; route gates narrow `orchestration:operate` to the mobile relay
 * whitelist. Never the full T3 standard client scope set.
 */
export const MOBILE_PAIRING_RESTRICTED_SCOPES = Object.freeze([
  'orchestration:read',
  'orchestration:operate',
] as const);

function hasExactMobilePairingScopes(scopes: readonly string[]): boolean {
  return (
    scopes.length === MOBILE_PAIRING_RESTRICTED_SCOPES.length &&
    MOBILE_PAIRING_RESTRICTED_SCOPES.every((scope) => scopes.includes(scope))
  );
}

export class MobilePairingService {
  constructor(
    private readonly host: MobilePairingHost,
    private readonly sessions: T3SessionSupervisor,
    private readonly mobilePairingPreference: Pick<MobilePairingPreference, 'get' | 'set'>,
  ) {}
  private lanBaseUrlsForConnection(connection?: T3ProfileConnection): string[] {
    if (!connection) return [];
    try {
      // C-a-3a: when the mobile relay owns the LAN listener, phones must use
      // the relay port, never the loopback upstream T3 port.
      const url = new URL(connection.relayBaseUrl ?? connection.httpBaseUrl);
      const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
      return buildLanCandidateUrls(port, networkInterfaces());
    } catch {
      return [];
    }
  }

  private buildMobilePairingStatus(
    active: Pick<T3ActiveProfile, 'descriptor'>,
    enabled: boolean,
  ): MobilePairingStatusDTO {
    return {
      profileId: active.descriptor.profileId,
      remoteAccessEnabled: enabled,
      lanBaseUrls: enabled ? this.lanBaseUrlsForConnection(this.sessions.connection) : [],
    };
  }

  getMobilePairingStatus(
    expectedProfileId: string,
    expectedGeneration: number,
  ): MobilePairingStatusDTO {
    const active = this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
    return this.buildMobilePairingStatus(
      active,
      this.mobilePairingPreference.get(expectedProfileId),
    );
  }

  /**
   * Explicit per-Profile opt-in. Toggling always revokes outstanding grants and
   * closes the old T3 listener before reopening in the new reachability mode.
   */
  setMobilePairingRemoteAccess(
    expectedProfileId: string,
    expectedGeneration: number,
    enabled: boolean,
  ): Promise<MobilePairingStatusDTO> {
    return this.host.runExclusive(() =>
      this.sessions.withT3Operation(async () => {
        await this.sessions.waitForStop();
        const active = this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        const current = this.mobilePairingPreference.get(expectedProfileId);
        if (current === enabled) return this.buildMobilePairingStatus(active, enabled);
        const existing = this.sessions.hasSession;
        if (existing) await this.sessions.stop();
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        this.mobilePairingPreference.set(expectedProfileId, enabled);
        if (existing) {
          await this.sessions.openT3Session(expectedProfileId);
          this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        }
        return this.buildMobilePairingStatus(active, enabled);
      }),
    );
  }

  createMobilePairingInvite(
    expectedProfileId: string,
    expectedGeneration: number,
    options: { label?: string } = {},
  ): Promise<MobilePairingInviteDTO> {
    return this.host.runExclusive(() =>
      this.sessions.withT3Operation(async () => {
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.mobilePairingPreference.get(expectedProfileId)) {
          throw new ResultErrorException('请先开启局域网远程访问', 'REMOTE_ACCESS_DISABLED');
        }
        const connection = await this.sessions.openT3Session(expectedProfileId);
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        const pairing = connection.pairing;
        if (!pairing) {
          throw new ResultErrorException('当前 T3 会话未提供配对能力', 'PAIRING_UNAVAILABLE');
        }
        const baseUrls = this.lanBaseUrlsForConnection(connection);
        if (baseUrls.length === 0) {
          throw new ResultErrorException('未找到可用的局域网地址', 'LAN_ADDRESS_UNAVAILABLE');
        }
        const label = options.label?.trim();
        const grant = await pairing.createGrant({
          scopes: [...MOBILE_PAIRING_RESTRICTED_SCOPES],
          ...(label ? { label } : {}),
        });
        // Exact-set assertion on the desktop signing entry: an adapter that
        // widens or narrows the set must not silently produce an invite.
        if (!hasExactMobilePairingScopes(grant.scopes)) {
          await pairing.revokeGrant(grant.id).catch(() => undefined);
          throw new ResultErrorException('配对权限超出限制', 'PAIRING_SCOPE_REJECTED');
        }
        const baseUrl = baseUrls[0]!;
        const payload: MobilePairingInvitePayload = {
          version: 1,
          baseUrl,
          environmentId: connection.environmentId || grant.environmentId,
          identityId: grant.identityId,
          profileId: grant.profileId,
          grantId: grant.id,
          credential: grant.credential,
          ...(label ? { label } : {}),
          expiresAt: grant.expiresAt,
        };
        const code = encodeMobilePairingInvite(payload);
        return {
          code,
          qrUri: createMobilePairingQrUri(code),
          baseUrl,
          expiresAt: grant.expiresAt,
          ...(label ? { label } : {}),
        };
      }),
    );
  }

  listMobilePairingGrants(
    expectedProfileId: string,
    expectedGeneration: number,
  ): Promise<MobilePairingGrantDTO[]> {
    return this.host.runExclusive(() =>
      this.sessions.withT3Operation(async () => {
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.sessions.hasSession) return [];
        const connection = await this.sessions.openT3Session(expectedProfileId);
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!connection.pairing) return [];
        const rows = await connection.pairing.listGrants();
        return rows.map((row) => ({
          id: row.id,
          scopes: [...row.scopes],
          ...(row.label ? { label: row.label } : {}),
          ...(row.subject ? { subject: row.subject } : {}),
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
          profileId: row.profileId,
          identityId: row.identityId,
          environmentId: row.environmentId,
        }));
      }),
    );
  }

  revokeMobilePairingGrant(
    expectedProfileId: string,
    expectedGeneration: number,
    grantId: string,
  ): Promise<boolean> {
    return this.host.runExclusive(() =>
      this.sessions.withT3Operation(async () => {
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.sessions.hasSession) return false;
        const connection = await this.sessions.openT3Session(expectedProfileId);
        if (!connection.pairing) {
          throw new ResultErrorException('当前 T3 会话未提供配对能力', 'PAIRING_UNAVAILABLE');
        }
        return connection.pairing.revokeGrant(grantId);
      }),
    );
  }

  revokeAllMobilePairingGrants(
    expectedProfileId: string,
    expectedGeneration: number,
  ): Promise<MobilePairingRevokeAllResultDTO> {
    return this.host.runExclusive(() =>
      this.sessions.withT3Operation(async () => {
        this.host.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.sessions.hasSession) return { revoked: 0, failed: 0 };
        const connection = await this.sessions.openT3Session(expectedProfileId);
        if (!connection.pairing) return { revoked: 0, failed: 0 };
        const rows = await connection.pairing.listGrants();
        let revoked = 0;
        let failed = 0;
        for (const row of rows) {
          try {
            if (await connection.pairing.revokeGrant(row.id)) revoked += 1;
            else failed += 1;
          } catch {
            failed += 1;
          }
        }
        return { revoked, failed };
      }),
    );
  }
}
