import { onScopeDispose, watch } from 'vue';
import { WindowChannels } from '@memoflow/desktop-contracts';
import {
  normalizeAccent,
  usePresentationPreferenceStore,
} from '../stores/presentation-preference-store';
import { useSettingUiHost, type SettingThemePort } from '../setting-ui-host';

// Residual 907: inline electronAPI dual retired — DesktopAuthApi sole invoke-api shape.
// Residual 913: host access via getDesktopAuthApi (no Window & electronAPI cast dual).

type ThemeMode = 'light' | 'dark' | 'auto';

const DARK_CLASS = 'dark';
const MEDIA_QUERY = '(prefers-color-scheme: dark)';

function resolveThemeMode(theme: ThemeMode): 'light' | 'dark' {
  if (theme === 'auto') {
    return window.matchMedia(MEDIA_QUERY).matches ? 'dark' : 'light';
  }

  return theme;
}

function syncDesktopWindowChrome(theme: 'light' | 'dark', host: SettingThemePort): void {
  void host.getDesktopAuthApi(window)?.invoke?.(WindowChannels.SYNC_CHROME_THEME, theme);
}

/**
 * Applies the theme to the document root and syncs the desktop window chrome.
 *
 * `applyThemeMode` is a pure module-level helper: it cannot read a component
 * scope, so the caller passes the narrow host port it already holds
 * (`SettingThemePort`). The composition roots pass the host they just
 * installed; `useThemeSync` passes the host it resolved from the injection
 * tree (#1677 决策 2). The host argument is required so the window-chrome
 * sync can never be silently skipped.
 */
export function applyThemeMode(
  theme: ThemeMode | string | null | undefined,
  host: SettingThemePort,
): void {
  const safeTheme: ThemeMode =
    theme === 'dark' || theme === 'light' || theme === 'auto' ? theme : 'auto';
  const resolvedTheme = resolveThemeMode(safeTheme);
  const root = document.documentElement;

  root.classList.toggle(DARK_CLASS, resolvedTheme === 'dark');
  root.dataset.theme = resolvedTheme;
  root.style.colorScheme = resolvedTheme;
  syncDesktopWindowChrome(resolvedTheme, host);
}

/** Writes the accent to `data-accent`; brand gold is written explicitly too. */
export function applyAccent(accent: unknown): void {
  document.documentElement.dataset.accent = normalizeAccent(accent);
}

export function useThemeSync() {
  // The host is resolved inside the composable so it binds to the caller's
  // component scope instead of a module-level singleton (#1677 决策 2).
  const settingHost = useSettingUiHost();
  const store = usePresentationPreferenceStore();
  const mediaQuery = window.matchMedia(MEDIA_QUERY);

  const syncTheme = () => {
    applyThemeMode(store.theme, settingHost);
  };

  const syncAccent = () => {
    applyAccent(store.resolveActiveAccent());
  };

  syncTheme();
  syncAccent();

  watch(
    () => store.theme,
    () => {
      syncTheme();
      syncAccent();
    },
  );
  watch(() => store.accent, syncAccent);
  watch([() => store.lightAccent, () => store.darkAccent], syncAccent);

  const handleSystemThemeChange = () => {
    if (store.theme === 'auto') {
      syncTheme();
      syncAccent();
    }
  };

  mediaQuery.addEventListener('change', handleSystemThemeChange);
  onScopeDispose(() => {
    mediaQuery.removeEventListener('change', handleSystemThemeChange);
  });

  return {
    syncTheme,
    syncAccent,
  };
}
