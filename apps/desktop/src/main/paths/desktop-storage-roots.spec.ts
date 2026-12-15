import { describe, expect, it } from 'vitest';
import { resolveDesktopStorageRoots, type DesktopRuntimeChannel } from './desktop-storage-roots';

describe('desktop storage roots', () => {
  it('fails closed for a directly launched Developer package, while explicit Daily and production remain separate', () => {
    const input = {
      platform: 'win32' as const,
      channel: 'production' as const,
      home: 'C:/Synthetic',
      packagedDeveloper: true,
      env: { APPDATA: 'C:/Synthetic/Roaming', LOCALAPPDATA: 'C:/Synthetic/Local' },
    };
    expect(() => resolveDesktopStorageRoots(input)).toThrow('desktop.ps1 Daily');
    expect(() =>
      resolveDesktopStorageRoots({
        ...input,
        env: { ...input.env, MEMOFLOW_DESKTOP_STORAGE_ROOT: 'D:/daily' },
      }),
    ).toThrow('MEMOFLOW_API_URL');
    const withApi = {
      ...input,
      env: { ...input.env, MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1' },
    };
    expect(() =>
      resolveDesktopStorageRoots({
        ...withApi,
        env: { ...withApi.env, MEMOFLOW_DESKTOP_STORAGE_ROOT: 'C:/Synthetic/Local/MemoFlow' },
      }),
    ).toThrow('overlaps');
    const alias = 'D:\\daily';
    expect(() =>
      resolveDesktopStorageRoots({
        ...withApi,
        env: { ...withApi.env, MEMOFLOW_DESKTOP_STORAGE_ROOT: alias },
        canonicalPath: (root) =>
          root.startsWith(alias) ? root.replace(alias, 'C:\\Synthetic\\Local\\MemoFlow') : root,
      }),
    ).toThrow('overlaps');
    const daily = resolveDesktopStorageRoots({
      ...withApi,
      env: { ...withApi.env, MEMOFLOW_DESKTOP_STORAGE_ROOT: 'D:/daily' },
    });
    expect(daily.electronUserData).toBe('D:\\daily\\config\\electron');
    expect(daily.electronSessionData).toBe('D:\\daily\\data\\chromium-session');
    const prod = resolveDesktopStorageRoots({ ...input, packagedDeveloper: false });
    expect(prod.electronUserData).toBe('C:\\Synthetic\\Roaming\\MemoFlow\\electron');
  });

  it('keeps developer daily data together and lets test isolation take precedence', () => {
    const input = {
      platform: 'win32' as const,
      channel: 'production' as const,
      home: 'C:/Users/me',
    };
    const roots = resolveDesktopStorageRoots({
      ...input,
      env: { MEMOFLOW_DESKTOP_STORAGE_ROOT: 'D:/MemoFlowDeveloper/profile' },
    });
    expect(roots.logsDir).toBe('D:\\MemoFlowDeveloper\\profile\\state\\logs');
    expect(roots.dataRoot).toBe('D:\\MemoFlowDeveloper\\profile\\data');
    const isolated = resolveDesktopStorageRoots({
      ...input,
      env: {
        MEMOFLOW_DESKTOP_STORAGE_ROOT: 'D:/daily',
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: 'D:/test',
      },
    });
    expect(isolated.dataRoot).toBe('D:\\test\\data');
    expect(() =>
      resolveDesktopStorageRoots({
        ...input,
        env: { MEMOFLOW_DESKTOP_STORAGE_ROOT: 'relative' },
      }),
    ).toThrow('absolute');
  });
  it.each([
    { XDG_CACHE_HOME: '/shared', XDG_DATA_HOME: '/shared' },
    { XDG_CACHE_HOME: '/shared', XDG_DATA_HOME: '/shared/memoflow/nested' },
    { XDG_CACHE_HOME: '/shared', XDG_CONFIG_HOME: '/shared' },
    { XDG_CACHE_HOME: '/shared', XDG_STATE_HOME: '/shared/memoflow/nested' },
  ])('rejects cache roots that contain persistent roots: %j', (env) => {
    expect(() =>
      resolveDesktopStorageRoots({
        platform: 'linux',
        channel: 'production',
        home: '/home/me',
        env,
      }),
    ).toThrow('cache');
  });
  it.each([
    ['linux', '/'],
    ['win32', 'C:\\'],
    ['win32', 'C:/'],
    ['win32', 'C:/temporary/..'],
    ['win32', '//server/share'],
    ['linux', '/tmp/..'],
  ] as const)('rejects filesystem test root on %s: %s', (platform, testRoot) => {
    expect(() =>
      resolveDesktopStorageRoots({
        platform,
        channel: 'test',
        home: '/home/me',
        env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: testRoot },
      }),
    ).toThrow('filesystem root');
  });
  it('allows cache nested inside data without deleting the data root', () => {
    expect(
      resolveDesktopStorageRoots({
        platform: 'linux',
        channel: 'production',
        home: '/home/me',
        env: {
          XDG_DATA_HOME: '/shared',
          XDG_CACHE_HOME: '/shared/memoflow/cache',
        },
      }).cacheRoot,
    ).toBe('/shared/memoflow/cache/memoflow');
  });

  for (const channel of ['production', 'development', 'test'] satisfies DesktopRuntimeChannel[]) {
    const name =
      channel === 'production'
        ? 'MemoFlow'
        : `MemoFlow-${channel === 'development' ? 'Dev' : 'Test'}`;
    it(`isolates ${channel} on all platforms, including redirected Known Folders`, () => {
      const windows = resolveDesktopStorageRoots({
        platform: 'win32',
        channel,
        home: 'C:/Users/me',
        env: {},
        knownFolder: (folder) => (folder === 'roamingAppData' ? 'R:/OneDrive/Roaming' : 'L:/Local'),
      });
      expect(windows.configRoot).toBe(`R:\\OneDrive\\Roaming\\${name}`);
      expect(windows.dataRoot).toBe(`L:\\Local\\${name}\\data`);
      expect(windows.stateRoot).toBe(`L:\\Local\\${name}\\state`);
      expect(windows.logsDir).toBe(`L:\\Local\\${name}\\state\\logs`);
      expect(windows.electronUserData).toBe(`R:\\OneDrive\\Roaming\\${name}\\electron`);
      expect(windows.electronSessionData).toBe(`L:\\Local\\${name}\\data\\chromium-session`);
      expect(windows.cacheRoot).toBe(`L:\\Local\\${name}\\cache`);
      const mac = resolveDesktopStorageRoots({
        platform: 'darwin',
        channel,
        home: '/Users/me',
        env: {},
      });
      expect(mac.configRoot).toBe(`/Users/me/Library/Application Support/${name}/config`);
      expect(mac.dataRoot).toBe(`/Users/me/Library/Application Support/${name}/data`);
      expect(mac.stateRoot).toBe(`/Users/me/Library/Application Support/${name}/state`);
      expect(mac.cacheRoot).toBe(`/Users/me/Library/Caches/${name}`);
      expect(mac.electronUserData).toBe(
        `/Users/me/Library/Application Support/${name}/config/electron`,
      );
      expect(mac.electronSessionData).toBe(
        `/Users/me/Library/Application Support/${name}/data/chromium-session`,
      );
      expect(mac.logsDir).toBe(`/Users/me/Library/Logs/${name}`);
      const linux = resolveDesktopStorageRoots({
        platform: 'linux',
        channel,
        home: '/home/me',
        env: {},
      });
      expect(linux.logsDir).toBe(`/home/me/.local/state/${name.toLowerCase()}/logs`);
      expect(linux.configRoot).toBe(`/home/me/.config/${name.toLowerCase()}`);
      expect(linux.electronUserData).toBe(`${linux.configRoot}/electron`);
      expect(linux.electronSessionData).toBe(`${linux.dataRoot}/chromium-session`);
    });
  }
  for (const value of [undefined, '', 'relative/path']) {
    it(`validates all XDG variables: ${String(value)}`, () => {
      const roots = resolveDesktopStorageRoots({
        platform: 'linux',
        channel: 'production',
        home: '/home/me',
        env: {
          XDG_CONFIG_HOME: value,
          XDG_DATA_HOME: value,
          XDG_STATE_HOME: value,
          XDG_CACHE_HOME: value,
        },
      });
      expect(roots.configRoot).toBe(`${value === '/custom' ? value : '/home/me/.config'}/memoflow`);
      expect(roots.dataRoot).toBe(
        `${value === '/custom' ? value : '/home/me/.local/share'}/memoflow`,
      );
      expect(roots.stateRoot).toBe(
        `${value === '/custom' ? value : '/home/me/.local/state'}/memoflow`,
      );
      expect(roots.cacheRoot).toBe(`${value === '/custom' ? value : '/home/me/.cache'}/memoflow`);
    });
  }
  it.each(['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const)(
    'uses absolute %s independently',
    (key) => {
      const roots = resolveDesktopStorageRoots({
        platform: 'linux',
        channel: 'production',
        home: '/home/me',
        env: { [key]: '/custom' },
      });
      const field = {
        XDG_CONFIG_HOME: 'configRoot',
        XDG_DATA_HOME: 'dataRoot',
        XDG_STATE_HOME: 'stateRoot',
        XDG_CACHE_HOME: 'cacheRoot',
      } as const;
      expect(roots[field[key]]).toBe('/custom/memoflow');
    },
  );
  it('uses one explicit isolated test root and rejects relative overrides', () => {
    const input = {
      platform: 'linux',
      channel: 'test',
      home: '/home/me',
      env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: '/isolated' },
    } as const;
    const roots = resolveDesktopStorageRoots(input);
    expect([roots.configRoot, roots.dataRoot, roots.stateRoot, roots.cacheRoot]).toEqual([
      '/isolated/config',
      '/isolated/data',
      '/isolated/state',
      '/isolated/cache',
    ]);
    expect(() =>
      resolveDesktopStorageRoots({
        ...input,
        env: { MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: 'relative' },
      }),
    ).toThrow('absolute');
  });
  it('does not guess missing Windows LocalAppData from Roaming', () => {
    expect(() =>
      resolveDesktopStorageRoots({
        platform: 'win32',
        channel: 'production',
        home: 'C:/Users/me',
        env: { APPDATA: 'R:/Roaming', LOCALAPPDATA: 'relative' },
      }),
    ).toThrow('LOCALAPPDATA');
  });
});
