/// <reference lib="dom" />

/**
 * Environment-agnostic presentation preference helpers (Issue #1677 Phase 2c).
 *
 * Moved here from `@memoflow/utils/shared` so the `layer:shared` layer owns the
 * browser-locale/theme presentation primitives and UI packages no longer depend
 * on the `layer:infra` utils package.
 *
 * Residual 1005: sole presentation preference helpers for web auth + app-vue settings.
 * Locale is zh-CN when browser language starts with zh; theme defaults to auto.
 */

export type PresentationLocale = 'zh-CN' | 'en-US';
export type PresentationLocalePreference = PresentationLocale | 'system';
export type PresentationThemeMode = 'light' | 'dark' | 'auto';

export function detectBrowserLocale(): PresentationLocale {
  if (typeof navigator === 'undefined') {
    return 'zh-CN';
  }

  const candidates = [...navigator.languages, navigator.language].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );

  return candidates.some((value) => value.toLowerCase().startsWith('zh')) ? 'zh-CN' : 'en-US';
}

/**
 * Resolves a stored locale preference. The 'system' marker maps to the
 * browser-detected locale; fixed values pass through unchanged.
 */
export function resolvePresentationLocale(
  preference: PresentationLocalePreference,
): PresentationLocale {
  return preference === 'system' ? detectBrowserLocale() : preference;
}

/**
 * Normalizes an untrusted stored locale preference. Fixed values and the
 * follow-system marker pass through; anything unrecognized falls back to the
 * marker so an unreadable value still follows the device.
 */
export function normalizeLocalePreference(value: unknown): PresentationLocalePreference {
  return value === 'system' || value === 'zh-CN' || value === 'en-US' ? value : 'system';
}

export function normalizeLocale(value: unknown): PresentationLocale {
  return value === 'zh-CN' || value === 'en-US' ? value : detectBrowserLocale();
}

export function normalizeTheme(value: unknown): PresentationThemeMode {
  return value === 'light' || value === 'dark' || value === 'auto' ? value : 'auto';
}
