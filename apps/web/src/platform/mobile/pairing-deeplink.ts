/**
 * Mobile pairing deep-link handling (#1690 B2-b3).
 *
 * The desktop QR code encodes `memoflow://pair?code=<MFPAIR1:...>`. Android
 * wakes the Capacitor shell with that URI (cold start via `getLaunchUrl`, warm
 * start via `appUrlOpen`) and this module hands the code to the same strict
 * parser + secure store path used by the guide page's paste input.
 *
 * Pure extraction/validation is separated from the Capacitor listener wiring so
 * cold/warm dispatch can be unit tested without a device. This module never
 * performs network requests or handshakes and never logs invite data.
 */
import type {
  MobilePairingDeepLinkEvent,
  MobilePairingDeepLinkPort,
} from '@memoflow/app-vue/web-core';
import { getCapacitorGlobal } from './capacitor';
import {
  PairingInviteError,
  parsePairingInviteUri,
  presentPairingInviteFailure,
  type PairingInvite,
  type ParsePairingInviteOptions,
  type PairingInviteFailureView,
} from './pairing-invite';

export const PAIRING_DEEP_LINK_SCHEME = 'memoflow';
export const PAIRING_DEEP_LINK_HOST = 'pair';
/** Mobile AI guide section location (mirrors shell-fork's `?section=ai`). */
export const PAIRING_AI_GUIDE_LOCATION = {
  path: '/',
  query: { section: 'ai' },
} as const;

export type PairingDeepLinkOutcome =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'accepted'; readonly invite: PairingInvite }
  | {
      readonly kind: 'failed';
      readonly failure: PairingInviteFailureView;
      readonly error?: PairingInviteError;
    };

/**
 * True only for the pairing deep-link target (`memoflow://pair...`). Any other
 * URI (including the existing `memoflow://auth/device-complete` link) must be
 * ignored by this handler.
 */
export function isPairingDeepLink(uri: unknown): boolean {
  if (typeof uri !== 'string' || uri.length === 0) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === `${PAIRING_DEEP_LINK_SCHEME}:` &&
    url.hostname.toLowerCase() === PAIRING_DEEP_LINK_HOST
  );
}

/**
 * Extract and strictly validate a `memoflow://pair?code=<MFPAIR1:...>` URI.
 * Reuses `parsePairingInviteUri` so no validation rules are duplicated.
 * Non-pair deep links are ignored; malformed/failed pairing links report a
 * classified failure instead of being silently swallowed.
 */
export function resolvePairingDeepLink(
  uri: unknown,
  options: ParsePairingInviteOptions = {},
): PairingDeepLinkOutcome {
  if (!isPairingDeepLink(uri)) return { kind: 'ignored' };
  const result = parsePairingInviteUri(uri as string, options);
  if (result.ok) return { kind: 'accepted', invite: result.invite };
  return {
    kind: 'failed',
    failure: presentPairingInviteFailure(result.error),
    error: result.error,
  };
}

/** Save port matching the guide page's store (invite-like input). */
export interface PairingDeepLinkStore {
  save(invite: PairingInvite, profile?: string): Promise<void>;
}

export interface PairingDeepLinkControllerDeps {
  readonly store: PairingDeepLinkStore;
  readonly notify: (event: MobilePairingDeepLinkEvent) => void;
  readonly navigate: () => void;
  readonly now?: () => number;
  readonly getProfile?: () => string;
}

export interface PairingDeepLinkController {
  handle(uri: unknown): Promise<PairingDeepLinkOutcome>;
}

/**
 * Dispatch a deep link through the same parse + store path as the guide page.
 * Accepted invites are saved before navigating to the AI guide page (which
 * shows `connecting`); failures navigate to the same page so its existing
 * error presentation is shown instead of silently dropping the link.
 */
export function createPairingDeepLinkController(
  deps: PairingDeepLinkControllerDeps,
): PairingDeepLinkController {
  return {
    async handle(uri: unknown): Promise<PairingDeepLinkOutcome> {
      const outcome = resolvePairingDeepLink(uri, { now: deps.now?.() });
      if (outcome.kind === 'ignored') return outcome;
      if (outcome.kind === 'failed') {
        deps.notify({ kind: 'failed', failure: outcome.failure });
        deps.navigate();
        return outcome;
      }
      try {
        await deps.store.save(outcome.invite, deps.getProfile?.());
      } catch {
        const failure: PairingInviteFailureView = { kind: 'format' };
        deps.notify({ kind: 'failed', failure });
        deps.navigate();
        return { kind: 'failed', failure };
      }
      deps.notify({ kind: 'stored' });
      deps.navigate();
      return outcome;
    },
  };
}

interface ListenerHandle {
  remove(): Promise<void> | void;
}

interface CapacitorAppPlugin {
  addListener?(
    eventName: 'appUrlOpen',
    listener: (event: { url?: string }) => void,
  ): Promise<ListenerHandle> | ListenerHandle;
  getLaunchUrl?():
    | Promise<{ url?: string } | null | undefined>
    | { url?: string }
    | null
    | undefined;
}

/**
 * Subscribe to Capacitor's cold-start (`getLaunchUrl`) and warm-start
 * (`appUrlOpen`) deep links. No-op on plain web where the App plugin is absent.
 */
export function startCapacitorPairingDeepLink(deps: PairingDeepLinkControllerDeps): {
  stop(): void;
} {
  const app = getCapacitorGlobal()?.Plugins?.App as CapacitorAppPlugin | undefined;
  if (!app || typeof app.addListener !== 'function') {
    return { stop() {} };
  }
  const controller = createPairingDeepLinkController(deps);
  let listener: Promise<ListenerHandle> | ListenerHandle | null = null;
  try {
    listener = app.addListener('appUrlOpen', (event) => {
      if (typeof event?.url === 'string' && event.url.length > 0) {
        void controller.handle(event.url);
      }
    });
  } catch {
    listener = null;
  }
  if (typeof app.getLaunchUrl === 'function') {
    try {
      void Promise.resolve(app.getLaunchUrl())
        .then((result) => {
          const url = result?.url;
          if (typeof url === 'string' && url.length > 0) void controller.handle(url);
        })
        .catch(() => undefined);
    } catch {
      // Launch URL lookup failure must not break app boot.
    }
  }
  return {
    stop() {
      if (!listener) return;
      void Promise.resolve(listener)
        .then((handle) => handle?.remove?.())
        .catch(() => undefined);
      listener = null;
    },
  };
}

/**
 * Host port implementation consumed by `MobileAiGuidePage`: events emitted
 * while the page is not mounted are kept until `take()` consumes them.
 */
export function createPairingDeepLinkPort(): MobilePairingDeepLinkPort & {
  notify(event: MobilePairingDeepLinkEvent): void;
} {
  const listeners = new Set<(event: MobilePairingDeepLinkEvent) => void>();
  let pending: MobilePairingDeepLinkEvent | null = null;
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    take() {
      const event = pending;
      pending = null;
      return event;
    },
    notify(event) {
      if (listeners.size === 0) {
        pending = event;
        return;
      }
      for (const listener of [...listeners]) listener(event);
    },
  };
}
