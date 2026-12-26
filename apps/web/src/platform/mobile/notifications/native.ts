/**
 * Native notification bridge for the MemoFlow Capacitor shell (#1690 E3-a).
 *
 * Mirrors `MobileNotificationPlugin` (Android). The bridge is intentionally
 * narrow: permission inspection, explicit system permission request, native
 * display/cancel with a stable notification id, opening system notification
 * settings, and sanitized notification-click events.
 *
 * Security boundaries enforced here:
 * - click payloads carry only the business id and account binding id; URLs,
 *   tokens and raw route scripts are rejected or stripped;
 * - identifiers are bounded ASCII tokens so no URL/script can be smuggled;
 * - the notification id is derived deterministically from identity + business
 *   id (same algorithm as the Java plugin), so re-delivery updates in place;
 * - the bridge never touches `window.WebSocket` or auto-requests permission.
 */
import type { CapacitorGlobal } from '../capacitor';

export const MOBILE_NOTIFICATION_PLUGIN_NAME = 'MobileNotification';
export const MOBILE_NOTIFICATION_CHANNEL_ID = 'memoflow_notifications';
export const MOBILE_NOTIFICATION_CLICK_EVENT = 'notificationClick';

const IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;
const STABLE_ID_PREFIX = 'memoflow.notification.v1';
const MAX_TITLE_LENGTH = 256;
const MAX_BODY_LENGTH = 1024;
const TITLE_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/u;
const BODY_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

/** Click payload forwarded to the WebView. Only these two fields are ever exposed. */
export interface NotificationClickPayload {
  readonly businessId: string;
  readonly identityId: string;
}

export interface NativeNotificationShowInput {
  readonly businessId: string;
  readonly identityId: string;
  readonly title: string;
  readonly body: string;
}

export interface ScheduledNotificationBatch {
  readonly identityId: string;
  readonly reminders: readonly (Omit<NativeNotificationShowInput, 'identityId'> & { at: number })[];
}

export interface NativeNotificationCancelInput {
  readonly businessId: string;
  readonly identityId: string;
}

export interface NativeNotificationCancelAllInput {
  readonly identityId: string;
}

/** Raw permission facts reported by the Android plugin; the state model lives in `permission.ts`. */
export interface NativeNotificationPermissionSnapshot {
  readonly supported: boolean;
  readonly runtimePermissionRequired: boolean;
  readonly runtimePermissionGranted: boolean;
  readonly canRequestRuntimePermission: boolean;
  readonly notificationsEnabled: boolean;
  readonly channelEnabled: boolean;
}

export interface NativeNotificationShowResult {
  readonly notificationId: number;
}

/** The bridge contract implemented by `MobileNotificationPlugin`. */
export interface NativeNotificationBridge {
  checkPermission(): Promise<NativeNotificationPermissionSnapshot>;
  requestPermission(): Promise<NativeNotificationPermissionSnapshot>;
  show(input: NativeNotificationShowInput): Promise<NativeNotificationShowResult>;
  replaceScheduled?(batch: ScheduledNotificationBatch): Promise<void>;
  cancel(input: NativeNotificationCancelInput): Promise<void>;
  cancelAllForIdentity(input: NativeNotificationCancelAllInput): Promise<void>;
  openNotificationSettings(): Promise<boolean>;
  /**
   * Subscribe to sanitized notification-click events. Returns the unsubscribe
   * function. Only valid `{ businessId, identityId }` payloads are delivered.
   */
  subscribe(listener: (payload: NotificationClickPayload) => void): () => void;
}

export interface CapacitorNotificationListenerHandle {
  remove(): Promise<void> | void;
}

export interface CapacitorMobileNotificationPluginProxy {
  checkPermission(): Promise<unknown>;
  requestPermission(): Promise<unknown>;
  show(options: NativeNotificationShowInput): Promise<unknown>;
  replaceScheduled?(batch: ScheduledNotificationBatch): Promise<unknown>;
  cancel(options: NativeNotificationCancelInput): Promise<unknown>;
  cancelAllForIdentity(options: NativeNotificationCancelAllInput): Promise<unknown>;
  openNotificationSettings(): Promise<unknown>;
  addListener(
    eventName: typeof MOBILE_NOTIFICATION_CLICK_EVENT,
    listener: (event: unknown) => void,
  ): Promise<CapacitorNotificationListenerHandle> | CapacitorNotificationListenerHandle;
  removeAllListeners?(): Promise<void> | void;
}

