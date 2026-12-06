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
    backgroundColor: '#00000000',
    transparent: true,
    frame: process.platform === 'darwin',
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

  // The renderer paints the surface; retain transparent pixels outside its rounded corners.
  window.setBackgroundColor('#00000000');

  return palette;
}
