/**
 * Narrow-screen shell fork (Issue #1685 slice 1; Issue #1986 two entries).
 *
 * The authenticated shell entry mounts exactly one shell. The mobile shell only
 * takes over on a non-desktop host below the existing workspace compact
 * breakpoint, so Electron keeps the desktop shell at every width and Web keeps
 * it from 768 CSS px upward.
 *
 * Root-route mapping for the two first-level mobile sections:
 * - `/`                       → business Home
 * - `/?section=me`            → "我"
 *
 * Module deep links (`/goals`, `/tasks`, …) always belong to business. The
 * selection is derived from the committed URL; nothing stores a last section.
 *
 * The mobile shell carries no AI section (Issue #1986 ruling: mobile no longer
 * ships its own AI chat / desktop-pairing UI; use the official T3 Code mobile
 * app instead). A legacy `/?section=ai` URL resolves to business, never to a
 * hidden AI entry.
 *
 * Slice 2 adds the bottom tab bar (我 / 业务), the single-page content area,
 * safe-area padding (top/bottom applied exactly once by the mobile shell) and
 * the bottom bar collapse while a text input is focused. A first-level tab
 * switch replaces the URL, so repeatedly tapping the entries never stacks
 * history. Slices 3–4 landed the two real pages: the business Home (capsule
 * header + 今日概览) and the 「我」 page — no entry is a placeholder any more.
 */
import type { LocationQuery, LocationQueryRaw } from 'vue-router';
import { WORKSPACE_COMPACT_BREAKPOINT } from './panel-geometry';
import { hasDesktopAuthApi } from '../../shared/utils/desktop-auth-recovery';

export type MobileShellSection = 'business' | 'me';

/** Bottom bar order, left to right (issue #1685 spec §2; AI entry removed by #1986). */
export const MOBILE_SHELL_SECTIONS: readonly MobileShellSection[] = ['me', 'business'];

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
  return value === 'me' ? 'me' : 'business';
}

/**
 * Whether a bottom-tab tap should navigate at all.
 *
 * - 切换到另一个入口：总是导航（一级切换用 replace，不堆历史）。
 * - 重按当前入口：只有该入口不在自己的根页时才导航——「业务」在模块页上重按
 *   回到业务 Home（规格 §2「重按业务回 Home」/ §4「模块根回 Home」）；已经在
 *   根页时重按不动，避免重复压栈。
 */
export function shouldNavigateMobileSection(
  current: MobileShellSection,
  next: MobileShellSection,
  options: { atSectionRoot?: boolean } = {},
): boolean {
  if (current !== next) return true;
  return options.atSectionRoot === false;
}

/**
 * Whether tapping a bottom-tab entry should navigate, planned against the
 * navigation in flight rather than the `section` derived from `route`.
 *
 * `route` only updates after a replace commits, so a burst of taps in one tick
 * would otherwise all plan against the stale URL — e.g. 「我」 then 「业务」
 * both end up at `/?section=me` although 「业务」 was the last tap. The URL
 * the router will commit is the last location passed to `router.replace`, so
 * `planned` is the in-flight navigation when there is one and the committed
 * route otherwise. A tap that re-targets it (re-tapping the selected root)
 * adds nothing; any other tap — a first-level switch, or 「业务」 on a module
 * page returning to the Home root — plans a navigation.
 */
export function shouldNavigateMobileSectionTap(
  plannedFullPath: string,
  targetFullPath: string,
): boolean {
  return plannedFullPath !== targetFullPath;
}

/**
 * Keyboard-open detection for the bottom bar (Web layer only).
 *
 * When a text input is focused and the visual viewport shrinks (mobile soft
 * keyboard with `adjustResize` / `interactive-widget=resizes-content`), the
 * shell collapses its bottom bar so the focused input stays visible. A
 * non-text control (button, checkbox) or a viewport that did not shrink
 * (desktop window, hardware keyboard) never collapses the bar.
 */
export interface MobileViewportMetrics {
  layoutHeight: number;
  visualHeight: number | null;
  visualOffsetTop: number | null;
}

export function isMobileKeyboardOpen(metrics: MobileViewportMetrics): boolean {
  if (metrics.visualHeight === null) return false;
  if (!Number.isFinite(metrics.layoutHeight) || !Number.isFinite(metrics.visualHeight)) {
    return false;
  }
  const top = Number.isFinite(metrics.visualOffsetTop)
    ? Math.max(0, metrics.visualOffsetTop ?? 0)
    : 0;
  // The keyboard is inset from the bottom: visual viewport height + its pan
  // offset no longer covers the layout viewport. A small tolerance absorbs
  // fractional rounding and browser chrome so the bar does not flicker.
  const covered = metrics.visualHeight + top - metrics.layoutHeight;
  return covered < -MOBILE_KEYBOARD_HEIGHT_THRESHOLD;
}

/** Minimum height a soft keyboard covers before the bottom bar collapses. */
export const MOBILE_KEYBOARD_HEIGHT_THRESHOLD = 120;

/** Whether a DOM element is a text-entry control that summons a soft keyboard. */
export function isTextEntryElement(element: Element | null): boolean {
  if (!element) return false;
  if (element.tagName === 'TEXTAREA') return !(element as HTMLTextAreaElement).readOnly;
  if (element.tagName === 'INPUT') {
    const input = element as HTMLInputElement;
    if (input.readOnly || input.disabled) return false;
    const type = (input.type || 'text').toLowerCase();
    return (
      type === 'text' ||
      type === 'search' ||
      type === 'url' ||
      type === 'tel' ||
      type === 'email' ||
      type === 'password' ||
      type === 'number'
    );
  }
  return (element as HTMLElement).isContentEditable === true;
}

/**
 * Route location for a first-level mobile section. `business` carries no
 * query so it is exactly the Home URL; 「我」 uses `?section=me`.
 */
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
