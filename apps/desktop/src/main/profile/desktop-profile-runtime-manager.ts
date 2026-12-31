import {
  openDesktopT3,
  type T3ProfileConnection,
  type T3ServiceActivityReport,
} from '../runtime/t3-profile';
import type { DesktopPerformanceSettings } from '../lifecycle/desktop-performance-settings';
import { session } from 'electron';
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
import { buildLanCandidateUrls } from '../runtime/t3-lan-addresses';
import { MobilePairingPreference } from './mobile-pairing-preference';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import {
  ProfileCleanup,
  LocalProfileIdSchema,
  type ProfileCleanupOutcome,
  type ProfileCleanupStage,
  describeProfileCleanupFailure,
  wrapProfileCleanupError,
} from './profile-cleanup';
import { randomBytes } from 'node:crypto';
import type { Clock } from '@memoflow/time';
import fs from 'node:fs';
import type { PowerSyncDatabase } from '@powersync/node';
import { createLogger } from '@memoflow/utils/logger';
import { createAccountPowerSyncRepositories } from '@memoflow/account';
import type { ScheduleRuntimeController } from '../runtime/compose-schedule';
import {
  type SharedPathResolver,
  type ProfilePathResolver,
  createProfilePathResolver,
  ensureProfileDirs,
} from '../paths';
import type { ProfileAutoEnterPreference } from './profile-auto-enter-preference';
import { ProfileRegistry, type ProfileDescriptor } from './profile-registry';
import { ProfileSnapshotService } from './profile-snapshot-service';
import { DesktopProfileAccessContext } from './profile-access-context';
import { ElectronBootstrapper } from '../bootstrap';
import type { IElectronAuthContext } from '@memoflow/desktop-contracts';
import { Account } from '@memoflow/account/electron';
import type { AccountClientDTO } from '@memoflow/account-contracts';
import { ElectronProfileKeyStore } from './profile-key-store';
import { ProfilePasswordStore } from './profile-password-store';
import { CloudSessionStore } from './cloud-session-store';
import {
  type CloudCredentialProvider,
  ensurePowerSyncSyncMode,
  disablePowerSyncSyncMode,
  getPendingUploadCount,
  openPowerSyncLocalOnly,
  shutdownPowerSync,
} from '../database/powersync';
import { countPendingSyncChanges } from '../database/powersync-crud';
import { readProfileSqliteSnapshot } from './profile-sqlite-snapshot';
import { startupDiagnostics } from '../utils/startup-diagnostics';

const logger = createLogger('DesktopProfileRuntimeManager');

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

export interface PreparedProfileRuntime {
  descriptor: ProfileDescriptor;
  profileResolver: ProfilePathResolver;
  db: PowerSyncDatabase;
  profileAccessContext: IElectronAuthContext;
}

/** Result of an accepted deletion; `partitionRemoved` is false while cold-start cleanup is owed. */
export type ProfileRemovalResult = ProfileCleanupOutcome;

export interface ProfileCleanupRecoveryReport {
  attempted: number;
  completed: number;
  pending: number;
}

/** Explicit confirmation that unsynced local edits may be discarded. */
export interface RemoveProfileOptions {
  confirmPendingUploads?: boolean;
}

/** Sign-out binds to the Profile that owned the initiating window. */
export interface SignOutActiveProfileOptions extends RemoveProfileOptions {
  expectedProfileId?: string;
}

interface PrepareProfileOptions {
  displayName?: string;
  identifier?: string | null;
  snapshotAccessToken?: string | null;
  /** Aborted when the window that requested this activation is gone. */
  signal?: AbortSignal;
}

/** Open intent for a local account; `remember` is the Steam-style "remember me". */
export interface OpenProfileOptions {
  remember?: boolean;
  /**
   * Owner lifetime for the activation. Aborting before the commit discards the
   * prepared runtime; aborting after activation rolls the activation back so a
   * closed window can never leave a Profile active in the background.
   */
  signal?: AbortSignal;
  /**
   * Lifecycle generation observed when the login attempt started. Any earlier
   * switch invalidates the attempt before it can deactivate the current Profile.
   */
  expectedProfileGeneration?: number;
}

interface ActiveProfileRuntime extends PreparedProfileRuntime {
  bootstrapper: ElectronBootstrapper;
}

type ProfileModuleRegistration = (
  bootstrapper: ElectronBootstrapper,
  db: PowerSyncDatabase,
  profilePaths: ProfilePathResolver,
) => Promise<void>;

type ProfileActivationHook = (profile: ProfileDescriptor) => Promise<void>;
/** Draining is reversible until both the local persistence and sign-out gates pass. */
type ProfileDeactivationHook = (profileId: string) => {
  drain(): Promise<void>;
  resume(): Promise<void>;
  commit(): Promise<void>;
};

interface T3SessionOwner {
  abort: AbortController;
  pending: Promise<T3ProfileConnection>;
  connection?: T3ProfileConnection;
  profileId: string;
  profileGeneration: number;
  state: 'starting' | 'ready' | 'stopping';
  activityEpoch: number;
  startedAt: number;
  lastActivityAt: number;
}

/** Owns local Profile lifecycle. Cloud authentication is deliberately absent. */
export class DesktopProfileRuntimeManager {
  private readonly profileSnapshotService = new ProfileSnapshotService();
  private profileGeneration = 0;
  private t3?: T3SessionOwner;
  private t3Stopping?: Promise<void>;
  private t3IdleTimer?: ReturnType<typeof setTimeout>;
  private t3IdleGeneration = 0;
  private t3ServiceSlept = false;
  private t3ServiceOperations = 0;
  private t3ViewPresence: () => boolean = () => false;
  private performance: DesktopPerformanceSettings | null = null;
  private disposePerformance: (() => void) | undefined;
  private activeRuntime: ActiveProfileRuntime | null = null;
  private preparedRuntime: PreparedProfileRuntime | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private registerModules: ProfileModuleRegistration | null = null;
  private afterActivation: ProfileActivationHook | null = null;
  private signingOut = false;
  private beforeDeactivation: ProfileDeactivationHook | null = null;
  private scheduleRuntimeController: ScheduleRuntimeController | null = null;
  private readonly keyStore: ElectronProfileKeyStore;
  private readonly rememberedKeyStore: ElectronProfileKeyStore;
  private readonly passwordStore: ProfilePasswordStore;
  private readonly cloudSessionStore: CloudSessionStore;
  private readonly mobilePairingPreference: MobilePairingPreference;
  private preparedUnlockKey: Buffer | null = null;
  private preparedUnlockProfileId: string | null = null;
  private activeProfileKey: Buffer | null = null;
  private databaseCleanupRequired = false;
  private readonly cleanup: ProfileCleanup;

