/**
 * Mobile notification delivery adapter (#1690 E3-b).
 *
 * Implements the existing `NotificationChannelDeliverer` contract so the
 * durable notification worker can present notifications locally on mobile
 * without creating a second Notification Fact:
 *
 * - keeps the InApp inbox Fact intact;
 * - deduplicates by `identityId + notificationId + deliveryId`;
 * - respects read state, notification preferences, quiet hours (DND), and
 *   a startup cutoff so historical unread items never flood on boot;
 * - calls the native bridge only when permission is `granted`;
 * - degrades `prompt` / `denied` / `blocked` / `unavailable` (and native show
 *   failures) to the in-app reminder banner and returns `{ status: 'suppressed' }`
 *   so the outbox receipt is never recorded as a native delivery success;
 * - invalidates in-flight callbacks when the active identity changes;
 * - sanitizes native exceptions so messages/tokens/URLs/stacks never leak.
 *
 * Scope: first version handles local notification presentation while the app is
 * running. It does not claim killed-process background sync, exact alarms, or
 * remote push.
 */
import type {
  INotificationPreferenceRepository,
  NotificationChannelDeliverer,
} from '@memoflow/notification/mobile';
import type { NotificationChannelType } from '@memoflow/notification-contracts';
import { isValidNotificationIdentifier, type NativeNotificationBridge } from './native';
import type { NotificationPermissionController, NotificationPermissionState } from './permission';
import {
  extractT3ApprovalNotificationTargetFromNotification,
  type T3ApprovalNotificationTargetRegistry,
} from '../t3/notification-target';
import {
  sanitizeBannerBody,
  sanitizeBannerTitle,
  sanitizeNotificationError,
  type MobileNotificationPresentation,
} from './presentation';

type DeliverParams = Parameters<NotificationChannelDeliverer['deliver']>;
type DeliverNotification = DeliverParams[0];
type DeliverTarget = DeliverParams[1];
type DeliverContext = DeliverParams[2];

const MAX_DEDUP_KEYS = 2_000;
const MAX_NATIVE_TITLE_LENGTH = 256;
const MAX_NATIVE_BODY_LENGTH = 1_024;
const NATIVE_TITLE_CONTROL_RE = /[\u0000-\u001f\u007f]+/gu;
const NATIVE_BODY_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/gu;

export interface MobileNotificationHost {
  readonly presentation: MobileNotificationPresentation;
  readonly permissionController: NotificationPermissionController;
  readonly bridge?: NativeNotificationBridge;
  readonly approvalTargetRegistry?: Pick<T3ApprovalNotificationTargetRegistry, 'register'>;
}

let registeredHost: MobileNotificationHost | null = null;

export function setMobileNotificationHost(host: MobileNotificationHost | null): void {
  registeredHost = host;
}

export function getMobileNotificationHost(): MobileNotificationHost | null {
  return registeredHost;
}

export function buildDeliveryDedupKey(
  identityId: string,
  notificationId: string,
  deliveryId: string,
): string {
  return `${identityId}\u0000${notificationId}\u0000${deliveryId}`;
}

