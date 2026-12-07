import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { applyWindowChromeTheme, createNativeWindowChromeOptions } from './desktop-chrome';

describe('native opaque desktop chrome', () => {
  afterEach(() => vi.restoreAllMocks());
  it.each(['linux', 'win32', 'darwin'] as const)(
    'keeps %s opaque and lets Linux use frameless client-side decorations',
    (platform) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      const options = createNativeWindowChromeOptions();
      expect(options.transparent).toBe(false);
      expect(options.backgroundColor).toBe('#ffffff');
      expect(options.frame).toBe(platform !== 'linux');
      expect(options.roundedCorners).toBe(true);
      expect(options.titleBarStyle).toBe('hidden');
    },
  );
  it('keeps the native backing surface opaque across theme changes', () => {
    const setBackgroundColor = vi.fn();
    const window = { setBackgroundColor } as unknown as BrowserWindow;
    applyWindowChromeTheme(window, 'dark');
    applyWindowChromeTheme(window, 'light');
    expect(setBackgroundColor.mock.calls).toEqual([['#121216'], ['#ffffff']]);
  });
});
