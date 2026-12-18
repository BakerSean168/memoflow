/**
 * Narrow-screen shell fork (Issue #1685 slice 1).
 *
 * The authenticated shell entry mounts exactly one shell. The mobile shell only
 * takes over on a non-desktop host below the existing workspace compact
 * breakpoint, so Electron keeps the desktop shell at every width and Web keeps
 * it from 768 CSS px upward.
 *
 * Root-route mapping for the three first-level mobile sections:
 * - `/`                       → business Home
 * - `/?section=me`            → "我"
 * - `/?section=ai`            → AI 对话
 *
 * Module deep links (`/goals`, `/tasks`, …) always belong to business. The
 * selection is derived from the committed URL; nothing stores a last section.
 */
import type { LocationQuery, LocationQueryRaw } from 'vue-router';
import { WORKSPACE_COMPACT_BREAKPOINT } from './panel-geometry';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';

export type MobileShellSection = 'business' | 'me' | 'ai';

/** Query key carrying the mobile first-level section; desktop never writes it. */
export const MOBILE_SECTION_QUERY_KEY = 'section';

export function isCompactViewport(viewportWidth: number): boolean {
  if (!Number.isFinite(viewportWidth)) return false;
  return Math.max(0, Math.floor(viewportWidth)) < WORKSPACE_COMPACT_BREAKPOINT;
}

export function shouldUseMobileShell(input: {
  isDesktop: boolean;
  viewportWidth: number;
}): boolean {
  return !input.isDesktop && isCompactViewport(input.viewportWidth);
}

/**
 * Host-level fork used before the desktop shell is created. Reuses the same
 * desktop detection as `AppShell` (`hasDesktopAuthApi`), so the route redirect
 * and the shell host never disagree.
 */
export function isMobileShellWindow(
  host: object | null | undefined = typeof window === 'undefined' ? undefined : window,
): boolean {
  if (typeof window === 'undefined') return false;
  return shouldUseMobileShell({
    isDesktop: hasDesktopAuthApi(host),
    viewportWidth: window.innerWidth,
  });
}

/** Selected mobile section derived from a committed route. */
export function resolveMobileSection(path: string, query: LocationQuery): MobileShellSection {
  if ((path.split('?')[0] ?? path) !== '/') return 'business';
  const raw = query[MOBILE_SECTION_QUERY_KEY];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === 'me' || value === 'ai' ? value : 'business';
}

/** Route location for a first-level mobile section. */
export function mobileSectionLocation(section: MobileShellSection): {
  path: string;
  query: LocationQueryRaw;
} {
  if (section === 'business') return { path: '/', query: {} };
  return { path: '/', query: { [MOBILE_SECTION_QUERY_KEY]: section } };
}

/**
 * Drops mobile-only query state when the desktop shell takes over. Returns
 * `null` when nothing has to change, so widening keeps the current URL
 * untouched on every ordinary business route.
 */
export function withoutMobileSectionQuery(query: LocationQuery): LocationQueryRaw | null {
  if (!(MOBILE_SECTION_QUERY_KEY in query)) return null;
  const next: LocationQueryRaw = {};
  for (const [key, value] of Object.entries(query)) {
    if (key === MOBILE_SECTION_QUERY_KEY || value === undefined) continue;
    next[key] = value;
  }
  return next;
}