/** Same character set and length bound as the Java plugin. */
export function isValidNotificationIdentifier(value: unknown): value is string {
  return typeof value === 'string' && IDENTIFIER_PATTERN.test(value);
}

export function isValidNotificationTitle(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_TITLE_LENGTH) return false;
  return !TITLE_CONTROL_PATTERN.test(trimmed);
}

export function isValidNotificationBody(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BODY_LENGTH) return false;
  return !BODY_CONTROL_PATTERN.test(trimmed);
}

/**
 * Deterministic Android notification id (FNV-1a over
 * `memoflow.notification.v1\0identityId\0businessId`, masked to a positive
 * 31-bit int). Matches `MobileNotificationPlugin.stableNotificationId`.
 */
export function stableNotificationId(identityId: string, businessId: string): number {
  if (!isValidNotificationIdentifier(identityId) || !isValidNotificationIdentifier(businessId)) {
    throw new TypeError('invalid notification identifier');
  }
  const bytes = new TextEncoder().encode(
    `${STABLE_ID_PREFIX}\u0000${identityId}\u0000${businessId}`,
  );
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  const positive = (hash & 0x7fffffff) >>> 0;
  return positive === 0 ? 1 : positive;
}

export function normalizeNotificationShowInput(
  input: NativeNotificationShowInput,
): NativeNotificationShowInput {
  if (
    !isValidNotificationIdentifier(input.businessId) ||
    !isValidNotificationIdentifier(input.identityId)
  ) {
    throw new TypeError('invalid notification identifier');
  }
  if (!isValidNotificationTitle(input.title) || !isValidNotificationBody(input.body)) {
    throw new TypeError('invalid notification text');
  }
  return {
    businessId: input.businessId,
    identityId: input.identityId,
    title: input.title.trim(),
    body: input.body.trim(),
  };
}

/** Accept only `{ businessId, identityId }`; every other native field is dropped. */
export function parseNotificationClickPayload(raw: unknown): NotificationClickPayload | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const businessId = record.businessId;
  const identityId = record.identityId;
  if (!isValidNotificationIdentifier(businessId) || !isValidNotificationIdentifier(identityId)) {
    return null;
  }
  return { businessId, identityId };
}

export function normalizeNotificationPermissionSnapshot(
  raw: unknown,
): NativeNotificationPermissionSnapshot {
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    supported: record.supported === true,
    runtimePermissionRequired: record.runtimePermissionRequired === true,
    runtimePermissionGranted: record.runtimePermissionGranted === true,
    canRequestRuntimePermission: record.canRequestRuntimePermission === true,
    notificationsEnabled: record.notificationsEnabled === true,
    channelEnabled: record.channelEnabled === true,
  };
}

class CapacitorNotificationBridge implements NativeNotificationBridge {
  private readonly listeners = new Set<(payload: NotificationClickPayload) => void>();
  private handles: CapacitorNotificationListenerHandle[] = [];
  private attaching: Promise<void> | undefined;

  constructor(private readonly plugin: CapacitorMobileNotificationPluginProxy) {}

  async checkPermission(): Promise<NativeNotificationPermissionSnapshot> {
    return normalizeNotificationPermissionSnapshot(await this.plugin.checkPermission());
  }

  async requestPermission(): Promise<NativeNotificationPermissionSnapshot> {
    return normalizeNotificationPermissionSnapshot(await this.plugin.requestPermission());
  }

  async show(input: NativeNotificationShowInput): Promise<NativeNotificationShowResult> {
    const normalized = normalizeNotificationShowInput(input);
    await this.plugin.show(normalized);
    return { notificationId: stableNotificationId(normalized.identityId, normalized.businessId) };
  }

