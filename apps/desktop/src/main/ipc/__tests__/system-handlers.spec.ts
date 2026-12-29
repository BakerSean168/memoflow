import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DesktopFeatureChannels,
  DesktopPerformanceChannels,
  DesktopStartupChannels,
  SystemChannels,
  type DesktopPerformanceSnapshot,
} from '@memoflow/desktop-contracts';
import { DesktopPerformanceSettings } from '../../lifecycle/desktop-performance-settings';

const mocks = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  appGetPath: vi.fn(),
  appGetVersion: vi.fn(() => '1.0.0'),
  appGetAppMetrics: vi.fn(() => []),
  dialogShowOpenDialog: vi.fn(),
  dialogShowSaveDialog: vi.fn(),
  shellOpenPath: vi.fn(),
  shellOpenExternal: vi.fn(),
  getIpcCache: vi.fn(() => ({
    getStats: () => ({ size: 0, hits: 0, misses: 0, hitRate: 0 }),
  })),
  getSharedPathResolver: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: mocks.ipcHandle,
  },
  app: {
    getVersion: mocks.appGetVersion,
    getPath: mocks.appGetPath,
    getAppMetrics: mocks.appGetAppMetrics,
  },
  dialog: {
    showOpenDialog: mocks.dialogShowOpenDialog,
    showSaveDialog: mocks.dialogShowSaveDialog,
  },
  shell: {
    openPath: mocks.shellOpenPath,
    openExternal: mocks.shellOpenExternal,
  },
}));

vi.mock('../../utils', () => ({
  getIpcCache: mocks.getIpcCache,
}));

vi.mock('../../runtime-init', () => ({
  getSharedPathResolver: mocks.getSharedPathResolver,
}));

type RegisteredHandler = (event: unknown, payload?: unknown) => Promise<unknown>;

function getRegisteredHandler(channel: string): RegisteredHandler {
  const entry = mocks.ipcHandle.mock.calls.find(
    ([registeredChannel]) => registeredChannel === channel,
  );
  expect(entry, `Expected handler for channel ${channel} to be registered`).toBeTruthy();
  return entry![1] as RegisteredHandler;
}