  constructor(
    private readonly sharedResolver: SharedPathResolver,
    private readonly profileRegistry: ProfileRegistry,
    private readonly accountClock: Clock,
    private readonly autoEnterPreference: ProfileAutoEnterPreference,
    mobilePairingPreference?: MobilePairingPreference,
  ) {
    this.cleanup = new ProfileCleanup(sharedResolver.roots, (partition) =>
      session.fromPartition(partition),
    );
    this.keyStore = new ElectronProfileKeyStore(sharedResolver.roots.dataRoot);
    this.rememberedKeyStore = new ElectronProfileKeyStore(
      sharedResolver.roots.dataRoot,
      'remembered',
    );
    this.passwordStore = new ProfilePasswordStore(sharedResolver.roots.dataRoot);
    this.cloudSessionStore = new CloudSessionStore(sharedResolver.roots.dataRoot);
    this.mobilePairingPreference =
      mobilePairingPreference ?? new MobilePairingPreference(sharedResolver.roots.dataRoot);
  }

  setModuleRegistration(fn: ProfileModuleRegistration): void {
    this.registerModules = fn;
  }

  setAfterActivation(fn: ProfileActivationHook): void {
    this.afterActivation = fn;
  }

  setBeforeDeactivation(fn: ProfileDeactivationHook): void {
    this.beforeDeactivation = fn;
  }

  /**
   * Set the bound schedule runtime controller for the active profile.
   * 为当前激活 profile 设置绑定的 schedule runtime controller。
   *
   * The Profile lifecycle starts the composed controller before local readiness
   * and stops that same instance before module/database teardown. Window
   * creation, visibility and renderer loading do not own background services.
   */
  setScheduleRuntimeController(controller: ScheduleRuntimeController | null): void {
    this.scheduleRuntimeController = controller;
  }

  /** Device-local memory policy; a change invalidates and reschedules T3 idle sleep. */
  configurePerformance(settings: DesktopPerformanceSettings): void {
    this.disposePerformance?.();
    this.performance = settings;
    this.disposePerformance = settings.subscribe(() => {
      this.noteT3Activity();
    });
    this.noteT3Activity();
  }

  /** Reports whether any native T3 page currently uses this Profile's service. */
  setT3ViewPresence(probe: () => boolean): void {
    this.t3ViewPresence = probe;
  }

  /**
   * Read-only snapshot of this Profile's managed T3 service, for the Apps &
   * Permissions MCP page. Never starts the service: a sleeping or not-yet-used
   * service reports `stopped`, so the page can say the server is not running
   * instead of creating one just to look at it.
   */
  getT3ServiceSnapshot(): {
    state: 'starting' | 'ready' | 'stopped';
    httpBaseUrl: string | null;
  } {
    const owner = this.t3;
    const active = this.activeRuntime;
    if (!owner || !active || owner.profileId !== active.descriptor.profileId)
      return { state: 'stopped', httpBaseUrl: null };
    if (owner.state === 'starting') return { state: 'starting', httpBaseUrl: null };
    if (owner.state === 'ready')
      return { state: 'ready', httpBaseUrl: owner.connection?.httpBaseUrl ?? null };
    return { state: 'stopped', httpBaseUrl: null };
  }

  private clearT3IdleTimer(): void {
    this.t3IdleGeneration += 1;
    if (this.t3IdleTimer) clearTimeout(this.t3IdleTimer);
    this.t3IdleTimer = undefined;
  }

  private t3ServiceSleepDelayMs(): number {
    return this.performance?.snapshot.timings.t3ServiceSleepMs ?? 0;
  }

  private noteT3Activity(): void {
    const owner = this.t3;
    if (owner) {
      owner.activityEpoch += 1;
      owner.lastActivityAt = Date.now();
    }
    this.clearT3IdleTimer();
    if (owner && owner.state === 'ready') this.scheduleT3IdleCheck(owner);
  }

  private scheduleT3IdleCheck(owner: T3SessionOwner): void {
    this.clearT3IdleTimer();
    if (this.t3 !== owner || owner.state !== 'ready') return;
    const delayMs = this.t3ServiceSleepDelayMs();
    if (delayMs <= 0) return;
    const generation = this.t3IdleGeneration;
    this.t3IdleTimer = setTimeout(() => {
      this.t3IdleTimer = undefined;
      void this.trySleepT3Service(owner, generation);
    }, delayMs);
    this.t3IdleTimer.unref?.();
    logger.debug('T3 service sleep scheduled', {
      profileId: owner.profileId,
      policy: this.performance?.policy,
      delayMs,
    });
  }

  private t3ServiceBlockReason(owner: T3SessionOwner): string | null {
    if (this.t3 !== owner) return 'owner-changed';
    if (owner.state !== 'ready') return `owner-${owner.state}`;
    const active = this.activeRuntime;
    if (
      !active ||
      active.descriptor.profileId !== owner.profileId ||
      this.profileGeneration !== owner.profileGeneration
    ) {
      return 'profile-changed';
    }
    if (this.signingOut) return 'signing-out';
    if (this.t3ServiceOperations > 0) return 'operation-in-flight';
    if (owner.connection?.signal.aborted) return 'connection-aborted';
    if (this.t3ViewPresence()) return 'views-active';
    if (typeof owner.connection?.probeActivity !== 'function') return 'probe-unavailable';
    if (typeof owner.connection?.suspend !== 'function') return 'suspend-unavailable';
    return null;
  }

  private deferT3Idle(
    owner: T3SessionOwner,
    reason: string,
    extra: Record<string, unknown> = {},
  ): void {
    logger.info('T3 service sleep skipped', {
      profileId: owner.profileId,
      policy: this.performance?.policy,
      reason,
      ...extra,
    });
    if (this.t3 === owner && owner.state === 'ready' && this.t3ServiceSleepDelayMs() > 0) {
      this.scheduleT3IdleCheck(owner);
    }
  }

