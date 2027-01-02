/**
 * Mobile Task offline composition root (#1688 M1-B).
 *
 * Boots inside the bundled Capacitor WebView before the Vue app mounts:
 * 1. opens a per-server/per-profile/per-identity SQLite file with the locked
 *    `@powersync/capacitor` driver and the shared desktop `PowerSyncAppSchema`;
 * 2. composes the transport-neutral Task module with PowerSync repositories;
 * 3. attaches the Bearer connector only while foreground + online (no
 *    background heartbeat), reconnecting on foreground/network recovery;
 * 4. turns local `watch` emissions into the existing query invalidation intents
 *    so the Task UI refreshes from the local database.
 */
import { PowerSyncDatabase } from '@powersync/capacitor';
import {
  createTaskModule,
  createTaskPowerSyncRepositories,
  createTaskRuntimeContribution,
  type TaskModuleInstance,
} from '@memoflow/task/mobile';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';

import { getCapacitorGlobal } from '../capacitor';
import type { WebRuntime } from '../runtime';
import { getWebServerStateRuntime } from '../../server-state';
import { mobileDatabaseFilename } from './db-filename';
import { resolveGoalDraftScope } from '../goal-draft-scope';
import { MobilePowerSyncConnector, type MobilePowerSyncSessionInvalidEvent } from './connector';
import { error } from '@memoflow/transport-contracts/result';
import type { composeTaskGoal } from './compose-task-goal';
import type { composeRoutine } from './compose-routine';
import type { composeGoal } from './compose-goal';
import type { composeSchedule } from './compose-schedule';
import type { composeNotification } from './compose-notification';
import type { composeLabel } from './compose-label';
import type { LocalRemindersRuntime } from './compose-local-reminders';
import { OfflineResourceScope } from './offline-resource-scope';
import { boundIdentity } from './offline-context';
import { createOfflineTaskClient } from './offline-task-client';
import {
  createMobileTimeContextMonitor,
  createMobileUserTimeContextPort,
} from './mobile-time-context';

/** Tables whose committed rows change the identity-scoped Label catalog (#1689 F1-b). */
export const LABEL_WATCH_TABLES = ['labels', 'goal_labels', 'task_labels'] as const;

/**
 * Watch SQL per label table. The link tables carry no timestamp columns, so
 * their projection selects the tracked business-key columns instead.
 * 每个 Label 表的监听 SQL；关联表没有时间戳列，投影选取业务键列。
 */
export function labelWatchSql(table: (typeof LABEL_WATCH_TABLES)[number]): string {
  return table === 'labels'
    ? 'SELECT id, name, updated_at FROM labels ORDER BY id'
    : `SELECT ${table === 'goal_labels' ? 'goal_id' : 'task_plan_id'}, label_id FROM ${table} ORDER BY id`;
}

export interface MobileTaskStartupTiming {
  readonly dbFilename: string;
  readonly dbOpenMs: number;
  readonly taskFactoryMs: number;
  readonly watchFirstFrameMs: number | null;
  readonly mobileOfflineInitMs: number;
  readonly bootStartedAt: number | null;
  readonly totalSinceBootMs: number | null;
  readonly runtimeInitMs?: number;
  readonly authSessionMs?: number;
  readonly appReadyMs?: number;
}

/** Payload for a PowerSync-notified explicit session invalidation. */
export interface MobileOfflineSessionInvalidEvent {
  /** Identity the connector was acting for when the 401 arrived. */
  readonly identityId: string;
  readonly operation: 'fetch-credentials' | 'upload';
  readonly observedAt: number;
}

export type MobileOfflineSessionInvalidListener = (event: MobileOfflineSessionInvalidEvent) => void;

