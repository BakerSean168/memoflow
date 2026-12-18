// Residual 1005: sole presentation helpers (local dual retired).
import {
  detectBrowserLocale,
  normalizeLocale,
  normalizeLocalePreference,
  normalizeTheme,
  type PresentationLocale,
  type PresentationLocalePreference,
  type PresentationThemeMode,
} from '@memoflow/shared-primitives';

export { normalizeLocale };

export type AuthLocale = PresentationLocale;
export type AuthThemeMode = PresentationThemeMode;

const STORAGE_KEY = 'presentation-preference';

/**
 * The stored preference keeps the follow-system marker; the auth screen
 * renders the device-resolved locale. Reading returns both so callers never
 * have to re-resolve and the marker is never rewritten as a fixed locale.
 */
interface PresentationPreferenceState {
  locale: AuthLocale;
  theme: AuthThemeMode;
}

// Residual 1005: detectBrowserLocale/normalizeLocale/normalizeTheme elevated to @memoflow/shared-primitives (Phase 2c).

function readStoredLocalePreference(): PresentationLocalePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return 'system';
    const parsed = JSON.parse(raw) as { locale?: unknown } | null;
    return normalizeLocalePreference(parsed?.locale);
  } catch {
    return 'system';
  }
}

export function readPresentationPreferenceState(): PresentationPreferenceState {
  if (typeof window === 'undefined') {
    return {
      locale: 'zh-CN',
      theme: 'auto',
    };
  }

  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return {
        locale: detectBrowserLocale(),
        theme: 'auto',
      };
    }

    const parsed = JSON.parse(raw) as { locale?: unknown; theme?: unknown } | null;
    const preference = normalizeLocalePreference(parsed?.locale);
    return {
      // The stored marker resolves to the device locale for display only.
      locale: preference === 'system' ? detectBrowserLocale() : preference,
      theme: normalizeTheme(parsed?.theme),
    };
  } catch {
    return {
      locale: detectBrowserLocale(),
      theme: 'auto',
    };
  }
}

export function writePresentationPreferenceState(
  nextState: Partial<PresentationPreferenceState>,
): PresentationPreferenceState {
  const current = readPresentationPreferenceState();
  const state = { ...current, ...nextState };
  // Persist the preference, not the resolved value: an explicit pick becomes a
  // fixed locale, and an untouched stored follow-system marker survives.
  const storedPreference =
    nextState.locale === undefined
      ? readStoredLocalePreference()
      : normalizeLocalePreference(nextState.locale);

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        locale: storedPreference,
        theme: normalizeTheme(state.theme),
      }),
    );
  }

  return {
    locale: normalizeLocale(state.locale),
    theme: normalizeTheme(state.theme),
  };
}

export function applyAuthTheme(): void {
  if (typeof document === 'undefined') {
    return;
  }

  const root = document.documentElement;
  root.classList.add('dark');
  root.dataset.theme = 'dark';
  root.style.colorScheme = 'dark';
}

export function applyAuthLocale(locale: AuthLocale): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}