  private async trySleepT3Service(owner: T3SessionOwner, generation: number): Promise<void> {
    const current = () =>
      this.t3 === owner && owner.state === 'ready' && this.t3IdleGeneration === generation;
    if (!current()) return;
    if (this.t3ServiceSleepDelayMs() <= 0) {
      logger.info('T3 service sleep skipped', {
        profileId: owner.profileId,
        policy: this.performance?.policy,
        reason: 'policy-disabled',
      });
      return;
    }
    const blockedBefore = this.t3ServiceBlockReason(owner);
    if (blockedBefore) {
      this.deferT3Idle(owner, blockedBefore);
      return;
    }
    const connection = owner.connection!;
    const epoch = owner.activityEpoch;
    let report: T3ServiceActivityReport;
    try {
      report = await connection.probeActivity!();
    } catch (error) {
      if (!current()) return;
      this.deferT3Idle(owner, 'probe-error', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      return;
    }
    if (!current()) return;
    const blockedAfter = this.t3ServiceBlockReason(owner);
    if (blockedAfter) {
      this.deferT3Idle(owner, blockedAfter);
      return;
    }
    if (owner.activityEpoch !== epoch) {
      this.deferT3Idle(owner, 'activity-during-check');
      return;
    }
    if (!report || report.safe !== true) {
      const reasons = report?.reasons?.length ? report.reasons : ['unsafe'];
      this.deferT3Idle(
        owner,
        reasons.join(','),
        report?.details ? { details: report.details } : {},
      );
      return;
    }
    // Final synchronous check: every guard above is still valid and no request
    // can interleave between this point and detaching the owner.
    const processId = connection.processId;
    const idleMs = Math.max(0, Date.now() - owner.lastActivityAt);
    owner.state = 'stopping';
    this.clearT3IdleTimer();
    if (this.t3 === owner) this.t3 = undefined;
    logger.info('T3 service sleeping', {
      profileId: owner.profileId,
      policy: this.performance?.policy,
      pid: processId,
      idleMs,
    });
    const startedAt = Date.now();
    const stopPromise = Promise.resolve()
      .then(() => connection.suspend!())
      .then(
        () => {
          if (
            this.profileGeneration === owner.profileGeneration &&
            this.activeRuntime?.descriptor.profileId === owner.profileId
          ) {
            this.t3ServiceSlept = true;
          }
          logger.info('T3 service slept', {
            profileId: owner.profileId,
            pid: processId,
            stopMs: Math.max(0, Date.now() - startedAt),
          });
        },
        (error: unknown) => {
          logger.error('Failed to stop idle T3 service', {
            profileId: owner.profileId,
            error,
          });
        },
      )
      .finally(() => {
        if (this.t3Stopping === stopPromise) this.t3Stopping = undefined;
      });
    this.t3Stopping = stopPromise;
    await stopPromise;
  }

  private async withT3Operation<T>(operation: () => Promise<T>): Promise<T> {
    this.t3ServiceOperations += 1;
    this.noteT3Activity();
    try {
      return await operation();
    } finally {
      this.t3ServiceOperations -= 1;
      this.noteT3Activity();
    }
  }

  getSharedResolver(): SharedPathResolver {
    return this.sharedResolver;
  }

  /** Managed T3 server child PIDs for on-demand memory attribution. */
  getManagedT3Processes(): { pid: number; role: string }[] {
    const pid = this.t3?.connection?.processId;
    return typeof pid === 'number' && pid > 0 ? [{ pid, role: 't3-server' }] : [];
  }

  /** Only an unlocked, still-current Profile can obtain a T3 session. */
  async openT3Session(expectedProfileId: string): Promise<T3ProfileConnection> {
    const active = this.activeRuntime;
    if (!active || this.signingOut || active.descriptor.profileId !== expectedProfileId) {
      throw new Error('Profile 已切换或未解锁');
    }
    return this.withT3Operation(() => this.ensureT3Session(active));
  }

  private async ensureT3Session(active: ActiveProfileRuntime): Promise<T3ProfileConnection> {
    // A stop in progress owns the dying child. Wait for its handles to close,
    // then every concurrent caller shares one fresh single-flight startup.
    while (this.t3Stopping) {
      await this.t3Stopping;
      if (this.activeRuntime !== active || this.signingOut) throw new Error('Profile 已切换');
    }
    if (!this.t3) {
      const abort = new AbortController();
      const generation = this.profileGeneration;
      const now = Date.now();
      const owner: T3SessionOwner = {
        abort,
        pending: Promise.resolve() as unknown as Promise<T3ProfileConnection>,
        connection: undefined,
        profileId: active.descriptor.profileId,
        profileGeneration: generation,
        state: 'starting',
        activityEpoch: 0,
        startedAt: now,
        lastActivityAt: now,
      };
      const pending = openDesktopT3(active.profileResolver.profileDir, abort.signal, active.db, {
        profileId: active.descriptor.profileId,
        identityId: active.descriptor.localOwnerId,
        remoteAccessEnabled: this.mobilePairingPreference.get(active.descriptor.profileId),
        isCurrent: () =>
          this.activeRuntime === active &&
          this.profileGeneration === generation &&
          !this.signingOut &&
          !abort.signal.aborted,
      }).then((connection) => {
        owner.connection = connection;
        if (owner.state === 'starting') {
          owner.state = 'ready';
          owner.lastActivityAt = Date.now();
          owner.activityEpoch += 1;
          if (this.t3 === owner) {
            const resumedFromSleep = this.t3ServiceSlept;
            logger.info(resumedFromSleep ? 'T3 service woke' : 'T3 service started', {
              profileId: owner.profileId,
              pid: connection.processId,
              startupMs: Math.max(0, Date.now() - owner.startedAt),
              policy: this.performance?.policy,
              resumedFromSleep,
            });
            if (resumedFromSleep) this.t3ServiceSlept = false;
            this.scheduleT3IdleCheck(owner);
          }
        }
        return connection;
      });
      owner.pending = pending;
      this.t3 = owner;
      const clear = () => {
        if (this.t3 === owner) {
          this.t3 = undefined;
          this.clearT3IdleTimer();
          if (owner.state !== 'stopping') owner.state = 'stopping';
        }
      };
      void pending.then((connection) => connection.closed).then(clear, clear);
    }
    const owner = this.t3;
    const session = await owner.pending;
    if (this.activeRuntime !== active || this.signingOut) throw new Error('Profile 已切换');
    return session;
  }

  private requireActiveProfile(
    profileId: string,
    expectedGeneration: number,
  ): ActiveProfileRuntime {
    const active = this.activeRuntime;
    if (
      !active ||
      this.signingOut ||
      active.descriptor.profileId !== profileId ||
      this.profileGeneration !== expectedGeneration
    ) {
      throw new ResultErrorException('当前 Profile 未解锁或已切换', 'PROFILE_UNAVAILABLE');
    }
    return active;
  }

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
    active: ActiveProfileRuntime,
    enabled: boolean,
  ): MobilePairingStatusDTO {
    return {
      profileId: active.descriptor.profileId,
      remoteAccessEnabled: enabled,
      lanBaseUrls: enabled ? this.lanBaseUrlsForConnection(this.t3?.connection) : [],
    };
  }

