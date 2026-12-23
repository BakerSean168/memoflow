/**
 * Notification permission state model for the mobile Capacitor shell
 * (#1690 E3-a).
 *
 * States:
 * - `prompt`      awaiting an explicit "enable system notifications" action
 * - `granted`     native delivery allowed for matching user preferences
 * - `denied`      in-app reminder only; never auto-request system permission
 * - `blocked`     app notification switch or target channel is off; show
 *                 reminder and offer a system settings entry
 * - `unavailable` plain web / plugin missing; in-app reminder only
 *
 * Request timing:
 * Only `requestEnable()` (explicit user action) may call the native runtime
 * permission request. Every other lifecycle entry point — launch, login,
 * account switch, first notification, notification center, foreground resume —
 * only checks state. The device-level requested record is stored outside any
 * account scope and is never cleared by account changes or re-login. After a
 * denial, `requestEnable()` never calls the native request again; the user is
 * directed to `openSettings()`, which opens system notification settings only
 * on explicit user action.
 */
import { getCapacitorGlobal, type CapacitorGlobal } from '../capacitor';
import {
  resolveNativeNotificationBridgeFromCapacitor,
  type NativeNotificationBridge,
  type NativeNotificationPermissionSnapshot,
} from './native';

export type NotificationPermissionState =
  | 'prompt'
  | 'granted'
  | 'denied'
  | 'blocked'
  | 'unavailable';

export type NotificationLifecycleTrigger =
  | 'launch'
  | 'login'
  | 'account-switch'
  | 'first-notification'
  | 'notification-center'
  | 'foreground-resume';

export const NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY =
  'memoflow.notifications.permission.requested.v1';

/** Device-level record; deliberately not scoped by identity or server origin. */
export interface DeviceNotificationRequestStore {
  hasRequested(): boolean;
  markRequested(): void;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function createMemoryDeviceRequestStore(
  initialRequested = false,
): DeviceNotificationRequestStore {
  let requested = initialRequested;
  return {
    hasRequested: () => requested,
    markRequested: () => {
      requested = true;
    },
  };
}

function defaultLocalStorage(): KeyValueStorage | undefined {
  try {
    if (typeof globalThis === 'undefined') return undefined;
    return (globalThis as { localStorage?: KeyValueStorage }).localStorage;
  } catch {
    return undefined;
  }
}

export function createLocalStorageDeviceRequestStore(
  storage: KeyValueStorage | undefined = defaultLocalStorage(),
): DeviceNotificationRequestStore {
  if (!storage) return createMemoryDeviceRequestStore();
  let fallbackRequested = false;
  return {
    hasRequested() {
      if (fallbackRequested) return true;
      try {
        return storage.getItem(NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY) === '1';
      } catch {
        return false;
      }
    },
    markRequested() {
      fallbackRequested = true;
      try {
        storage.setItem(NOTIFICATION_PERMISSION_REQUESTED_STORAGE_KEY, '1');
      } catch {
        // Keep the in-memory fallback so this session still refuses re-requests.
      }
    },
  };
}

/** Pure state derivation shared by checks and requests. */
export function deriveNotificationPermissionState(
  snapshot: NativeNotificationPermissionSnapshot | undefined,
  hasRequestedBefore: boolean,
): NotificationPermissionState {
  if (!snapshot || !snapshot.supported) return 'unavailable';
  if (snapshot.runtimePermissionRequired && !snapshot.runtimePermissionGranted) {
    if (hasRequestedBefore || !snapshot.canRequestRuntimePermission) return 'denied';
    return 'prompt';
  }
  if (!snapshot.notificationsEnabled || !snapshot.channelEnabled) return 'blocked';
  return 'granted';
}

export interface NotificationPermissionReport {
  readonly state: NotificationPermissionState;
  /** True only while the explicit enable action can still trigger the system dialog. */
  readonly canRequest: boolean;
  /** True for denied/blocked states where a settings entry is offered. */
  readonly canOpenSettings: boolean;
  /** True when permission is granted and the user preference allows native delivery. */
  readonly deliveryEnabled: boolean;
  readonly notificationsEnabled: boolean;
  readonly channelEnabled: boolean;
  readonly hasRequestedBefore: boolean;
}

export interface NotificationPermissionChange {
  readonly report: NotificationPermissionReport;
  readonly previousState: NotificationPermissionState | undefined;
  /** True when native delivery becomes available again and preference allows it. */
  readonly deliveryResumed: boolean;
}

export interface NotificationPermissionControllerOptions {
  readonly bridge?: NativeNotificationBridge;
  readonly capacitor?: CapacitorGlobal;
  readonly store?: DeviceNotificationRequestStore;
  /** Defaults to true; E3-b supplies the per-account delivery preference. */
  readonly isDeliveryPreferred?: () => boolean;
}

export class NotificationPermissionController {
  private readonly bridge: NativeNotificationBridge | undefined;
  private readonly store: DeviceNotificationRequestStore;
  private readonly isDeliveryPreferred: () => boolean;
  private readonly listeners = new Set<(change: NotificationPermissionChange) => void>();
  private lastReport: NotificationPermissionReport | undefined;
  private requestInFlight: Promise<NotificationPermissionReport> | undefined;

