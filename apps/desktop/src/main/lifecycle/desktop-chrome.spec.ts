import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { applyWindowChromeTheme, createNativeWindowChromeOptions } from './desktop-chrome';

describe('rounded desktop chrome', () => {
  it('retains transparent outer corners with native rounding enabled', () => {
    const options = createNativeWindowChromeOptions();
    expect(options.transparent).toBe(true);
    expect(options.backgroundColor).toBe('#00000000');
    expect(options.roundedCorners).toBe(true);
    expect(options.titleBarStyle).toBe('hidden');
  });
  it('does not paint over the rounded renderer corners when the theme changes', () => {
    const setBackgroundColor = vi.fn();
    const window = { setBackgroundColor } as unknown as BrowserWindow;
    applyWindowChromeTheme(window, 'dark');
    applyWindowChromeTheme(window, 'light');
    expect(setBackgroundColor.mock.calls).toEqual([['#00000000'], ['#00000000']]);
  });
});
