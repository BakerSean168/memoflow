import { nativeTheme } from 'electron';
import type { BrowserWindow, BrowserWindowConstructorOptions } from 'electron';

export type DesktopChromeTheme = 'light' | 'dark';

interface DesktopChromePalette {
  background: string;
  foreground: string;
}

export function getDesktopChromePaletteForTheme(theme: DesktopChromeTheme): DesktopChromePalette {
  return theme === 'dark'
    ? {
        background: '#121216',
        foreground: '#fafafa',
      }
    : {
        background: '#ffffff',
        foreground: '#09090b',
      };
}

export function createNativeWindowChromeOptions(): Pick<
  BrowserWindowConstructorOptions,
  | 'autoHideMenuBar'
  | 'backgroundColor'
  | 'title'
  | 'titleBarStyle'
  | 'transparent'
  | 'frame'
  | 'roundedCorners'
> {
  const palette = getDesktopChromePaletteForTheme(
    nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
  );
  const options: Pick<
    BrowserWindowConstructorOptions,
    | 'autoHideMenuBar'
    | 'backgroundColor'
    | 'title'
    | 'titleBarStyle'
    | 'transparent'
    | 'frame'
    | 'roundedCorners'
  > = {
    autoHideMenuBar: true,
    backgroundColor: palette.background,
    transparent: false,
    // Wayland rounded corners use frameless client-side decorations on Linux.
    frame: process.platform !== 'linux',
    roundedCorners: true,
    title: '',
    titleBarStyle: 'hidden',
  };

  return options;
}

export function applyWindowChromeTheme(
  window: BrowserWindow,
  theme: DesktopChromeTheme,
): DesktopChromePalette {
  const palette = getDesktopChromePaletteForTheme(theme);

  window.setBackgroundColor(palette.background);

  return palette;
}