function normalizeNativeTitle(raw: string): string {
  const cleaned = raw.replace(NATIVE_TITLE_CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return 'MemoFlow';
  return cleaned.length > MAX_NATIVE_TITLE_LENGTH
    ? cleaned.slice(0, MAX_NATIVE_TITLE_LENGTH).trim() || 'MemoFlow'
    : cleaned;
}

function normalizeNativeBody(raw: string, fallbackTitle: string): string {
  const cleaned = raw.replace(NATIVE_BODY_CONTROL_RE, ' ').trim();
  if (!cleaned) return fallbackTitle;
  return cleaned.length > MAX_NATIVE_BODY_LENGTH
    ? cleaned.slice(0, MAX_NATIVE_BODY_LENGTH).trim() || fallbackTitle
    : cleaned;
}

function extractCreatedAtMs(notification: DeliverNotification): number | null {
  const candidate = (notification as { createdAt?: unknown }).createdAt;
  if (candidate instanceof Date) {
    const ms = candidate.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  if (typeof candidate === 'string' && candidate.trim()) {
    const ms = Date.parse(candidate);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function extractNotificationId(notification: DeliverNotification): string {
  const id = (notification as { id?: unknown }).id;
  return typeof id === 'string' ? id : String(id ?? '');
}

function extractNotificationTitle(notification: DeliverNotification): string {
  const title = (notification as { title?: unknown }).title;
  return typeof title === 'string' ? title : '';
}

function extractNotificationContent(notification: DeliverNotification): string {
  const content = (notification as { content?: unknown }).content;
  return typeof content === 'string' ? content : '';
}

function extractWorkflowKey(notification: DeliverNotification): string | null {
  const key = (notification as { workflowKey?: unknown }).workflowKey;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

function extractIsRead(notification: DeliverNotification): boolean {
  const candidate = notification as { isRead?: unknown; readAt?: unknown };
  if (candidate.isRead === true) return true;
  return candidate.readAt !== null && candidate.readAt !== undefined;
}

function preferenceChannelForTarget(channelType: string): NotificationChannelType {
  const lower = channelType.toLowerCase();
  if (lower === 'push') return 'Push';
  return 'Desktop';
}

function suppressionReasonForPermission(state: NotificationPermissionState): string {
  if (state === 'denied') return 'permission-denied';
  if (state === 'blocked') return 'system-blocked';
  if (state === 'prompt') return 'permission-prompt';
  return 'native-unavailable';
}

export interface CreateMobileNotificationDelivererOptions {
  readonly bridge?: NativeNotificationBridge;
  readonly permissionController: NotificationPermissionController;
  readonly presentation: MobileNotificationPresentation;
  readonly preferenceRepository?: INotificationPreferenceRepository;
  readonly approvalTargetRegistry?: Pick<T3ApprovalNotificationTargetRegistry, 'register'>;
  readonly getIdentityId: () => string | null;
  readonly now?: () => number;
  readonly bootCutoffMs?: number;
  readonly onWarn?: (message: string, detail: { readonly code: string }) => void;
}

export interface MobileNotificationDeliverer extends NotificationChannelDeliverer {
  resetForIdentity(cutoffMs?: number): void;
  hasHandled(identityId: string, notificationId: string, deliveryId: string): boolean;
}

export function createMobileNotificationDeliverer(
  options: CreateMobileNotificationDelivererOptions,
): MobileNotificationDeliverer {
  const now = options.now ?? (() => Date.now());
  const warn = options.onWarn ?? ((message, detail) => console.warn(message, detail));
  const handled = new Map<string, 'native' | 'in-app'>();
  let lastIdentityId: string | null = options.getIdentityId() || null;
  let baselineMs = options.bootCutoffMs ?? now();

  const rememberHandled = (key: string, mode: 'native' | 'in-app'): void => {
    handled.set(key, mode);
    if (handled.size > MAX_DEDUP_KEYS) {
      const oldest = handled.keys().next().value;
      if (oldest !== undefined) handled.delete(oldest);
    }
  };

  const syncIdentityScope = (): string | null => {
    const current = options.getIdentityId();
    const normalized = current && current.trim() ? current : null;
    if (normalized !== lastIdentityId) {
      lastIdentityId = normalized;
      baselineMs = now();
      options.presentation.syncIdentity(normalized);
    }
    return normalized;
  };

  const checkPreferenceAndDnd = async (
    notification: DeliverNotification,
    identityId: string,
    target: DeliverTarget,
  ): Promise<string | null> => {
    if (!options.preferenceRepository) return null;
    let preference;
    try {
      preference = await options.preferenceRepository.findByIdentityId(identityId);
    } catch {
      return null;
    }
    if (!preference) return null;

    if (preference.quietHours?.isActiveAt(new Date(now()))) {
      return 'dnd-active';
    }

    const prefChannel = preferenceChannelForTarget(target.channelType);
    if (preference.getGlobalChannel(prefChannel) === false) {
      return 'preference-disabled';
    }

    const workflowKey = extractWorkflowKey(notification);
    if (workflowKey) {
      const groupKey = workflowKey.split('.')[0];
      if (
        groupKey &&
        preference.getWorkflowChannelOverride(`${groupKey}.general`, prefChannel) === false
      ) {
        return 'preference-disabled';
      }
      if (preference.getWorkflowChannelOverride(workflowKey, prefChannel) === false) {
        return 'preference-disabled';
      }
    }
    return null;
  };

  return {
    resetForIdentity(cutoffMs?: number) {
      lastIdentityId = options.getIdentityId() || null;
      baselineMs = cutoffMs ?? now();
    },
    hasHandled(identityId: string, notificationId: string, deliveryId: string): boolean {
      return handled.has(buildDeliveryDedupKey(identityId, notificationId, deliveryId));
    },
    async deliver(
      notification: DeliverNotification,
      target: DeliverTarget,
      context: DeliverContext,
    ): Promise<void | { status: 'suppressed'; reason: string }> {
      const activeIdentity = syncIdentityScope();
      if (!activeIdentity || activeIdentity !== context.identityId) {
        return { status: 'suppressed', reason: 'stale-identity' };
      }

      const notificationId = extractNotificationId(notification);
      const dedupKey = buildDeliveryDedupKey(
        context.identityId,
        notificationId,
        context.deliveryId,
      );
      if (handled.has(dedupKey)) {
        return { status: 'suppressed', reason: 'duplicate-delivery' };
      }

      if (extractIsRead(notification)) {
        return { status: 'suppressed', reason: 'already-read' };
      }

      const createdAtMs = extractCreatedAtMs(notification);
      if (createdAtMs !== null && createdAtMs < baselineMs) {
        return { status: 'suppressed', reason: 'historical-unread' };
      }

      const preferenceSuppression = await checkPreferenceAndDnd(
        notification,
        context.identityId,
        target,
      );
      if (syncIdentityScope() !== context.identityId) {
        return { status: 'suppressed', reason: 'stale-identity' };
      }
      if (preferenceSuppression) {
        return { status: 'suppressed', reason: preferenceSuppression };
      }

      let permissionState: NotificationPermissionState = 'unavailable';
      try {
        const report = await options.permissionController.check();
        permissionState = report.state;
      } catch (cause) {
        warn('[mobile-notification] permission check failed', {
          code: sanitizeNotificationError(cause),
        });
        permissionState = 'unavailable';
      }

      if (syncIdentityScope() !== context.identityId) {
        return { status: 'suppressed', reason: 'stale-identity' };
      }
      if (handled.has(dedupKey)) {
        return { status: 'suppressed', reason: 'duplicate-delivery' };
      }

      const rawTitle = extractNotificationTitle(notification);
      const rawContent = extractNotificationContent(notification);
      const bannerTitle = sanitizeBannerTitle(rawTitle);
      const bannerBody = sanitizeBannerBody(rawContent);

      // Register notificationId <-> approval target ONLY when the trusted
      // notification object carries a structured `t3-approval` target.
      if (options.approvalTargetRegistry) {
        const approvalTarget = extractT3ApprovalNotificationTargetFromNotification(
          notification,
          context.identityId,
        );
        if (
          approvalTarget &&
          approvalTarget.identityId === context.identityId &&
          approvalTarget.notificationId === notificationId
        ) {
          options.approvalTargetRegistry.register(approvalTarget);
        }
      }

      const degradeToInApp = (reason: string): { status: 'suppressed'; reason: string } => {
        rememberHandled(dedupKey, 'in-app');
        options.presentation.showInApp({
          dedupKey,
          identityId: context.identityId,
          notificationId,
          title: bannerTitle,
          body: bannerBody,
        });
        return { status: 'suppressed', reason };
      };

      if (permissionState !== 'granted' || !options.bridge) {
        return degradeToInApp(suppressionReasonForPermission(permissionState));
      }

      if (
        !isValidNotificationIdentifier(context.identityId) ||
        !isValidNotificationIdentifier(notificationId)
      ) {
        return degradeToInApp('invalid-identifier');
      }

      const nativeTitle = normalizeNativeTitle(rawTitle);
      const nativeBody = normalizeNativeBody(rawContent, nativeTitle);
      try {
        await options.bridge.show({
          businessId: notificationId,
          identityId: context.identityId,
          title: nativeTitle,
          body: nativeBody,
        });
        rememberHandled(dedupKey, 'native');
        return undefined;
      } catch (cause) {
        warn('[mobile-notification] native delivery failed', {
          code: sanitizeNotificationError(cause),
        });
        if (syncIdentityScope() !== context.identityId) {
          return { status: 'suppressed', reason: 'stale-identity' };
        }
        return degradeToInApp('native-show-failed');
      }
    },
  };
}
