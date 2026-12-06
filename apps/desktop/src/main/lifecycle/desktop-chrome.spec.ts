import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { applyWindowChromeTheme, createNativeWindowChromeOptions } from './desktop-chrome';

describe('native opaque desktop chrome', () => {
  it('uses an opaque native frame while retaining a custom titlebar and native corner preference', () => {
    const options = createNativeWindowChromeOptions();
    expect(options.transparent).toBe(false);
    expect(options.backgroundColor).toBe('#ffffff');
    expect(options.frame).toBe(true);
    expect(options.roundedCorners).toBe(true);
    expect(options.titleBarStyle).toBe('hidden');
  });
  it('keeps the native backing surface opaque across theme changes', () => {
    const setBackgroundColor = vi.fn();
    const window = { setBackgroundColor } as unknown as BrowserWindow;
    applyWindowChromeTheme(window, 'dark');
    applyWindowChromeTheme(window, 'light');
    expect(setBackgroundColor.mock.calls).toEqual([['#121216'], ['#ffffff']]);
  });
});