  private async releaseT3Owner(owner: T3SessionOwner): Promise<void> {
    const releasePairing = async (connection: T3ProfileConnection | null) => {
      if (!connection?.pairing) return;
      try {
        const result = await connection.pairing.dispose();
        if (result.failed > 0) {
          logger.warn('Some T3 mobile pairing grants could not be revoked', {
            revoked: result.revoked,
            failed: result.failed,
          });
        }
      } catch (error) {
        logger.warn('Failed to revoke T3 mobile pairing grants', { error });
      }
    };
    // Pending pairing grants are revoked while the T3 server is still alive.
    if (owner.connection) await releasePairing(owner.connection);
    owner.abort.abort();
    const connection = owner.connection ?? (await owner.pending.catch(() => null));
    if (connection && !owner.connection) await releasePairing(connection);
    // A failed child shutdown must not skip the lifecycle cleanup that follows.
    await connection?.close().catch((error) => logger.error('Failed to stop T3', { error }));
  }

  getMobilePairingStatus(
    expectedProfileId: string,
    expectedGeneration: number,
  ): MobilePairingStatusDTO {
    const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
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
    return this.runExclusive(() =>
      this.withT3Operation(async () => {
        if (this.t3Stopping) await this.t3Stopping;
        const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
        const current = this.mobilePairingPreference.get(expectedProfileId);
        if (current === enabled) return this.buildMobilePairingStatus(active, enabled);
        const existing = this.t3;
        if (existing) {
          this.t3 = undefined;
          this.clearT3IdleTimer();
          this.t3ServiceSlept = false;
          await this.releaseT3Owner(existing);
        }
        this.requireActiveProfile(expectedProfileId, expectedGeneration);
        this.mobilePairingPreference.set(expectedProfileId, enabled);
        if (existing) {
          await this.ensureT3Session(active);
          this.requireActiveProfile(expectedProfileId, expectedGeneration);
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
    return this.runExclusive(() =>
      this.withT3Operation(async () => {
        const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.mobilePairingPreference.get(expectedProfileId)) {
          throw new ResultErrorException('请先开启局域网远程访问', 'REMOTE_ACCESS_DISABLED');
        }
        const connection = await this.ensureT3Session(active);
        this.requireActiveProfile(expectedProfileId, expectedGeneration);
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
    return this.runExclusive(() =>
      this.withT3Operation(async () => {
        const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.t3) return [];
        const connection = await this.ensureT3Session(active);
        this.requireActiveProfile(expectedProfileId, expectedGeneration);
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
    return this.runExclusive(() =>
      this.withT3Operation(async () => {
        const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.t3) return false;
        const connection = await this.ensureT3Session(active);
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
    return this.runExclusive(() =>
      this.withT3Operation(async () => {
        const active = this.requireActiveProfile(expectedProfileId, expectedGeneration);
        if (!this.t3) return { revoked: 0, failed: 0 };
        const connection = await this.ensureT3Session(active);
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

  getActiveProfileResolver(): ProfilePathResolver | null {
    return this.activeRuntime?.profileResolver ?? null;
  }

  getProfileGeneration(): number {
    return this.profileGeneration;
  }

  getActiveProfileId(): string | null {
    return this.activeRuntime?.descriptor.profileId ?? null;
  }

  getActiveProfileDescriptorSync(): ProfileDescriptor | null {
    return this.activeRuntime?.descriptor ?? null;
  }

  getActiveProfileDescriptor(): Promise<ProfileDescriptor | null> {
    return this.profileRegistry.getActiveProfile();
  }

  getActiveProfileAccessContext(): IElectronAuthContext | null {
    return this.activeRuntime?.profileAccessContext ?? null;
  }

  getCurrentIdentityId(): string | null {
    if (this.signingOut) return null;
    return (
      this.activeRuntime?.descriptor.localOwnerId ??
      this.preparedRuntime?.descriptor.localOwnerId ??
      null
    );
  }

  updateProfileDisplayName(profileId: string, displayName: string): Promise<void> {
    const expectedProfileId = this.getActiveProfileId();
    return this.runExclusive(async () => {
      if (this.getActiveProfileId() !== expectedProfileId) throw new Error('Profile 已切换');
      await this.updateProfileDisplayNameNow(profileId, displayName);
    });
  }

  private async updateProfileDisplayNameNow(profileId: string, displayName: string): Promise<void> {
    await this.profileRegistry.updateProfileMetadata(profileId, {
      displayName,
    });
    if (this.activeRuntime?.descriptor.profileId === profileId) {
      this.activeRuntime.descriptor = {
        ...this.activeRuntime.descriptor,
        displayName,
      };
    }
    if (this.preparedRuntime?.descriptor.profileId === profileId) {
      this.preparedRuntime.descriptor = {
        ...this.preparedRuntime.descriptor,
        displayName,
      };
    }
  }

  async hasCredential(profileId: string): Promise<boolean> {
    return this.passwordStore.hasCredential(profileId);
  }

  /** All callers that combine session changes with lifecycle work share this queue.
   * Call openProfileInTransition inside it; never recursively enqueue an operation.
   */
  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycleTail.then(operation);
    this.lifecycleTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * Create a local account and wrap its freshly generated data key with the
   * account password. No safeStorage copy is written: the password is the only
   * way to obtain this key until a later credential-remember feature exists.
   *
   * 本地账户创建：生成 32B 数据钥，仅用密码包裹，不写 safeStorage 副本。
   */
  createLocalAccount(displayName: string, password: string): Promise<ProfileDescriptor> {
    return this.runExclusive(async () => {
      const profile = await this.profileRegistry.createLocalAccount(displayName);
      const profileKey = randomBytes(32);
      try {
        await this.passwordStore.setCredential(profile.profileId, password, profileKey);
      } catch (error) {
        // A local account without a credential can never be unlocked again.
        await this.profileRegistry.remove(profile.profileId).catch(() => undefined);
        throw error;
      } finally {
        profileKey.fill(0);
      }
      return profile;
    });
  }

  registerCloudProfile(
    cloudAccountId: string,
    displayName: string,
    identifier: string,
  ): Promise<ProfileDescriptor> {
    return this.profileRegistry.register(cloudAccountId, displayName, identifier);
  }

  openProfile(
    profileId: string,
    password?: string,
    options?: OpenProfileOptions,
  ): Promise<PreparedProfileRuntime> {
    return this.runExclusive(() => this.openProfileInTransition(profileId, password, options));
  }

  /** True when a safeStorage copy of this local account's data key exists. */
  async hasRememberedKey(profileId: string): Promise<boolean> {
    return this.rememberedKeyStore.has(profileId);
  }

  /**
   * Read a remembered (safeStorage) data-key copy. A missing or unreadable copy
   * yields null so the caller falls back to the password state; the copy is
   * never deleted on failure.
   *
   * 记住钥缺失或解封失败时返回 null，交由调用方回落到密码态，且不静默删钥。
   */
  private async readRememberedKey(profileId: string): Promise<Buffer | null> {
    if (!(await this.rememberedKeyStore.has(profileId))) return null;
    try {
      return await this.rememberedKeyStore.unlock(profileId);
    } catch (error) {
      logger.warn('Remembered local-account key is unavailable; password is required', {
        profileId,
        reason: error instanceof Error ? error.message : 'unknown',
      });
      return null;
    }
  }

  /** Called only while holding the lifecycle queue. */
  private async openProfileInTransition(
    profileId: string,
    password?: string,
    options?: PrepareProfileOptions & OpenProfileOptions,
  ): Promise<PreparedProfileRuntime> {
    LocalProfileIdSchema.parse(profileId);
    options?.signal?.throwIfAborted();
    if (
      options?.expectedProfileGeneration !== undefined &&
      this.profileGeneration !== options.expectedProfileGeneration
    )
      throw new ResultErrorException('Profile 已切换，请在当前 Profile 重试', 'PROFILE_CHANGED');
    if (await this.cleanup.isPending(profileId))
      throw new ResultErrorException('PROFILE_CLEANUP_PENDING', 'PROFILE_CLEANUP_PENDING');
    if (this.activeRuntime?.descriptor.profileId === profileId) return this.activeRuntime;
    const descriptor = (await this.profileRegistry.list()).find(
      (profile) => profile.profileId === profileId,
    );
    if (!descriptor) throw new Error('Profile not found');
    // A local account is always password-protected; a registered Profile keeps
    // its safeStorage key copy and needs no password to open.
    const needsPassword = descriptor.profileKind === 'local';
    // Routing for a local account: an explicit password wins; otherwise a
    // remembered safeStorage copy opens directly; without one the caller must
    // present the password state.
    let key: Buffer | null = null;
    if (needsPassword) {
      if (password) key = await this.passwordStore.unlock(profileId, password);
      else {
        key = await this.readRememberedKey(profileId);
        if (!key)
          throw new ResultErrorException('此本地账户需要密码解锁', 'PROFILE_PASSWORD_REQUIRED');
      }
    }
    // Keep the verified target key outside old runtime teardown, and never open
    // its DB before password verification.
    try {
      startupDiagnostics.mark('profile-unlocked', {
        profileKind: descriptor.profileKind,
      });
      await this.deactivateProfileNow();
      options?.signal?.throwIfAborted();
      await this.disposePreparedRuntime();
      this.preparedUnlockKey = key;
      this.preparedUnlockProfileId = key ? profileId : null;
      key = null;
      const prepared = await this.prepareDescriptor(descriptor, options);
      options?.signal?.throwIfAborted();
      await this.activatePreparedProfile();
      if (options?.signal?.aborted) {
        // Activation itself is asynchronous. If its owner disappeared while it
        // was settling, discard the result instead of leaving a background account.
        await this.deactivateProfileNow();
        options.signal.throwIfAborted();
      }
      if (needsPassword && options?.remember) await this.rememberProfileKey(profileId);
      return prepared;
    } catch (error) {
      key?.fill(0);
      await this.disposePreparedRuntime();
      throw error;
    }
  }

  /**
   * Persist the unlocked data key for "remember me". Failure (safeStorage
   * unavailable) never blocks the already-successful open: the account simply
   * asks for its password again next time.
   */
  private async rememberProfileKey(profileId: string): Promise<void> {
    if (!this.activeProfileKey) return;
    try {
      await this.rememberedKeyStore.save(profileId, this.activeProfileKey);
    } catch (error) {
      logger.warn('Could not remember local-account key; password stays required', {
        profileId,
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  /** Change the password of the active local account; re-wraps the same data key. */
  setCurrentProfilePassword(password: string, currentPassword: string): Promise<void> {
    const expectedProfileId = this.getActiveProfileId();
    return this.runExclusive(async () => {
      if (this.getActiveProfileId() !== expectedProfileId) throw new Error('Profile 已切换');
      await this.setCurrentProfilePasswordNow(password, currentPassword);
    });
  }

  private async setCurrentProfilePasswordNow(
    password: string,
    currentPassword: string,
  ): Promise<void> {
    const descriptor = this.activeRuntime?.descriptor;
    if (!descriptor || !this.activeProfileKey) throw new Error('必须先解锁 Profile');
    if (descriptor.profileKind !== 'local') {
      throw new ResultErrorException('只有本地账户可以设置密码', 'PROFILE_NOT_LOCAL_ACCOUNT');
    }
    const verifiedKey = await this.passwordStore.unlock(descriptor.profileId, currentPassword);
    verifiedKey.fill(0);
    // A password change explicitly disables automatic unlock until the user
    // opts into "remember me" again with the new password.
    await this.rememberedKeyStore.remove(descriptor.profileId);
    await this.passwordStore.setCredential(descriptor.profileId, password, this.activeProfileKey);
  }

  async enableCloudSync(credentialProvider: CloudCredentialProvider): Promise<void> {
    const descriptor = this.activeRuntime?.descriptor;
    if (!descriptor) throw new Error('Cloud sync requires an unlocked Profile');
    const identityId = descriptor.cloudBinding?.cloudAccountId;
    await ensurePowerSyncSyncMode(
      credentialProvider,
      identityId && identityId === descriptor.localOwnerId
        ? { profileImportScope: { profileId: descriptor.profileId, identityId } }
        : undefined,
    );
  }

  async disableCloudSync(): Promise<void> {
    await disablePowerSyncSyncMode().catch((error) => {
      logger.warn('Failed to disconnect cloud sync; local Profile remains active', { error });
    });
  }

  async listProfiles(): Promise<ProfileDescriptor[]> {
    return this.profileRegistry.list();
  }

  async getCurrentLocalAccount(): Promise<AccountClientDTO> {
    const current = this.activeRuntime ?? this.preparedRuntime;
    if (!current) throw new Error('No active Profile');
    const account = await createAccountPowerSyncRepositories(current.db).accountRepository.findById(
      current.descriptor.localOwnerId,
    );
    if (!account) throw new Error('Current Profile Account is missing');
    return account.toClientDTO();
  }

  async findRegisteredProfileByIdentifier(identifier: string): Promise<ProfileDescriptor | null> {
    return this.profileRegistry.findByIdentifier(identifier);
  }

  /**
   * Startup candidate. Never creates an identity: an empty registry yields
   * null so the shell presents the empty account list instead of silently
   * minting an account with no password. The shell only uses it for diagnostics;
   * it never opens the returned Profile on its own.
   *
   * 启动不再静默创建身份：注册表为空时返回 null；调用方不得据此自动打开 Profile。
   */
  async getStartupProfile(): Promise<ProfileDescriptor | null> {
    await this.recoverPendingCleanups();
    const pending = new Set(await this.cleanup.pending());
    const selected = await this.profileRegistry.getActiveProfile();
    if (selected && !pending.has(selected.profileId)) return selected;
    const available = (await this.profileRegistry.list()).find(
      (profile) => !pending.has(profile.profileId),
    );
    return available ?? null;
  }

  /**
   * Consume leftover deletion tombstones from a previous session.
   *
   * Runs before any window or `Session` for a doomed partition exists, so the
   * partition directory can be deleted without racing a live Chromium handle.
   * This is the only physical partition removal path; it never opens the
   * partition and never retries within one launch. A still-locked directory is
   * logged with its stage/category and retried on the next cold start.
   */
  recoverPendingCleanups(): Promise<ProfileCleanupRecoveryReport> {
    return this.runExclusive(async () => {
      const profileIds = await this.cleanup.pending();
      let completed = 0;
      let pending = 0;
      for (const profileId of profileIds) {
        try {
          await this.cleanup.recover(profileId, () => this.removeProfileArtifacts(profileId));
          completed += 1;
          logger.info('Pending Profile cleanup completed', { profileId });
        } catch (error) {
          pending += 1;
          const failure = describeProfileCleanupFailure(error);
          logger.warn('Pending Profile cleanup still owes the partition directory', {
            profileId,
            stage: failure.stage,
            category: failure.category,
            systemCode: failure.systemCode,
          });
        }
      }
      return { attempted: profileIds.length, completed, pending };
    });
  }

  private async activatePreparedProfile(): Promise<void> {
    if (!this.preparedRuntime) throw new Error('No prepared profile is available for activation');
    const preparedProfileId = this.preparedRuntime.descriptor.profileId;
    let bootstrapper: ElectronBootstrapper | null = null;
    try {
      const prepared = this.preparedRuntime!;
      let profileKey = this.preparedUnlockKey;
      if (!profileKey) {
        if (prepared.descriptor.profileKind === 'local') {
          throw new Error('此本地账户需要密码解锁');
        }
        await this.keyStore.ensure(prepared.descriptor.profileId);
        profileKey = await this.keyStore.unlock(prepared.descriptor.profileId);
      }
      this.activeProfileKey = profileKey;
      this.preparedUnlockKey = null;
      this.preparedUnlockProfileId = null;
      bootstrapper = new ElectronBootstrapper(prepared.db);
      if (this.registerModules)
        await this.registerModules(bootstrapper, prepared.db, prepared.profileResolver);
      await bootstrapper.init(prepared.profileAccessContext);
      // Local Host readiness belongs to the Profile, not a renderer's ready-to-show.
      // The prepared identity is already available to the scheduler's owner gate.
      await this.scheduleRuntimeController?.start();
      await this.profileRegistry.setActiveProfile(preparedProfileId);
      await this.profileRegistry.touch(preparedProfileId);
      this.activeRuntime = { ...prepared, bootstrapper };
      this.preparedRuntime = null;
      if (this.afterActivation) {
        await this.afterActivation(this.activeRuntime.descriptor).catch((error) => {
          logger.warn('Cloud connection restore failed; Profile remains locally available', {
            error,
          });
        });
      }
      logger.info('Local profile activated', {
        profileId: preparedProfileId,
        localOwnerId: prepared.descriptor.localOwnerId,
        profileKind: prepared.descriptor.profileKind,
      });
    } catch (error) {
      // A failed activation may still have composed business modules (and so
      // published their repositories to the shell bridge); clear those
      // references here so the failed attempt never leaves stale repos.
      try {
        const cleanup = this.beforeDeactivation?.(preparedProfileId);
        try {
          await cleanup?.drain();
        } finally {
          await cleanup?.commit();
        }
      } catch (cleanupError) {
        logger.warn('Failed to run profile activation cleanup hook', {
          error: cleanupError,
        });
      }
      await this.stopScheduleRuntime();
      await bootstrapper?.destroy().catch(() => undefined);
      this.activeProfileKey?.fill(0);
      this.activeProfileKey = null;
      await this.profileRegistry.setActiveProfile(null).catch(() => undefined);
      await this.profileRegistry.markError(preparedProfileId).catch(() => undefined);
      await this.disposePreparedRuntime();
      throw error;
    }
  }

  private async stopScheduleRuntime(): Promise<void> {
    const controller = this.scheduleRuntimeController;
    this.scheduleRuntimeController = null;
    try {
      await controller?.stop();
    } catch (error) {
      logger.warn('Failed to stop schedule runtime', { error });
    }
  }

  deactivateProfile(options: { preserveSelection?: boolean } = {}): Promise<void> {
    return this.runExclusive(() => this.deactivateProfileNow(options));
  }

  private async deactivateProfileNow(
    options: { preserveSelection?: boolean } = {},
    signOutGate?: () => Promise<void>,
  ): Promise<void> {
    if (!this.activeRuntime) {
      if (this.databaseCleanupRequired) {
        await shutdownPowerSync();
        this.databaseCleanupRequired = false;
      }
      return;
    }
    const active = this.activeRuntime;
    const profileId = active.descriptor.profileId;
    // Keep the Profile and cloud session live while the last queued facts settle.
    // New business requests cannot acquire the owner during a destructive sign-out.
    const teardown = this.beforeDeactivation?.(profileId);
    this.signingOut = !!signOutGate;
    try {
      if (signOutGate) await this.scheduleRuntimeController?.stop();
      await teardown?.drain();
      await signOutGate?.();
      await teardown?.commit();
    } catch (error) {
      this.signingOut = false;
      // Attempt both restarts and preserve the actionable veto (including its count).
      const restarts = await Promise.allSettled([
        signOutGate ? this.scheduleRuntimeController?.start() : undefined,
        teardown?.resume(),
      ]);
      for (const restart of restarts) {
        if (restart.status === 'rejected')
          logger.error('Failed to resume profile runtime', { error: restart.reason });
      }
      throw error;
    }
    this.profileGeneration += 1;
    // No IPC may resolve the runtime while its modules are being destroyed.
    this.activeRuntime = null;
    this.clearT3IdleTimer();
    this.t3ServiceSlept = false;
    const t3 = this.t3;
    this.t3 = undefined;
    if (t3) await this.releaseT3Owner(t3);
    if (this.t3Stopping) await this.t3Stopping;
    this.signingOut = false;

    if (signOutGate) this.scheduleRuntimeController = null;
    else await this.stopScheduleRuntime();
    // Shell-held references were cleared by beforeDeactivation before module
    // teardown, so concurrent IPC cannot resolve a half-destroyed repository.
    await active.bootstrapper
      .destroy()
      .catch((error) => logger.error('Failed to destroy profile modules', { error }));
    // NOTE: the closure-request marker is intentionally NOT cleared here —
    // deactivateProfile also runs on profile switch/lock where the profile can
    // be reactivated; clearing the marker there would reopen the local
    // new-work gate while the account is still closed. The marker is cleared
    // ONLY when the cloud close FAILS (close handler catch path).
    this.activeRuntime = null;
    this.databaseCleanupRequired = true;
    try {
      await shutdownPowerSync();
      this.databaseCleanupRequired = false;
    } finally {
      this.activeProfileKey?.fill(0);
      this.activeProfileKey = null;
      this.preparedUnlockKey?.fill(0);
      this.preparedUnlockKey = null;
      this.preparedUnlockProfileId = null;
      if (!options.preserveSelection) {
        await this.profileRegistry.setActiveProfile(null).catch(() => undefined);
      }
    }
    logger.info('Local profile deactivated', { profileId });
    startupDiagnostics.mark('profile-exited');
  }

  removeProfile(
    profileId: string,
    options: RemoveProfileOptions = {},
  ): Promise<ProfileRemovalResult> {
    return this.runExclusive(async () => {
      if (this.getActiveProfileId() === profileId) throw new Error('Cannot remove active profile');
      if (this.preparedRuntime?.descriptor.profileId === profileId)
        throw new Error('Cannot remove prepared profile');
      if (!options.confirmPendingUploads) {
        const pending = await this.pendingUploadCountFor(profileId);
        if (pending > 0) throw this.pendingUploadBlock(pending);
      }
      return this.removeProfileNow(profileId);
    });
  }

  /**
   * Unsynced local rows for one Profile. The active Profile answers from the
   * live PowerSync queue; an inactive Profile is read from its SQLite file
   * without starting a runtime.
   *
   * A queue that cannot be read has an unknown pending count, never zero: the
   * removal and sign-out flows abort instead of deleting offline edits that
   * were never uploaded. Only a Profile that never opened a local database has
   * no queue at all.
   */
  private async pendingUploadCountFor(profileId: string): Promise<number> {
    if (this.activeRuntime?.descriptor.profileId === profileId) {
      try {
        return await getPendingUploadCount();
      } catch (error) {
        throw this.pendingUploadCheckFailed(profileId, error);
      }
    }
    const { dbPath } = createProfilePathResolver(this.sharedResolver.roots, profileId);
    try {
      await fs.promises.access(dbPath);
    } catch (error) {
      // A Profile that never opened a local database has no upload queue.
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return 0;
      throw this.pendingUploadCheckFailed(profileId, error);
    }
    try {
      return await readProfileSqliteSnapshot(dbPath, (db) => countPendingSyncChanges(db));
    } catch (error) {
      throw this.pendingUploadCheckFailed(profileId, error);
    }
  }

  /**
   * The upload queue could not be read, so the pending-edit count is unknown.
   * Removal and sign-out stop here with a retryable failure: treating an
   * unreadable queue as "nothing to sync" would delete offline edits.
   */
  private pendingUploadCheckFailed(profileId: string, cause: unknown): ResultErrorException {
    logger.error('Pending upload check failed; removal aborted', { profileId, error: cause });
    return new ResultErrorException(
      '无法读取待同步改动，已中止操作，请重试',
      'PROFILE_SYNC_CHECK_FAILED',
      undefined,
      { retryable: true },
      undefined,
      cause,
    );
  }

  private pendingUploadBlock(pendingCount: number): ResultErrorException {
    return new ResultErrorException(
      `有 ${pendingCount} 条改动尚未同步，删除将永久丢失`,
      'PROFILE_SYNC_PENDING',
      undefined,
      { pendingCount },
    );
  }

  /**
   * "退出账号" for the active Profile, in one lifecycle-exclusive step.
   *
   * The caller owns the cloud-session hand-off because it must run while the
   * session file still exists; everything after it reuses the existing paths:
   * deactivate (the same routine the old LOCK channel used) and the unified
   * `finishCleanup` removal the chooser's delete already goes through. No
   * second deletion path is introduced here.
   *
   * A removal failure after deactivation is reported as `SIGN_OUT_PARTIAL` so
   * the renderer can leave the now-dead workspace instead of stranding it.
   */
  signOutActiveProfile(
    invalidateCloudSession: (descriptor: ProfileDescriptor) => Promise<void>,
    options: SignOutActiveProfileOptions = {},
  ): Promise<void> {
    return this.runExclusive(async () => {
      const descriptor = this.activeRuntime?.descriptor;
      if (!descriptor) throw new ResultErrorException('当前没有已登录的账号', 'PROFILE_NOT_ACTIVE');
      if (options.expectedProfileId && descriptor.profileId !== options.expectedProfileId)
        throw new ResultErrorException('Profile 已切换，请在当前 Profile 重试', 'PROFILE_CHANGED');
      await this.deactivateProfileNow({}, async () => {
        // Retrying a failed occurrence write can create the first upload debt.
        // A confirmation allows discarding known debt, never an unreadable queue.
        const pending = await this.pendingUploadCountFor(descriptor.profileId);
        if (pending > 0 && !options.confirmPendingUploads) throw this.pendingUploadBlock(pending);
        await invalidateCloudSession(descriptor);
      });
      try {
        // A command admitted before the barrier may have committed during module
        // disposal. Once the DB is closed no writer can race this final snapshot.
        if (!options.confirmPendingUploads) {
          const pending = await this.pendingUploadCountFor(descriptor.profileId);
          if (pending > 0) throw this.pendingUploadBlock(pending);
        }
        await this.removeProfileNow(descriptor.profileId);
      } catch (error) {
        throw new ResultErrorException(
          error instanceof Error ? error.message : 'SIGN_OUT_PARTIAL',
          'SIGN_OUT_PARTIAL',
        );
      }
    });
  }

  private async removeProfileNow(profileId: string): Promise<ProfileRemovalResult> {
    const descriptor = (await this.profileRegistry.list()).find(
      (profile) => profile.profileId === profileId,
    );
    if (!descriptor) {
      // An earlier attempt may have removed the registry entry and left the
      // partition directory behind; cold-start recovery owns that residue.
      return { partitionRemoved: !(await this.cleanup.isPending(profileId)) };
    }
    if (descriptor.profileId === this.activeRuntime?.descriptor.profileId)
      throw new Error('Cannot remove active profile');
    if (descriptor.profileId === this.preparedRuntime?.descriptor.profileId)
      throw new Error('Cannot remove prepared profile');
    return this.finishCleanup(descriptor.profileId);
  }

  private async finishCleanup(profileId: string): Promise<ProfileRemovalResult> {
    return this.cleanup.remove(profileId, () => this.removeProfileArtifacts(profileId));
  }

  /** Idempotent credential/registry removal, shared by live deletion and startup recovery. */
  private async removeProfileArtifacts(profileId: string): Promise<void> {
    await this.runCleanupStep('cloud-session', () => this.cloudSessionStore.remove(profileId));
    await this.runCleanupStep('credential', () => this.passwordStore.remove(profileId));
    await this.runCleanupStep('profile-key', () => this.keyStore.remove(profileId));
    await this.runCleanupStep('remembered-key', () => this.rememberedKeyStore.remove(profileId));
    await this.runCleanupStep('registry', async () => {
      // Share the same in-memory preference as the access IPC. A failed
      // preference write leaves the cleanup marker for cold-start recovery.
      if (this.autoEnterPreference.get() === profileId) this.autoEnterPreference.set(null);
      await this.profileRegistry.remove(profileId);
    });
  }

  private async runCleanupStep(
    stage: ProfileCleanupStage,
    step: () => Promise<void>,
  ): Promise<void> {
    try {
      await step();
    } catch (error) {
      throw wrapProfileCleanupError(stage, error);
    }
  }

  /** These composition callbacks are used only inside runExclusive, never exposed over IPC. */
  async withInactiveLocalAccount<T>(
    profileId: string,
    password: string | undefined,
    read: (descriptor: ProfileDescriptor, paths: ProfilePathResolver) => Promise<T>,
  ): Promise<T> {
    LocalProfileIdSchema.parse(profileId);
    if (
      this.getActiveProfileId() === profileId ||
      this.preparedRuntime?.descriptor.profileId === profileId
    )
      throw new ResultErrorException('SOURCE_PROFILE_ACTIVE', 'SOURCE_PROFILE_ACTIVE');
    if (await this.cleanup.isPending(profileId))
      throw new ResultErrorException('PROFILE_CLEANUP_PENDING', 'PROFILE_CLEANUP_PENDING');
    const profile = (await this.profileRegistry.list()).find(
      (item) => item.profileId === profileId,
    );
    if (!profile || profile.profileKind !== 'local')
      throw new ResultErrorException('SOURCE_NOT_LOCAL_ACCOUNT', 'SOURCE_NOT_LOCAL_ACCOUNT');
    const passwordProtected = await this.passwordStore.hasCredential(profileId);
    let key: Buffer;
    if (passwordProtected) {
      if (password) key = await this.passwordStore.unlock(profileId, password);
      else {
        const remembered = await this.readRememberedKey(profileId);
        if (!remembered)
          throw new ResultErrorException('SOURCE_PASSWORD_REQUIRED', 'SOURCE_PASSWORD_REQUIRED');
        key = remembered;
      }
    } else {
      key = await this.keyStore.unlock(profileId);
    }
    try {
      const paths = createProfilePathResolver(this.sharedResolver.roots, profileId);
      if ((await fs.promises.lstat(paths.profileDir)).isSymbolicLink())
        throw new ResultErrorException('SOURCE_PATH_UNSAFE', 'SOURCE_PATH_UNSAFE');
      return await read(profile, paths);
    } finally {
      key.fill(0);
    }
  }

  async withActiveProfileKey<T>(profileId: string, work: (key: Buffer) => Promise<T>): Promise<T> {
    if (profileId !== this.getActiveProfileId() || !this.activeProfileKey)
      throw new ResultErrorException('PROFILE_CHANGED', 'PROFILE_CHANGED');
    const key = Buffer.from(this.activeProfileKey);
    try {
      return await work(key);
    } finally {
      key.fill(0);
    }
  }

  /** Cleanup caller already holds the lifecycle queue and has proved copy verification. */
  async removeImportedLocalAccount(profileId: string): Promise<void> {
    const descriptor = (await this.profileRegistry.list()).find(
      (item) => item.profileId === profileId,
    );
    if (descriptor?.profileKind !== 'local')
      throw new ResultErrorException('SOURCE_NOT_LOCAL_ACCOUNT', 'SOURCE_NOT_LOCAL_ACCOUNT');
    await this.removeProfileNow(profileId);
  }

  isProfileCleanupPending(profileId: string): Promise<boolean> {
    return this.cleanup.isPending(profileId);
  }

  private async prepareDescriptor(
    descriptor: ProfileDescriptor,
    options?: PrepareProfileOptions,
  ): Promise<PreparedProfileRuntime> {
    options?.signal?.throwIfAborted();
    if (this.preparedUnlockProfileId && this.preparedUnlockProfileId !== descriptor.profileId) {
      this.preparedUnlockKey?.fill(0);
      this.preparedUnlockKey = null;
      this.preparedUnlockProfileId = null;
    }
    const profileResolver = createProfilePathResolver(
      this.sharedResolver.roots,
      descriptor.profileId,
    );
    ensureProfileDirs(profileResolver);
    const snapshotResult = await this.profileSnapshotService.hydrateIfNeeded({
      sharedResolver: this.sharedResolver,
      profileResolver,
      descriptor,
      accessToken: options?.snapshotAccessToken,
    });
    options?.signal?.throwIfAborted();
    if (snapshotResult.metadata) {
      await this.profileRegistry.recordSnapshotHydration(
        descriptor.profileId,
        snapshotResult.metadata,
      );
    }
    options?.signal?.throwIfAborted();
    const db = await openPowerSyncLocalOnly(profileResolver.dbPath);
    // Publish the prepared handle before owner initialization so failures close the DB.
    this.preparedRuntime = {
      descriptor,
      profileResolver,
      db,
      profileAccessContext: new DesktopProfileAccessContext(() => {
        const current = this.activeRuntime ?? this.preparedRuntime;
        return current?.db === db ? this.getCurrentIdentityId() : null;
      }),
    };
    await this.ensureLocalAccount(db, descriptor);
    await this.profileRegistry.markReady(descriptor.profileId);
    logger.info('Profile prepared', {
      profileId: descriptor.profileId,
      snapshotHydrated: snapshotResult.hydrated,
    });
    return this.preparedRuntime;
  }

  private async ensureLocalAccount(
    db: PowerSyncDatabase,
    descriptor: ProfileDescriptor,
  ): Promise<void> {
    const repository = createAccountPowerSyncRepositories(db).accountRepository;
    const existing = await repository.findById(descriptor.localOwnerId);
    if (existing) return;
    const account = Account.create({
      id: descriptor.localOwnerId as Parameters<typeof Account.create>[0]['id'],
      nicknameSeed: descriptor.displayName,
      now: this.accountClock.now(),
    });
    await repository.save(account);
  }

  private async disposePreparedRuntime(): Promise<void> {
    if (this.preparedRuntime) {
      this.preparedRuntime = null;
      this.databaseCleanupRequired = true;
    }
    this.preparedUnlockKey?.fill(0);
    this.preparedUnlockKey = null;
    this.preparedUnlockProfileId = null;
    if (this.databaseCleanupRequired) {
      await shutdownPowerSync();
      this.databaseCleanupRequired = false;
    }
  }
}