  constructor(options: NotificationPermissionControllerOptions = {}) {
    this.bridge =
      options.bridge ??
      resolveNativeNotificationBridgeFromCapacitor(options.capacitor ?? getCapacitorGlobal());
    this.store = options.store ?? createLocalStorageDeviceRequestStore();
    this.isDeliveryPreferred = options.isDeliveryPreferred ?? (() => true);
  }

  getLastReport(): NotificationPermissionReport | undefined {
    return this.lastReport;
  }

  subscribe(listener: (change: NotificationPermissionChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Check only; never triggers the system permission dialog. */
  async check(): Promise<NotificationPermissionReport> {
    return this.updateReport(await this.readSnapshot());
  }

  /**
   * Explicit user action ("开启系统通知"). Calls the native permission request
   * at most once per device; after a denial, duplicate or concurrent calls
   * never reach the native request again.
   */
  async requestEnable(): Promise<NotificationPermissionReport> {
    if (this.requestInFlight) return this.requestInFlight;
    const inFlight = this.performRequestEnable().finally(() => {
      this.requestInFlight = undefined;
    });
    this.requestInFlight = inFlight;
    return inFlight;
  }

  /** Explicit user action from a denied/blocked reminder; opens system settings. */
  async openSettings(): Promise<boolean> {
    if (!this.bridge) return false;
    try {
      return await this.bridge.openNotificationSettings();
    } catch {
      return false;
    }
  }

  /** Foreground resume only checks state and may resume matching delivery. */
  async onForegroundResumed(): Promise<NotificationPermissionReport> {
    return this.check();
  }

  /**
   * Single entry point for lifecycle triggers. None of these may auto-request
   * system notification permission.
   */
  async handleLifecycleTrigger(
    trigger: NotificationLifecycleTrigger,
  ): Promise<NotificationPermissionReport> {
    if (trigger === 'foreground-resume') return this.onForegroundResumed();
    return this.check();
  }

  private async performRequestEnable(): Promise<NotificationPermissionReport> {
    const before = await this.readSnapshot();
    const beforeState = deriveNotificationPermissionState(before, this.store.hasRequested());
    if (beforeState !== 'prompt' || this.store.hasRequested()) {
      return this.updateReport(before);
    }
    // Persist before showing the dialog so a crash or dismissal cannot lead to
    // repeated system prompts across restarts, account switches or re-login.
    this.store.markRequested();
    const after = await this.requestSnapshot();
    return this.updateReport(after);
  }

  private async readSnapshot(): Promise<NativeNotificationPermissionSnapshot | undefined> {
    if (!this.bridge) return undefined;
    try {
      return await this.bridge.checkPermission();
    } catch {
      return undefined;
    }
  }

  private async requestSnapshot(): Promise<NativeNotificationPermissionSnapshot | undefined> {
    if (!this.bridge) return undefined;
    try {
      return await this.bridge.requestPermission();
    } catch {
      return await this.readSnapshot();
    }
  }

  private updateReport(
    snapshot: NativeNotificationPermissionSnapshot | undefined,
  ): NotificationPermissionReport {
    const hasRequestedBefore = this.store.hasRequested();
    const state = deriveNotificationPermissionState(snapshot, hasRequestedBefore);
    const preferred = this.isDeliveryPreferred();
    const report: NotificationPermissionReport = {
      state,
      canRequest: state === 'prompt' && !hasRequestedBefore,
      canOpenSettings: state === 'denied' || state === 'blocked',
      deliveryEnabled: state === 'granted' && preferred,
      notificationsEnabled: snapshot?.notificationsEnabled === true,
      channelEnabled: snapshot?.channelEnabled === true,
      hasRequestedBefore,
    };
    const previousState = this.lastReport?.state;
    const deliveryResumed =
      previousState !== undefined &&
      previousState !== 'granted' &&
      state === 'granted' &&
      preferred;
    this.lastReport = report;
    if (previousState !== state || deliveryResumed) {
      const change: NotificationPermissionChange = {
        report,
        previousState,
        deliveryResumed,
      };
      for (const listener of [...this.listeners]) {
        try {
          listener(change);
        } catch {
          // Listener failures stay local to that listener.
        }
      }
    }
    return report;
  }
}

export function createNotificationPermissionController(
  options: NotificationPermissionControllerOptions = {},
): NotificationPermissionController {
  return new NotificationPermissionController(options);
}