export interface MobileTaskOfflineRuntime {
  readonly db: PowerSyncDatabase;
  readonly electronDb: IElectronDatabase;
  readonly dbFilename: string;
  readonly taskClient: ReturnType<typeof createOfflineTaskClient>;
  readonly goalClient?: Awaited<ReturnType<typeof composeGoal>>['client'];
  readonly routineClient?: ReturnType<typeof composeRoutine>['client'];
  readonly scheduleClient?: Awaited<ReturnType<typeof composeSchedule>>['client'];
  readonly notificationClient?: Awaited<ReturnType<typeof composeNotification>>['client'];
  readonly labelClient?: Awaited<ReturnType<typeof composeLabel>>['client'];
  readonly localReminders?: LocalRemindersRuntime;
  readonly scheduleReminders?: {
    enabled(id: string): boolean;
    setEnabled(id: string, enabled: boolean): Promise<boolean>;
  };
  readonly taskInstance: TaskModuleInstance;
  readonly startupTiming: MobileTaskStartupTiming;
  isConnected(): boolean;
  isForeground(): boolean;
  isOnline(): boolean;
  requestSync(reason?: string): void;
  getPendingUploadCount(): Promise<number>;
  /** Read-only Goal draft isolation scope matching the opened local database (#1689 F3). */
  getGoalDraftScope(): string | null;
  /**
   * Subscribe to explicit session-invalid notifications from the PowerSync
   * connector (HTTP 401 only; offline/timeout/5xx never notify). Events for a
   * superseded identity are dropped before reaching the listener. Returns an
   * unsubscribe function; disposal also releases every listener (E3-b
   * notification state is released with the runtime).
   */
  onSessionInvalid(listener: MobileOfflineSessionInvalidListener): () => void;
  /** Release every session-invalid listener and dispose the runtime. */
  shutdown(): Promise<void>;
}

export interface InitMobileTaskOfflineOptions {
  readonly runtime: WebRuntime;
  readonly getIdentityId: () => string;
  readonly profile?: string;
  readonly bootStartedAt?: number | null;
  readonly localRemindersEnabled?: boolean;
  readonly now?: () => number;
}

declare global {
  interface Window {
    __memoflowMobileStartupTiming?: MobileTaskStartupTiming;
  }
}

let currentRuntime: MobileTaskOfflineRuntime | null = null;

function log(message: string, details?: unknown): void {
  if (details === undefined) console.info(`[mobile-task-offline] ${message}`);
  else console.info(`[mobile-task-offline] ${message}`, details);
}

function warn(message: string, error: unknown): void {
  console.warn(`[mobile-task-offline] ${message}`, error);
}

function asElectronDatabase(db: PowerSyncDatabase): IElectronDatabase {
  return {
    execute: (sql, parameters) => db.execute(sql, parameters),
    getAll: <T>(sql: string, parameters?: unknown[]) => db.getAll<T>(sql, parameters),
    getOptional: <T>(sql: string, parameters?: unknown[]) => db.getOptional<T>(sql, parameters),
    get: <T>(sql: string, parameters?: unknown[]) => db.get<T>(sql, parameters),
    writeTransaction: <T>(callback: (tx: IElectronDatabaseTransaction) => Promise<T>) =>
      db.writeTransaction((tx) => callback(tx as unknown as IElectronDatabaseTransaction)),
    watch: (sql, parameters, options) =>
      db.watch(sql, parameters, options) as AsyncIterable<{
        rows?: { _array?: readonly Record<string, unknown>[] };
      }>,
  };
}

interface CapacitorAppPlugin {
  addListener?(
    eventName: 'appStateChange',
    listener: (state: { isActive: boolean }) => void,
  ): Promise<{ remove(): Promise<void> | void }> | { remove(): Promise<void> | void };
}

interface ListenerHandle {
  remove(): Promise<void> | void;
}

function addCapacitorAppListener(listener: (isActive: boolean) => void): ListenerHandle | null {
  const app = getCapacitorGlobal()?.Plugins?.App as CapacitorAppPlugin | undefined;
  if (!app || typeof app.addListener !== 'function') return null;
  try {
    const handle = app.addListener('appStateChange', (state) => listener(state.isActive));
    return {
      remove() {
        return Promise.resolve(handle)
          .then((resolved) => resolved?.remove?.())
          .catch(() => undefined);
      },
    };
  } catch {
    return null;
  }
}

