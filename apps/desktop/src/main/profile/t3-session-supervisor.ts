import {
  openDesktopT3,
  type T3ProfileConnection,
  type T3ServiceActivityReport,
} from '../runtime/t3-profile';
import type { DesktopPerformanceSettings } from '../lifecycle/desktop-performance-settings';
import type { ProfileDescriptor } from './profile-registry';
import type { ProfilePathResolver } from '../paths';
import type { PowerSyncDatabase } from '@powersync/node';
import { createLogger } from '@memoflow/utils/logger';
const logger = createLogger('T3SessionSupervisor');

export interface T3ActiveProfile {
  readonly descriptor: ProfileDescriptor;
  readonly profileResolver: ProfilePathResolver;
  readonly db: PowerSyncDatabase;
}
export interface T3SessionHost {
  active(): T3ActiveProfile | null;
  generation(): number;
  signingOut(): boolean;
  remoteAccessEnabled(profileId: string): boolean;
}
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

export class T3SessionSupervisor {
  private t3?: T3SessionOwner;
  private t3Stopping?: Promise<void>;
  private t3IdleTimer?: ReturnType<typeof setTimeout>;
  private t3IdleGeneration = 0;
  private t3ServiceSlept = false;
  private t3ServiceOperations = 0;
  private t3ViewPresence: () => boolean = () => false;
  private performance: DesktopPerformanceSettings | null = null;
  private disposePerformance: (() => void) | undefined;
  constructor(
    private readonly host: T3SessionHost,
    private readonly open: typeof openDesktopT3 = openDesktopT3,
  ) {}
  get connection(): T3ProfileConnection | undefined {
    return this.t3?.connection;
  }
  get hasSession(): boolean {
    return this.t3 !== undefined;
  }
  async waitForStop(): Promise<void> {
    await this.t3Stopping;
  }
  async stop(): Promise<void> {
    this.clearT3IdleTimer();
    this.t3ServiceSlept = false;
    const owner = this.t3;
    this.t3 = undefined;
    if (owner) await this.releaseT3Owner(owner);
    await this.t3Stopping;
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
    const active = this.host.active();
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
    const active = this.host.active();
    if (
      !active ||
      active.descriptor.profileId !== owner.profileId ||
      this.host.generation() !== owner.profileGeneration
    ) {
      return 'profile-changed';
    }
    if (this.host.signingOut()) return 'signing-out';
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
            this.host.generation() === owner.profileGeneration &&
            this.host.active()?.descriptor.profileId === owner.profileId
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

  async withT3Operation<T>(operation: () => Promise<T>): Promise<T> {
    this.t3ServiceOperations += 1;
    this.noteT3Activity();
    try {
      return await operation();
    } finally {
      this.t3ServiceOperations -= 1;
      this.noteT3Activity();
    }
  }

  /** Managed T3 server child PIDs for on-demand memory attribution. */
  getManagedT3Processes(): { pid: number; role: string }[] {
    const pid = this.t3?.connection?.processId;
    return typeof pid === 'number' && pid > 0 ? [{ pid, role: 't3-server' }] : [];
  }

  /** Only an unlocked, still-current Profile can obtain a T3 session. */
  async openT3Session(expectedProfileId: string): Promise<T3ProfileConnection> {
    const active = this.host.active();
    if (!active || this.host.signingOut() || active.descriptor.profileId !== expectedProfileId) {
      throw new Error('Profile 已切换或未解锁');
    }
    return this.withT3Operation(() => this.ensureT3Session(active));
  }

  private async ensureT3Session(active: T3ActiveProfile): Promise<T3ProfileConnection> {
    // A stop in progress owns the dying child. Wait for its handles to close,
    // then every concurrent caller shares one fresh single-flight startup.
    while (this.t3Stopping) {
      await this.t3Stopping;
      if (this.host.active() !== active || this.host.signingOut())
        throw new Error('Profile 已切换');
    }
    if (!this.t3) {
      const abort = new AbortController();
      const generation = this.host.generation();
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
      const pending = this.open(active.profileResolver.profileDir, abort.signal, active.db, {
        profileId: active.descriptor.profileId,
        identityId: active.descriptor.localOwnerId,
        remoteAccessEnabled: this.host.remoteAccessEnabled(active.descriptor.profileId),
        isCurrent: () =>
          this.host.active() === active &&
          this.host.generation() === generation &&
          !this.host.signingOut() &&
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
    if (this.host.active() !== active || this.host.signingOut()) throw new Error('Profile 已切换');
    return session;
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
}