  async replaceScheduled({ identityId, reminders }: ScheduledNotificationBatch): Promise<void> {
    if (!this.plugin.replaceScheduled) throw new Error('Scheduled notifications unavailable');
    if (!isValidNotificationIdentifier(identityId)) throw new TypeError('invalid identity');
    const normalized = reminders.map(({ at, ...item }) => {
      if (!Number.isSafeInteger(at) || at <= 0) throw new TypeError('invalid reminder time');
      const { businessId, title, body } = normalizeNotificationShowInput({ ...item, identityId });
      return { businessId, title, body, at };
    });
    await this.plugin.replaceScheduled({ identityId, reminders: normalized });
  }

  async cancel(input: NativeNotificationCancelInput): Promise<void> {
    if (
      !isValidNotificationIdentifier(input.businessId) ||
      !isValidNotificationIdentifier(input.identityId)
    ) {
      throw new TypeError('invalid notification identifier');
    }
    await this.plugin.cancel({
      businessId: input.businessId,
      identityId: input.identityId,
    });
  }

  async cancelAllForIdentity(input: NativeNotificationCancelAllInput): Promise<void> {
    if (!isValidNotificationIdentifier(input.identityId)) {
      throw new TypeError('invalid notification identifier');
    }
    await this.plugin.cancelAllForIdentity({ identityId: input.identityId });
  }

  async openNotificationSettings(): Promise<boolean> {
    const result = await this.plugin.openNotificationSettings();
    if (result !== null && typeof result === 'object') {
      const opened = (result as Record<string, unknown>).opened;
      if (typeof opened === 'boolean') return opened;
    }
    return true;
  }

  subscribe(listener: (payload: NotificationClickPayload) => void): () => void {
    this.listeners.add(listener);
    void this.attach().catch(() => undefined);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) void this.detach();
    };
  }

  private attach(): Promise<void> {
    if (this.attaching) return this.attaching;
    this.attaching = Promise.resolve()
      .then(() =>
        this.plugin.addListener(MOBILE_NOTIFICATION_CLICK_EVENT, (event) => {
          const payload = parseNotificationClickPayload(event);
          if (!payload) return;
          for (const listener of [...this.listeners]) {
            try {
              listener(payload);
            } catch {
              // Listener failures stay local to that listener.
            }
          }
        }),
      )
      .then((handle) => {
        this.handles = [handle];
      })
      .catch((error: unknown) => {
        this.attaching = undefined;
        throw error;
      });
    return this.attaching;
  }

  private async detach(): Promise<void> {
    const handles = this.handles;
    this.handles = [];
    this.attaching = undefined;
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // Removing a listener after the WebView navigated away is best effort.
      }
    }
    try {
      await this.plugin.removeAllListeners?.();
    } catch {
      // Best effort.
    }
  }
}

/**
 * Wrap the Capacitor plugin proxy. Returns `undefined` when the plugin is
 * absent or lacks any required method so plain web builds can no-op/treat
 * notifications as unavailable.
 */
export function createCapacitorNotificationBridge(
  plugin: CapacitorMobileNotificationPluginProxy | undefined,
): NativeNotificationBridge | undefined {
  if (!plugin) return undefined;
  if (
    typeof plugin.checkPermission !== 'function' ||
    typeof plugin.requestPermission !== 'function' ||
    typeof plugin.show !== 'function' ||
    typeof plugin.cancel !== 'function' ||
    typeof plugin.cancelAllForIdentity !== 'function' ||
    typeof plugin.openNotificationSettings !== 'function' ||
    typeof plugin.addListener !== 'function'
  ) {
    return undefined;
  }
  return new CapacitorNotificationBridge(plugin);
}

export function resolveNativeNotificationBridgeFromCapacitor(
  capacitor: CapacitorGlobal | undefined,
): NativeNotificationBridge | undefined {
  const plugin = capacitor?.Plugins?.[MOBILE_NOTIFICATION_PLUGIN_NAME] as
    | CapacitorMobileNotificationPluginProxy
    | undefined;
  return createCapacitorNotificationBridge(plugin);
}