describe('registerSystemIpcHandlers', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();

    mocks.getSharedPathResolver.mockReturnValue({
      configDir: path.join(os.tmpdir(), 'dialog-config'),
    });
    mocks.dialogShowOpenDialog.mockResolvedValue({
      canceled: true,
      filePaths: [],
    });
    mocks.dialogShowSaveDialog.mockResolvedValue({
      canceled: true,
      filePath: null,
    });
    mocks.shellOpenPath.mockResolvedValue('');
    mocks.shellOpenExternal.mockResolvedValue(undefined);
  });

  it('validates startup patches and returns verified failure snapshots', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    const snapshot = {
      autoLaunch: { available: true, enabled: false },
      closeToTray: true,
      startHidden: true,
    };
    const startup = {
      refresh: vi.fn(async () => snapshot),
      update: vi.fn(async () => ({ success: false, snapshot })),
    };
    registerSystemIpcHandlers(
      null,
      null,
      null,
      startup as unknown as import('../../lifecycle/desktop-startup-settings-service').DesktopStartupSettingsService,
    );
    expect(await getRegisteredHandler(DesktopStartupChannels.GET)({})).toEqual({
      ok: true,
      data: snapshot,
    });
    const update = getRegisteredHandler(DesktopStartupChannels.UPDATE);
    for (const patch of [{}, { autoLaunch: 'yes' }, { surprise: true }, null]) {
      expect(await update({}, patch)).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    expect(startup.update).not.toHaveBeenCalled();
    expect(await update({}, { autoLaunch: true })).toEqual({
      ok: true,
      data: { success: false, snapshot },
    });
    expect(startup.update).toHaveBeenCalledExactlyOnceWith({ autoLaunch: true });
  });
  it('reports unavailable startup settings', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    registerSystemIpcHandlers(null, null, null);
    expect(await getRegisteredHandler(DesktopStartupChannels.GET)({})).toMatchObject({
      ok: false,
      error: { code: 'SERVICE_UNAVAILABLE' },
    });
  });

  it.each([true, false])(
    'native file IPC uses Downloads when present (%s), cancels without writes, and remembers confirmed files',
    async (hasDownloads) => {
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'system-file-ipc-'));
      try {
        const downloads = path.join(home, 'Downloads');
        const configDir = path.join(home, 'config');
        if (hasDownloads) await fs.mkdir(downloads);
        mocks.appGetPath.mockImplementation((key: string) =>
          key === 'downloads' ? downloads : home,
        );
        mocks.getSharedPathResolver.mockReturnValue({ configDir });
        const { registerSystemIpcHandlers } = await import('../system-handlers');
        registerSystemIpcHandlers(null, null, null);
        const save = getRegisteredHandler(SystemChannels.USER_FILES_SAVE_TEXT);
        const open = getRegisteredHandler(SystemChannels.USER_FILES_OPEN_TEXT);
        const initial = hasDownloads ? downloads : home;
        const write = vi.spyOn(fs, 'writeFile');
        const mkdir = vi.spyOn(fs, 'mkdir');
        try {
          await expect(
            save({}, { defaultFileName: 'export.json', content: 'saved' }),
          ).resolves.toEqual({ ok: true, data: { canceled: true, filePath: null } });
          await expect(open({})).resolves.toEqual({
            ok: true,
            data: { canceled: true, filePath: null, content: null },
          });
          expect(write).not.toHaveBeenCalled();
          expect(mkdir).not.toHaveBeenCalled();
          expect(mocks.dialogShowSaveDialog).toHaveBeenLastCalledWith({
            defaultPath: path.join(initial, 'export.json'),
            filters: undefined,
          });
          expect(mocks.dialogShowOpenDialog).toHaveBeenLastCalledWith({
            defaultPath: initial,
            properties: ['openFile'],
            filters: undefined,
          });
          expect(await fs.readdir(home)).toEqual(hasDownloads ? ['Downloads'] : []);
          const selected = path.join(home, 'selected.json');
          mocks.dialogShowSaveDialog.mockResolvedValue({ canceled: false, filePath: selected });
          await expect(
            save({}, { defaultFileName: 'export.json', content: 'saved' }),
          ).resolves.toEqual({ ok: true, data: { canceled: false, filePath: selected } });
          expect(await fs.readFile(selected, 'utf8')).toBe('saved');
          const preference = path.join(configDir, 'file-dialog-directory.json');
          expect(JSON.parse(await fs.readFile(preference, 'utf8'))).toBe(home);
          mocks.dialogShowOpenDialog.mockResolvedValue({ canceled: false, filePaths: [selected] });
          await expect(open({})).resolves.toEqual({
            ok: true,
            data: { canceled: false, filePath: selected, content: 'saved' },
          });
          expect(JSON.parse(await fs.readFile(preference, 'utf8'))).toBe(home);
          expect(mocks.dialogShowOpenDialog).toHaveBeenLastCalledWith({
            defaultPath: home,
            properties: ['openFile'],
            filters: undefined,
          });
        } finally {
          write.mockRestore();
          mkdir.mockRestore();
        }
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    },
  );

  it('registers all shared system and desktop feature handlers', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');

    registerSystemIpcHandlers(null, null, null);

    const channels = new Set(mocks.ipcHandle.mock.calls.map(([channel]) => channel as string));
    // The startup notice readiness channel belongs to SystemNoticeBridge in the
    // lifecycle layer (it must exist before desktop features initialize), so it is
    // deliberately not part of the shared system handler registration.
    const sharedSystemChannels = Object.values(SystemChannels).filter(
      (channel) => channel !== SystemChannels.SYSTEM_NOTICE_READY,
    );

    expect(channels).toEqual(
      new Set([
        ...sharedSystemChannels,
        ...Object.values(DesktopFeatureChannels),
        DesktopStartupChannels.GET,
        DesktopStartupChannels.UPDATE,
        DesktopPerformanceChannels.GET,
        DesktopPerformanceChannels.UPDATE,
      ]),
    );
  });

  it('is idempotent across repeated registration calls', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');

    registerSystemIpcHandlers(null, null, null);
    registerSystemIpcHandlers(null, null, null);

    expect(mocks.ipcHandle).toHaveBeenCalledTimes(
      Object.keys(SystemChannels).length - 1 + Object.keys(DesktopFeatureChannels).length + 2 + 2,
    );
  });

  it('opens only HTTP(S) URLs in the external browser', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    registerSystemIpcHandlers(null, null, null);

    const handler = getRegisteredHandler(SystemChannels.OPEN_EXTERNAL_URL);
    await expect(
      handler({}, { url: 'https://github.com/apps/memoflow/installations/new' }),
    ).resolves.toEqual({ ok: true, data: { opened: true } });
    expect(mocks.shellOpenExternal).toHaveBeenCalledWith(
      'https://github.com/apps/memoflow/installations/new',
    );

    await expect(handler({}, { url: 'file:///tmp/secret' })).resolves.toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('HTTP(S)'),
      }),
    });
    await expect(handler({}, { url: 'javascript:alert(1)' })).resolves.toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('HTTP(S)'),
      }),
    });
  });

  it('persists the memory policy and validates updates', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-performance-'));
    try {
      const file = path.join(root, 'desktop-performance.json');
      const performance = new DesktopPerformanceSettings(file);
      registerSystemIpcHandlers(null, null, null, undefined, { performance });
      const get = getRegisteredHandler(DesktopPerformanceChannels.GET);
      const update = getRegisteredHandler(DesktopPerformanceChannels.UPDATE);
      const initial = (await get({})) as {
        ok: true;
        data: DesktopPerformanceSnapshot;
      };
      expect(initial.data.memoryPolicy).toBe('balanced');
      expect(initial.data.timings.reclaimChatMs).toBe(15 * 60_000);
      expect(initial.data.timings.t3ServiceSleepMs).toBe(0);
      for (const patch of [{}, { memoryPolicy: 'turbo' }, { surprise: true }, null]) {
        expect(await update({}, patch)).toMatchObject({
          ok: false,
          error: { code: 'VALIDATION_ERROR' },
        });
      }
      expect(await update({}, { memoryPolicy: 'memory-saver' })).toMatchObject({
        ok: true,
        data: {
          success: true,
          snapshot: { memoryPolicy: 'memory-saver', timings: { t3ServiceSleepMs: 15 * 60_000 } },
        },
      });
      expect(new DesktopPerformanceSettings(file).snapshot.memoryPolicy).toBe('memory-saver');
      // A fresh process reads the persisted choice; malformed files fall back.
      await fs.writeFile(file, JSON.stringify({ version: 1, memoryPolicy: 'invalid' }), 'utf8');
      expect(new DesktopPerformanceSettings(file).snapshot.memoryPolicy).toBe('balanced');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports unavailable performance settings without a service', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    registerSystemIpcHandlers(null, null, null);
    expect(await getRegisteredHandler(DesktopPerformanceChannels.GET)({})).toMatchObject({
      ok: false,
      error: { code: 'SERVICE_UNAVAILABLE' },
    });
    expect(
      await getRegisteredHandler(DesktopPerformanceChannels.UPDATE)(
        {},
        { memoryPolicy: 'balanced' },
      ),
    ).toMatchObject({ ok: false, error: { code: 'SERVICE_UNAVAILABLE' } });
  });

  it('keeps legacy memory fields and adds per-process breakdown', async () => {
    const { registerSystemIpcHandlers } = await import('../system-handlers');
    mocks.appGetAppMetrics.mockReturnValue([
      { pid: 100, type: 'Browser', memory: { workingSetSize: 2048, privateBytes: 1024 } },
      { pid: 101, type: 'GPU', memory: { workingSetSize: 4096 } },
      {
        pid: 102,
        type: 'Utility',
        serviceName: 'network.mojom.NetworkService',
        memory: { workingSetSize: 512 },
      },
      { pid: 103, type: 'Renderer', memory: { workingSetSize: 8192 } },
    ]);
    registerSystemIpcHandlers(null, null, null, undefined, {
      getManagedProcesses: () => [],
    });
    const reply = (await getRegisteredHandler(SystemChannels.GET_MEMORY_USAGE)({})) as {
      ok: true;
      data: {
        heapUsed: number;
        heapTotal: number;
        external: number;
        arrayBuffers: number;
        rss: number;
        processes: {
          items: Array<{ pid: number; category: string; role: string; workingSetBytes: number }>;
          groups: Array<{ category: string; count: number }>;
          unclassifiedPids: number[];
        };
      };
    };
    expect(reply.ok).toBe(true);
    expect(reply.data).toMatchObject({
      heapUsed: expect.any(Number),
      heapTotal: expect.any(Number),
      external: expect.any(Number),
      arrayBuffers: expect.any(Number),
      rss: expect.any(Number),
    });
    expect(reply.data.processes.items.find((item) => item.pid === 100)).toMatchObject({
      category: 'main',
      workingSetBytes: 2048 * 1024,
      privateBytes: 1024 * 1024,
    });
    expect(reply.data.processes.items.find((item) => item.pid === 101)?.category).toBe('gpu');
    expect(reply.data.processes.items.find((item) => item.pid === 102)).toMatchObject({
      category: 'services',
      role: 'Utility:network.mojom.NetworkService',
    });
    expect(reply.data.processes.unclassifiedPids).toEqual([103]);
  });
});