// Serialize database ownership changes, including logout during an asynchronous open.
let transition = Promise.resolve();
function enqueueTransition<T>(operation: () => Promise<T>): Promise<T> {
  const result = transition.then(operation);
  transition = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function initMobileTaskOffline(options: InitMobileTaskOfflineOptions) {
  const identity = options.getIdentityId();
  return enqueueTransition(async () =>
    identity === options.getIdentityId() ? openOffline(options) : null,
  );
}

async function openOffline(
  options: InitMobileTaskOfflineOptions,
): Promise<MobileTaskOfflineRuntime | null> {
  const resources = new OfflineResourceScope();
  try {
    return await createOfflineRuntime(options, resources);
  } catch (cause) {
    await resources.close().catch((cleanupError) => warn('startup rollback failed', cleanupError));
    throw cause;
  }
}

async function createOfflineRuntime(
  options: InitMobileTaskOfflineOptions,
  resources: OfflineResourceScope,
): Promise<MobileTaskOfflineRuntime | null> {
  const initStartedAt = performance.now();
  const identityAtBoot = options.getIdentityId();
  if (!identityAtBoot.trim()) {
    await currentRuntime?.shutdown();
    return null;
  }
  const isGuest = options.runtime.mode === 'bundled' && options.runtime.selection.kind === 'guest';
  const serverBaseUrl = options.runtime.selection.baseUrl ?? options.runtime.authBaseUrl;
  const profile = options.profile ?? 'default';
  const dbFilename = await mobileDatabaseFilename({
    serverBaseUrl,
    profile,
    identityId: identityAtBoot,
    guest: isGuest,
  });
  if (currentRuntime?.dbFilename === dbFilename && currentRuntime.getGoalDraftScope())
    return currentRuntime;
  await currentRuntime?.shutdown();
  if (options.getIdentityId() !== identityAtBoot) return null;
  const goalDraftScope = resolveGoalDraftScope({
    mode: 'mobile',
    serverBaseUrl,
    profile,
    identityId: identityAtBoot,
    guest: isGuest,
  });

  const dbOpenStartedAt = performance.now();
  // Dynamic import keeps the shared schema package out of the eager web bundle.
  const schemaModule = await import('@memoflow/powersync-schema');
  const db = new PowerSyncDatabase({
    schema: schemaModule.PowerSyncAppSchema,
    database: { dbFilename },
  } as unknown as ConstructorParameters<typeof PowerSyncDatabase>[0]);
  resources.defer(() => db.close());
  await db.init();
  const dbOpenMs = Math.round((performance.now() - dbOpenStartedAt) * 100) / 100;

  const factoryStartedAt = performance.now();
  const electronDb = asElectronDatabase(db);
  let disposed = false;
  const activeIdentity = boundIdentity(identityAtBoot, options.getIdentityId);
  const identityScope = () => (disposed ? '' : activeIdentity());
  resources.onClosing = () => {
    disposed = true;
  };
  const userTimeContextPort = createMobileUserTimeContextPort(electronDb, identityScope);
  const initialTimeContext = await userTimeContextPort.getUserTimeContext(identityAtBoot);
  let goal: Awaited<ReturnType<typeof composeGoal>> | undefined;
  const repositories = createTaskPowerSyncRepositories(electronDb, async (tx, identity, source) => {
    const { retractTaskContribution } = await import('./compose-task-goal');
    await retractTaskContribution(tx, identity, source);
  });
  const taskInstance = createTaskModule({
    taskPlanRepository: repositories.taskPlanRepository,
    taskOccurrenceRepository: repositories.taskOccurrenceRepository,
    taskWriteTransactionRunner: repositories.taskWriteTransactionRunner,
    userTimeContextPort,
    goalReadPort: {
      async getKeyResultMeasurementContext(goalId, keyId, identity) {
        if (!goal) return error('SERVICE_UNAVAILABLE', 'Goal unavailable offline');
        return goal.api.getKeyResultMeasurementContext(goalId, keyId, identity);
      },
    },
    runtimeContributions: [createTaskRuntimeContribution()],
  });
  resources.defer(() => taskInstance.dispose());
  await taskInstance.start();
  const taskFactoryMs = Math.round((performance.now() - factoryStartedAt) * 100) / 100;

  /** Session-invalid listeners registered by the host wiring. */
  const sessionInvalidListeners = new Set<MobileOfflineSessionInvalidListener>();

  // db.connect can reject credentials before bootstrap binds its first listener.
  let awaitingHost = true;
  let earlyInvalid: MobilePowerSyncSessionInvalidEvent | undefined;
  const notifySessionInvalid = (event: MobilePowerSyncSessionInvalidEvent): void => {
    if (disposed) return;
    const activeIdentity = identityScope();
    const eventIdentity = event.identityId?.trim() ?? '';
    // Reject late events from a superseded identity: A's late 401 must not
    // invalidate B's session.
    if (!activeIdentity || !eventIdentity || eventIdentity !== activeIdentity) return;
    if (awaitingHost) {
      earlyInvalid ??= event;
      return;
    }
    const payload: MobileOfflineSessionInvalidEvent = {
      identityId: activeIdentity,
      operation: event.operation,
      observedAt: event.observedAt,
    };
    for (const listener of [...sessionInvalidListeners]) {
      try {
        listener(payload);
      } catch (error) {
        warn('session-invalid listener failed', error);
      }
    }
  };

  const connector = isGuest
    ? null
    : new MobilePowerSyncConnector({
        apiBaseUrl: options.runtime.apiBaseUrl,
        getAccessToken: async () => options.runtime.getToken(),
        guardedTables: new Set(schemaModule.POWERSYNC_VERSION_GUARDED_TABLES),
        getIdentityId: () => identityScope() || null,
        onSessionInvalid: notifySessionInvalid,
      });

  let foreground = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  let online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  let connected = false;
  let lifecycleTail: Promise<void> = Promise.resolve();
  let watchFirstFrameResolve: (() => void) | null = null;
  const watchFirstFrame = new Promise<void>((resolve) => {
    watchFirstFrameResolve = resolve;
  });
  let watchFirstFrameSettled = false;

  let routine: ReturnType<typeof composeRoutine> | undefined;
  let schedule: Awaited<ReturnType<typeof composeSchedule>> | undefined;
  let notification: Awaited<ReturnType<typeof composeNotification>> | undefined;
  let linkage: ReturnType<typeof composeTaskGoal> | undefined;
  let label: Awaited<ReturnType<typeof composeLabel>> | undefined;
  const localRemindersEnabled = options.localRemindersEnabled === true;
  let localReminders: LocalRemindersRuntime | undefined;
  let backgroundReminders:
    | ReturnType<typeof import('./background-reminders').createBackgroundReminders>
    | undefined;
  let reminderOwnershipClosed = false;
  let notificationTickReady = !localRemindersEnabled;
  let inFlightNotificationTick: Promise<void> | null = null;
  let notificationTickQueued = false;
  resources.onClosing = () => {
    disposed = true;
    reminderOwnershipClosed = true;
    notificationTickReady = false;
    notificationTickQueued = false;
    localReminders?.ownershipPolicy.close();
    sessionInvalidListeners.clear();
  };
  resources.defer(() => goal?.dispose());
  resources.defer(() => linkage?.dispose());
  resources.defer(() => schedule?.dispose());
  resources.defer(() => notification?.dispose());
  resources.defer(() => routine?.dispose());
  resources.defer(() => label?.dispose());

  const runNotificationTick = (): Promise<void> => {
    if (disposed || !notification || !notificationTickReady) {
      return inFlightNotificationTick ?? Promise.resolve();
    }
    if (inFlightNotificationTick) {
      notificationTickQueued = true;
      return inFlightNotificationTick;
    }
    const activeNotification = notification;
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        do {
          notificationTickQueued = false;
          if (disposed || !notificationTickReady) break;
          await activeNotification.tick();
        } while (notificationTickQueued && !disposed && notificationTickReady);
      } catch (cause) {
        warn('notification tick failed', cause);
      } finally {
        if (inFlightNotificationTick === run) inFlightNotificationTick = null;
      }
    })();
    inFlightNotificationTick = run;
    return run;
  };

  const invalidate = (
    target:
      | 'task-plan'
      | 'task-occurrence'
      | 'goal-home'
      | 'routine-upcoming'
      | 'schedule-calendar'
      | 'notification'
      | 'label-catalog',
    source: 'powersync' | 'reconnect' | 'mutation',
  ) => {
    const state = getWebServerStateRuntime();
    const identity = identityScope();
    if (!state || !identity) return;
    void state.dispatcher
      .invalidate({ target, identityScope: identity, source })
      .catch((error) => warn(`invalidate ${target} failed`, error));
  };

  const invalidateTask = (source: 'powersync' | 'reconnect') => {
    invalidate('task-plan', source);
    invalidate('task-occurrence', source);
  };

  const markWatchFirstFrame = () => {
    if (watchFirstFrameSettled) return;
    watchFirstFrameSettled = true;
    watchFirstFrameResolve?.();
  };

  const watchAbort = new AbortController();
  const watchTasks: Promise<void>[] = [];
  resources.defer(async () => {
    watchAbort.abort();
    await Promise.allSettled(watchTasks);
  });
  const startWatch = (
    sql: string,
    module: 'task' | 'goal' | 'schedule' | 'notification' | 'label' | 'time' = 'task',
    parameters: unknown[] = [],
  ) => {
    const watching = (async () => {
      let first = true;
      try {
        for await (const _frame of db.watch(sql, parameters, { signal: watchAbort.signal })) {
          if (watchAbort.signal.aborted) break;
          if (module === 'time') {
            void timeContextMonitor.refresh();
            continue;
          }
          if (module === 'task') markWatchFirstFrame();
          if (!first) {
            if (module === 'schedule' || sql.includes('FROM notification_preferences'))
              void backgroundReminders?.update(!foreground);
            if (module === 'task') {
              invalidateTask('powersync');
              goal?.scheduleDetailRefresh();
            } else if (module === 'goal') {
              invalidate('goal-home', 'powersync');
              goal?.scheduleDetailRefresh();
            } else if (module === 'schedule') invalidate('schedule-calendar', 'powersync');
            else if (module === 'label') invalidate('label-catalog', 'powersync');
            else {
              invalidate('notification', 'powersync');
              if (sql.includes('FROM notifications') && notificationTickReady) {
                void runNotificationTick();
              }
            }
          }
          first = false;
        }
      } catch (error) {
        if (!watchAbort.signal.aborted) warn(`${module} watch failed`, error);
      } finally {
        if (module === 'task') markWatchFirstFrame();
      }
    })();
    watchTasks.push(watching);
  };
  startWatch('SELECT id, version, updated_at, deleted_at FROM task_plans ORDER BY id');
  startWatch('SELECT id, version, updated_at, deleted_at FROM task_occurrences ORDER BY id');

  const syncNow = () => {
    if (isGuest || !connector || disposed || !foreground || !online) return;
    const activeConnector = connector;
    lifecycleTail = lifecycleTail.then(async () => {
      if (!identityScope() || !foreground || !online || connected) return;
      try {
        await db.connect(activeConnector);
        connected = true;
        log('sync connector attached', { online, foreground });
        invalidateTask('reconnect');
        if (goal) {
          invalidate('goal-home', 'reconnect');
          goal.scheduleDetailRefresh();
        }
        routine?.reconnect();
        if (schedule) invalidate('schedule-calendar', 'reconnect');
        if (notification) invalidate('notification', 'reconnect');
        if (label) invalidate('label-catalog', 'reconnect');
      } catch (error) {
        connected = false;
        warn('sync connect failed; local database stays available', error);
      }
    });
  };

  const pauseSync = () => {
    lifecycleTail = lifecycleTail.then(async () => {
      if (!connected) return;
      try {
        await db.disconnect();
        log('sync connector detached');
      } catch (error) {
        warn('sync disconnect failed', error);
      } finally {
        connected = false;
      }
    });
  };

  resources.defer(async () => {
    await lifecycleTail;
    if (connected) await db.disconnect();
    connected = false;
  });
  const requestSync = (reason?: string) => {
    if (reason) log(`sync requested (${reason})`);
    syncNow();
  };
  try {
    const [{ composeGoal }, { composeTaskGoal }] = await Promise.all([
      import('./compose-goal'),
      import('./compose-task-goal'),
    ]);
    goal = await composeGoal(electronDb, userTimeContextPort, identityScope, requestSync);
    linkage = composeTaskGoal(electronDb, identityScope, async () => {
      invalidate('goal-home', 'powersync');
      await goal?.refreshDetail();
    });
    await linkage.setForeground(foreground);
  } catch (cause) {
    await linkage?.dispose();
    linkage = undefined;
    goal?.dispose();
    goal = undefined;
    warn('Goal offline initialization failed; Task remains available', cause);
  }
  if (goal) {
    startWatch('SELECT id, version, updated_at, deleted_at FROM goals ORDER BY id', 'goal');
    for (const table of ['key_results', 'goal_records', 'goal_reviews']) {
      startWatch(`SELECT id, updated_at FROM ${table} ORDER BY id`, 'goal');
    }
  }
  const requestScheduleSync = () => {
    syncNow();
    if (schedule) invalidate('schedule-calendar', 'mutation');
  };
  try {
    const { composeSchedule } = await import('./compose-schedule');
    schedule = await composeSchedule(electronDb, identityScope, requestScheduleSync);
  } catch (cause) {
    warn('Schedule offline initialization failed; Task and Goal remain available', cause);
  }
  if (schedule) {
    startWatch('SELECT id, version, updated_at FROM schedules ORDER BY id', 'schedule');
  }
  const requestNotificationSync = () => {
    syncNow();
    if (notification) invalidate('notification', 'mutation');
  };
  let notificationHost:
    | ReturnType<typeof import('../notifications/delivery').getMobileNotificationHost>
    | undefined;
  resources.defer(() => notificationHost?.presentation.clearForIdentity());
  try {
    const [{ composeNotification }, deliveryModule] = await Promise.all([
      import('./compose-notification'),
      import('../notifications/delivery'),
    ]);
    notificationHost = deliveryModule.getMobileNotificationHost();
    notificationHost?.presentation.syncIdentity(identityScope());
    notificationHost?.presentation.setForeground(foreground);
    const activeHost = notificationHost;
    notification = await composeNotification(
      electronDb,
      userTimeContextPort,
      identityScope,
      requestNotificationSync,
      activeHost
        ? {
            createDeliverer: ({ preferenceRepository }) =>
              deliveryModule.createMobileNotificationDeliverer({
                bridge: activeHost.bridge,
                permissionController: activeHost.permissionController,
                presentation: activeHost.presentation,
                preferenceRepository,
                getIdentityId: identityScope,
                ...(options.now ? { now: options.now } : {}),
              }),
            startWorker: !localRemindersEnabled,
            deferLocalNotificationGate: localRemindersEnabled,
          }
        : localRemindersEnabled
          ? { startWorker: false, deferLocalNotificationGate: true }
          : undefined,
    );
  } catch (cause) {
    warn(
      'Notification offline initialization failed; Task, Goal and Schedule remain available',
      cause,
    );
  }
  if (notification) {
    startWatch('SELECT id, version, updated_at FROM notifications ORDER BY id', 'notification');
    startWatch(
      'SELECT id, version, updated_at FROM notification_preferences ORDER BY id',
      'notification',
    );
    startWatch('SELECT id, occurred_at FROM notification_interactions ORDER BY id', 'notification');
  }

  try {
    const { composeRoutine } = await import('./compose-routine');
    routine = composeRoutine(electronDb, identityScope, requestSync, invalidate);
  } catch (cause) {
    warn('Routine offline initialization failed; existing modules remain available', cause);
  }

  // #1689 F1-b：Label 离线装配与目录/关联表监听。局部初始化失败只降级 Label 域，
  // 不拖垮 Task/Goal/Schedule/Notification/Routine 五个核心域；访客禁止 HTTP 回退。
  try {
    const { composeLabel } = await import('./compose-label');
    label = await composeLabel(electronDb, { now: () => Date.now() }, identityScope, requestSync);
  } catch (cause) {
    label = undefined;
    warn('Label offline initialization failed; existing modules remain available', cause);
  }
  if (label) {
    for (const table of LABEL_WATCH_TABLES) {
      startWatch(labelWatchSql(table), 'label');
    }
  }

  resources.defer(() => inFlightNotificationTick);
  resources.defer(() => backgroundReminders?.dispose());
  resources.defer(() => localReminders?.dispose());
  if (localRemindersEnabled && notification) {
    try {
      const { composeMobileLocalReminders } = await import('./compose-local-reminders');
      if (notificationHost?.bridge?.replaceScheduled) {
        const { createBackgroundReminders } = await import('./background-reminders');
        backgroundReminders = createBackgroundReminders({
          db: electronDb,
          host: notificationHost,
          preferences: notification.preferenceRepository,
          identity: identityAtBoot,
          database: dbFilename,
          now: options.now ?? Date.now,
          owned: () => !disposed && !!localReminders?.ownershipPolicy.isOwned(identityAtBoot),
        });
        // The initial refresh runs after ownership is established.
      }
      localReminders = composeMobileLocalReminders({
        onUpcomingRoutines: backgroundReminders?.setRoutines,
        db: electronDb,
        identityAtBoot,
        getIdentityId: identityScope,
        getCurrentIdentityId: () => (disposed ? '' : options.getIdentityId()),
        profile: options.profile,
        isGuest,
        userTimeContextPort,
        notificationRequestedWriter: notification.requestedWriter,
        runtimeContextStore: routine?.runtimeContextStore,
        subscribeRoutineChanges: routine?.subscribeChanges,
        isActive: () => foreground && !disposed,
        isOwnershipClosed: () => disposed || reminderOwnershipClosed,
        onWithdrawn: () => invalidate('notification', 'powersync'),
        now: options.now,
      });
      notification.setAllowsLocalNotification(localReminders.allowsNotification);
      if (localReminders.ownershipPolicy.isOwned(identityAtBoot)) {
        await localReminders.start();
        await backgroundReminders?.update(!foreground);
      }
      if (!disposed) {
        notificationTickReady = true;
        if (notificationHost) {
          await runNotificationTick();
          if (!disposed) notification.start();
        }
      }
    } catch (cause) {
      await backgroundReminders?.dispose();
      backgroundReminders = undefined;
      await localReminders?.dispose().catch(() => undefined);
      localReminders = undefined;
      notification.setAllowsLocalNotification(undefined);
      notificationTickReady = !disposed;
      if (!disposed && notificationHost) {
        notification.start();
      }
      warn('Local reminders initialization failed; existing modules remain available', cause);
    }
  }

  const timeContextMonitor = createMobileTimeContextMonitor({
    initialContext: initialTimeContext,
    port: userTimeContextPort,
    getIdentityId: identityScope,
    isActive: () => foreground && !disposed,
    onError: (cause) => warn('time context refresh failed', cause),
    async onChanged() {
      invalidateTask('powersync');
      invalidate('goal-home', 'powersync');
      invalidate('routine-upcoming', 'powersync');
      invalidate('schedule-calendar', 'powersync');
      invalidate('notification', 'powersync');
      goal?.scheduleDetailRefresh();
      await localReminders?.wake();
      await backgroundReminders?.update(!foreground);
    },
  });
  resources.defer(() => timeContextMonitor.dispose());
  startWatch(
    "SELECT id, payload, revision FROM user_preference_records WHERE identity_id = ? AND namespace = 'regional'",
    'time',
    [identityAtBoot],
  );

  const onForegroundChange = (isActive: boolean) => {
    const next = isActive;
    if (next === foreground) return;
    foreground = next;
    if (next) void timeContextMonitor.refresh();
    void linkage?.setForeground(next);
    notificationHost?.presentation.setForeground(next);
    void backgroundReminders?.update(!next);
    if (localReminders) {
      if (next) {
        void localReminders
          .start()
          .then(() => {
            if (!disposed && notificationTickReady && notificationHost) {
              return runNotificationTick();
            }
            return undefined;
          })
          .catch((cause) => warn('local reminders resume failed', cause));
      } else {
        void localReminders.stop().catch((cause) => warn('local reminders stop failed', cause));
      }
    }
    if (foreground && online) syncNow();
    else if (!foreground) pauseSync();
  };

  const onVisibilityChange = () => {
    onForegroundChange(document.visibilityState !== 'hidden');
  };
  const onOnline = () => {
    online = true;
    void linkage?.drain();
    if (foreground) syncNow();
  };
  const onOffline = () => {
    online = false;
    pauseSync();
  };

  const appListener = addCapacitorAppListener(onForegroundChange);
  resources.defer(() => appListener?.remove());
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
    resources.defer(() => document.removeEventListener('visibilitychange', onVisibilityChange));
  }
  if (typeof window !== 'undefined') {
    const onFocus = () => {
      void timeContextMonitor.refresh();
    };
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    resources.defer(() => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    });
  }

  const taskClient = createOfflineTaskClient({
    instance: taskInstance,
    goalApi: goal?.api,
    drainGoal: linkage?.drain,
    planRepository: repositories.taskPlanRepository,
    occurrenceRepository: repositories.taskOccurrenceRepository,
    userTimeContextPort,
    getIdentityId: identityScope,
    onMutation: () => syncNow(),
  });

  // Start sync only when foreground + online; offline boot stays local-only.
  syncNow();

  // Record the first watch frame without blocking startup beyond a short budget.
  const watchStartedAt = performance.now();
  await Promise.race([watchFirstFrame, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
  const watchFirstFrameMs =
    watchFirstFrameSettled && !disposed
      ? Math.round((performance.now() - watchStartedAt) * 100) / 100
      : null;

  const mobileOfflineInitMs = Math.round((performance.now() - initStartedAt) * 100) / 100;
  const startupTiming: MobileTaskStartupTiming = {
    dbFilename,
    dbOpenMs,
    taskFactoryMs,
    watchFirstFrameMs,
    mobileOfflineInitMs,
    bootStartedAt: options.bootStartedAt ?? null,
    totalSinceBootMs:
      typeof options.bootStartedAt === 'number' && options.bootStartedAt >= 0
        ? Math.round((performance.now() - options.bootStartedAt) * 100) / 100
        : null,
  };
  if (typeof window !== 'undefined') window.__memoflowMobileStartupTiming = startupTiming;
  log('ready', startupTiming);

  const runtime: MobileTaskOfflineRuntime = {
    db,
    electronDb,
    dbFilename,
    taskClient,
    goalClient: goal?.client,
    routineClient: routine?.client,
    scheduleClient: schedule?.client,
    notificationClient: notification?.client,
    labelClient: label?.client,
    localReminders,
    scheduleReminders: backgroundReminders?.schedule,
    taskInstance,
    startupTiming,
    isConnected: () => connected && !!identityScope() && (db.currentStatus?.connected ?? true),
    isForeground: () => foreground,
    isOnline: () => online,
    requestSync,
    getGoalDraftScope: () => (identityScope() ? goalDraftScope : null),
    onSessionInvalid(listener) {
      if (disposed) return () => {};
      sessionInvalidListeners.add(listener);
      awaitingHost = false;
      const pending = earlyInvalid;
      earlyInvalid = undefined;
      if (pending) notifySessionInvalid(pending);
      return () => {
        sessionInvalidListeners.delete(listener);
      };
    },
    async getPendingUploadCount() {
      const row = await db.get<{ count: number }>(
        "SELECT COUNT(*) AS count FROM ps_crud WHERE json_extract(data, '$.type') NOT IN ('accounts', 'ai_conversation_attention', 'ai_provider_configs', 'ai_provider_onboarding_sessions', 'ai_provider_secrets', 'ai_local_agent_connections', 'ai_local_conversations', 'ai_local_conversation_items', 'ai_local_mcp_clients', 'ai_local_gateway_audit', 'task_goal_outbox')",
      );
      return typeof row?.count === 'number' ? row.count : 0;
    },
    shutdown() {
      if (currentRuntime === runtime) currentRuntime = null;
      return resources.close();
    },
  };
  if (!identityScope()) {
    await runtime.shutdown();
    return null;
  }
  currentRuntime = runtime;
  return runtime;
}

export function getMobileTaskOfflineRuntime(): MobileTaskOfflineRuntime | null {
  return currentRuntime;
}

export async function shutdownMobileTaskOffline(): Promise<void> {
  await enqueueTransition(async () => currentRuntime?.shutdown());
}
