import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_T3_WEBVIEW_PROFILE_ID,
  MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT,
  MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT,
  MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT,
  MOBILE_T3_WEBVIEW_PLUGIN_NAME,
  T3_WEBVIEW_PROFILE_NAME_PREFIX,
  createCapacitorT3WebViewBridge,
  isValidT3WebViewProfileId,
  normalizeT3WebViewBounds,
  normalizeT3WebViewOrigin,
  resolveNativeT3WebViewBridgeFromCapacitor,
  sanitizeT3WebViewEventUrl,
  type CapacitorMobileT3WebViewPluginProxy,
  type T3WebViewEvent,
} from './native-webview';

function createFakePluginProxy() {
  const listeners = new Map<string, (payload: unknown) => void>();
  const remove = vi.fn(async () => undefined);
  const removeAllListeners = vi.fn(async () => undefined);
  const proxy: CapacitorMobileT3WebViewPluginProxy = {
    open: vi.fn(async (options) => ({
      origin: options.origin ?? 'http://192.168.1.20:3773',
      profileName: `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${options.profileId ?? DEFAULT_T3_WEBVIEW_PROFILE_ID}`,
      visible: options.visible ?? true,
      reused: false,
      canGoBack: false,
    })),
    updateBounds: vi.fn(async () => undefined),
    show: vi.fn(async () => ({ visible: true })),
    hide: vi.fn(async () => ({ visible: false })),
    goBack: vi.fn(async () => ({ handled: true, canGoBack: false })),
    close: vi.fn(async () => undefined),
    clearProfile: vi.fn(async (options) => ({
      cleared: true,
      profileName: `${T3_WEBVIEW_PROFILE_NAME_PREFIX}${options.profileId ?? DEFAULT_T3_WEBVIEW_PROFILE_ID}`,
      isolated: true,
      supported: true,
    })),
    addListener: vi.fn((eventName, listener) => {
      listeners.set(eventName, listener);
      return Promise.resolve({ remove });
    }),
    removeAllListeners,
  };
  return { proxy, listeners, remove, removeAllListeners };
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('MobileT3WebView helpers', () => {
  it('normalizes plain http(s) origins and omits default ports', () => {
    expect(normalizeT3WebViewOrigin('https://desktop.tailnet.ts.net:443')).toBe(
      'https://desktop.tailnet.ts.net',
    );
    expect(normalizeT3WebViewOrigin('http://192.168.1.20:80/')).toBe('http://192.168.1.20');
    expect(normalizeT3WebViewOrigin('http://192.168.1.20:3773')).toBe('http://192.168.1.20:3773');
    expect(normalizeT3WebViewOrigin('http://[fd00::1]:3773')).toBe('http://[fd00::1]:3773');
  });

  it('rejects malformed origins, credentials, paths, queries and non-http schemes', () => {
    const rejected = [
      '',
      'ftp://192.168.1.20:3773',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'https://user:pass@desktop.tailnet.ts.net',
      'https://desktop.tailnet.ts.net/pair',
      'https://desktop.tailnet.ts.net?token=abc',
      'https://desktop.tailnet.ts.net#token=abc',
      'https://desktop.tailnet.ts.net:0',
      'https://desktop.tailnet.ts.net:70000',
      'https://desktop.tailnet.ts.net\\@evil.test',
      'https://desktop.tailnet.ts.net:',
      'http://192.168.1.20:3773\n',
    ];
    for (const candidate of rejected) {
      expect(normalizeT3WebViewOrigin(candidate), candidate).toBeNull();
    }
  });

  it('validates isolated profile ids and rejects Chromium Default casing variants', () => {
    expect(isValidT3WebViewProfileId('default')).toBe(true);
    expect(isValidT3WebViewProfileId('identity_1.alpha-2')).toBe(true);
    expect(isValidT3WebViewProfileId('Default')).toBe(false);
    expect(isValidT3WebViewProfileId('DEFAULT')).toBe(false);
    expect(isValidT3WebViewProfileId('')).toBe(false);
    expect(isValidT3WebViewProfileId('bad/id')).toBe(false);
    expect(isValidT3WebViewProfileId('has space')).toBe(false);
    expect(isValidT3WebViewProfileId('x'.repeat(65))).toBe(false);
  });

  it('normalizes positive finite bounds and rejects invalid geometry', () => {
    expect(normalizeT3WebViewBounds({ x: 0, y: 48.4, width: 390.6, height: 700.2 })).toEqual({
      x: 0,
      y: 48,
      width: 391,
      height: 700,
    });
    expect(() => normalizeT3WebViewBounds({ x: -1, y: 0, width: 100, height: 100 })).toThrow();
    expect(() => normalizeT3WebViewBounds({ x: 0, y: 0, width: 0, height: 100 })).toThrow();
    expect(() =>
      normalizeT3WebViewBounds({ x: 0, y: 0, width: Number.NaN, height: 100 }),
    ).toThrow();
    expect(() => normalizeT3WebViewBounds({ x: 0, y: 0, width: 20_000, height: 100 })).toThrow();
  });

  it('sanitizes event URLs by removing queries and fragments', () => {
    expect(sanitizeT3WebViewEventUrl('http://192.168.1.20:3773/pair#token=secret-123')).toBe(
      'http://192.168.1.20:3773/pair',
    );
    expect(
      sanitizeT3WebViewEventUrl('https://desktop.ts.net/threads/1?wsTicket=xyz&foo=bar#frag'),
    ).toBe('https://desktop.ts.net/threads/1');
    expect(sanitizeT3WebViewEventUrl('javascript:alert(1)')).toBe('');
  });
});

describe('Capacitor T3 WebView bridge', () => {
  it('resolves the plugin from the Capacitor global only when complete', () => {
    const { proxy } = createFakePluginProxy();
    expect(
      resolveNativeT3WebViewBridgeFromCapacitor({
        Plugins: { [MOBILE_T3_WEBVIEW_PLUGIN_NAME]: proxy },
      }),
    ).toBeDefined();
    expect(
      resolveNativeT3WebViewBridgeFromCapacitor({
        Plugins: { [MOBILE_T3_WEBVIEW_PLUGIN_NAME]: { open: vi.fn() } },
      }),
    ).toBeUndefined();
    expect(resolveNativeT3WebViewBridgeFromCapacitor(undefined)).toBeUndefined();
  });

  it('validates open origin matching and forwards container lifecycle calls', async () => {
    const { proxy } = createFakePluginProxy();
    const bridge = createCapacitorT3WebViewBridge(proxy)!;

    await expect(
      bridge.open({
        url: 'http://192.168.1.21:3773/pair#token=abc',
        origin: 'http://192.168.1.20:3773',
      }),
    ).rejects.toThrow(/origin/u);
    expect(proxy.open).not.toHaveBeenCalled();

    const openResult = await bridge.open({
      url: 'https://desktop.tailnet.ts.net:443/pair#token=one-time-token',
      origin: 'https://desktop.tailnet.ts.net',
      profileId: 'acct-1',
      bounds: { x: 0, y: 56.2, width: 390.4, height: 680.8 },
      visible: true,
    });
    expect(openResult).toEqual({
      origin: 'https://desktop.tailnet.ts.net',
      profileName: 'memoflow_t3_acct-1',
      visible: true,
      reused: false,
      canGoBack: false,
    });
    expect(proxy.open).toHaveBeenCalledWith({
      url: 'https://desktop.tailnet.ts.net:443/pair#token=one-time-token',
      origin: 'https://desktop.tailnet.ts.net',
      profileId: 'acct-1',
      bounds: { x: 0, y: 56, width: 390, height: 681 },
      visible: true,
    });

    await bridge.updateBounds({ x: 0, y: 64, width: 390, height: 620 });
    expect(proxy.updateBounds).toHaveBeenCalledWith({ x: 0, y: 64, width: 390, height: 620 });

    expect(await bridge.hide()).toEqual({ visible: false });
    expect(await bridge.show()).toEqual({ visible: true });
    expect(await bridge.goBack()).toEqual({ handled: true, canGoBack: false });
    await bridge.close();
    expect(proxy.close).toHaveBeenCalledTimes(1);
    expect(await bridge.clearProfile({ profileId: 'acct-1' })).toEqual({
      cleared: true,
      profileName: 'memoflow_t3_acct-1',
      isolated: true,
      supported: true,
    });
    expect(proxy.clearProfile).toHaveBeenCalledWith({ profileId: 'acct-1' });
  });

  it('defaults clearProfile to the default isolated namespace and rejects invalid ids', async () => {
    const { proxy } = createFakePluginProxy();
    const bridge = createCapacitorT3WebViewBridge(proxy)!;

    await expect(bridge.clearProfile({ profileId: 'Default' })).rejects.toThrow(/profileId/u);
    expect(proxy.clearProfile).not.toHaveBeenCalled();

    await bridge.clearProfile();
    expect(proxy.clearProfile).toHaveBeenCalledWith({ profileId: DEFAULT_T3_WEBVIEW_PROFILE_ID });
  });

  it('subscribes to sanitized loadState, backCapability and keyboardState events and detaches cleanly', async () => {
    const { proxy, listeners, remove, removeAllListeners } = createFakePluginProxy();
    const bridge = createCapacitorT3WebViewBridge(proxy)!;
    const events: T3WebViewEvent[] = [];
    const unsubscribe = bridge.subscribe((event) => events.push(event));
    await nextTick();

    expect([...listeners.keys()].sort()).toEqual([
      MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT,
      MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT,
      MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT,
    ]);

    listeners.get(MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT)?.({
      state: 'fail',
      url: 'http://192.168.1.20:3773/pair#token=secret-token',
      canGoBack: true,
      errorCode: -2,
      description:
        'net::ERR_NAME_NOT_RESOLVED for http://192.168.1.20:3773/pair?token=secret-token Bearer secret-bearer',
    });
    listeners.get(MOBILE_T3_WEBVIEW_LOAD_STATE_EVENT)?.({ state: 'unknown', url: 'http://x' });
    listeners.get(MOBILE_T3_WEBVIEW_BACK_CAPABILITY_EVENT)?.({ canGoBack: true });
    listeners.get(MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT)?.({
      visible: true,
      height: 312,
      heightPx: 936,
    });
    listeners.get(MOBILE_T3_WEBVIEW_KEYBOARD_STATE_EVENT)?.({
      visible: false,
      height: 312,
      heightPx: 936,
    });

    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      type: 'loadState',
      state: 'fail',
      url: 'http://192.168.1.20:3773/pair',
      canGoBack: true,
      errorCode: -2,
    });
    expect(events[0]?.type === 'loadState' ? events[0].description : '').not.toContain(
      'secret-token',
    );
    expect(events[0]?.type === 'loadState' ? events[0].description : '').not.toContain(
      'secret-bearer',
    );
    expect(events[1]).toEqual({ type: 'backCapability', canGoBack: true });
    expect(events[2]).toEqual({ type: 'keyboardState', visible: true, height: 312, heightPx: 936 });
    expect(events[3]).toEqual({ type: 'keyboardState', visible: false, height: 0, heightPx: 0 });

    unsubscribe();
    await nextTick();
    expect(remove).toHaveBeenCalledTimes(3);
    expect(removeAllListeners).toHaveBeenCalledTimes(1);
  });
});
