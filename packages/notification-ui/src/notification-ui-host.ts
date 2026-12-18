import { inject, type Component, type InjectionKey, type Ref } from 'vue';
import type { QueryClient, QueryKey } from '@tanstack/vue-query';
import type { NotificationClientPort } from '@memoflow/notification-client';
import type { Result } from '@memoflow/transport-contracts';
import type { PlatformRendererHost } from '@memoflow/ui-host-contracts';

/** Semantic presentation tone vocabulary owned by the host design system. */
export type NotificationSemanticTone =
  | 'primary'
  | 'info'
  | 'success'
  | 'warning'
  | 'destructive'
  | 'muted';

/** Semantic elevation vocabulary owned by the host design system. */
export type NotificationSemanticElevation =
  | 'inset'
  | 'raised'
  | 'floating'
  | 'floating-interactive';

/** Data-driven menu item consumed by the host `ActionableWrapper`. */
export interface NotificationMenuAction {
  key: string;
  testId?: string;
  label: string;
  icon?: Component;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  separator?: boolean;
  handler: () => void;
}

/** Typed server-state invalidation intent for the notification feature cache. */
export interface NotificationInvalidationIntent {
  target: 'notification';
  identityScope: string;
  source: 'mutation' | 'event-bus' | 'sse' | 'powersync' | 'reconnect';
  entityId?: string;
  dedupeKey?: string;
}

/**
 * Single owner of `invalidateQueries` in the renderer. The Notification UI only emits
 * typed intents; the host keeps cache ownership.
 */
export interface NotificationInvalidationDispatcher {
  invalidate(intent: NotificationInvalidationIntent): Promise<void>;
  subscribe(listener: (event: { target: string; identityScope: string }) => void): () => void;
}

/** Canonical, transport-safe notification list query used inside the cache key. */
export interface NotificationListQueryKeyInput {
  page: number;
  limit: number;
  type?: string;
  isRead?: boolean;
  needsAttention?: boolean;
  archiveState?: 'active' | 'archived' | 'all';
  startDate?: string;
  endDate?: string;
}

/** Frozen notification query key factories owned by the renderer server-state platform. */
export interface NotificationQueryKeys {
  all: readonly unknown[];
  identity(identityScope: string): QueryKey;
  lists(identityScope: string): QueryKey;
  list(identityScope: string, query: NotificationListQueryKeyInput): QueryKey;
  details(identityScope: string): QueryKey;
  detail(identityScope: string, id: string): QueryKey;
  unread(identityScope: string): QueryKey;
  attention(identityScope: string): QueryKey;
}

/**
 * Renderer composition dependencies. Platform capabilities come from
 * {@link PlatformRendererHost}; this port only declares the Notification slots.
 */
export interface NotificationUiHost extends PlatformRendererHost {
  NOTIFICATION_SERVICE_KEY: InjectionKey<NotificationClientPort>;
  components: Record<
    | 'ModuleHeader'
    | 'ActionableWrapper'
    | 'ProductSurfaceState'
    | 'ResponsiveSegmentedFilter'
    | 'CapsulePreviewShell'
    | 'CapsulePreviewHeader'
    | 'CapsulePreviewFooter'
    | 'CapsulePreviewState'
    | 'SettingsPropertyRow'
    | 'SettingsSection'
    | 'SettingsStatusBlock',
    Component
  >;
  menuLabel(key: string): string;
  useServerStateRuntime(): {
    queryClient: QueryClient;
    dispatcher: NotificationInvalidationDispatcher;
  };
  notificationQueryKeys: NotificationQueryKeys;
  canonicalizeNotificationListQuery(
    query?: Partial<NotificationListQueryKeyInput>,
  ): NotificationListQueryKeyInput;
  NOTIFICATION_STALE_TIME_MS: number;
  resultQueryFn<T>(fn: () => Promise<Result<T>>): () => Promise<T>;
  semanticToneSurfaceClass(tone: NotificationSemanticTone): string;
  semanticToneBorderClass(tone: NotificationSemanticTone): string;
  semanticElevationClass(elevation: NotificationSemanticElevation): string;
  formatProductRelative(value: number | null | undefined, empty?: string): string;
}

/**
 * Scoped injection key for the Notification renderer host (#1677 决策 2).
 *
 * The host is provided once by the renderer composition root (`app-vue`) and
 * resolved through Vue's provide/inject tree. No module-level mutable singleton
 * is bound any more, so multiple renderer instances and unit tests each own an
 * isolated host.
 */
export const NOTIFICATION_UI_HOST_KEY: InjectionKey<NotificationUiHost> =
  Symbol('NotificationUiHost');

/** Resolve the provided Notification host; throws when mounted outside the composition root. */
export function useNotificationUiHost(): NotificationUiHost {
  const host = inject(NOTIFICATION_UI_HOST_KEY, null);
  if (!host) {
    throw new Error(
      'NotificationUiHost is not provided. Provide it via NOTIFICATION_UI_HOST_KEY in the renderer composition root.',
    );
  }
  return host;
}
