import { describe, expect, it, vi } from 'vitest';
import { collectProcessMemory, readOsProcesses, type OsProcess } from './process-memory';
import {
  clearRegisteredMemoryProcesses,
  registerMemoryWebContents,
} from './memory-process-registry';
import {
  createStartupDiagnostics,
  isStartupDiagnosticsEnabled,
  sampleDesktopMainMemory,
  type DesktopMainMemorySample,
} from './startup-diagnostics';

describe('collectProcessMemory', () => {
  it('attributes Electron processes, managed T3 service and external agents, deduped by PID', async () => {
    clearRegisteredMemoryProcesses();
    const releaseChat = registerMemoryWebContents(
      { id: 11, getOSProcessId: () => 203, isDestroyed: () => false },
      't3-chat',
      't3-chat',
    );
    registerMemoryWebContents(
      { id: 12, getOSProcessId: () => 100, isDestroyed: () => false },
      'business-ui',
      'main',
    );
    const os: OsProcess[] = [
      { pid: 300, ppid: 1, rssBytes: 10 },
      { pid: 301, ppid: 300, rssBytes: 40 },
      { pid: 302, ppid: 301, rssBytes: 60 },
      // Electron helper must win over descendant attribution.
      { pid: 203, ppid: 300, rssBytes: 999 },
    ];
    try {
      const snapshot = await collectProcessMemory({
        now: () => new Date('2026-12-29T00:00:00.000Z'),
        getAppMetrics: () =>
          [
            { pid: 100, type: 'Browser', memory: { workingSetSize: 2048 } },
            { pid: 203, type: 'Renderer', memory: { workingSetSize: 4096 } },
            { pid: 104, type: 'Utility', memory: { workingSetSize: 128 } },
            { pid: 105, type: 'GPU', memory: { workingSetSize: 512 } },
            { pid: 106, type: 'Renderer', memory: { workingSetSize: 64 } },
          ] as unknown as Electron.ProcessMetric[],
        getManagedProcesses: () => [{ pid: 300, role: 't3-server' }],
        listOsProcesses: async () => os,
      });
      expect(snapshot.sampledAt).toBe('2026-12-29T00:00:00.000Z');
      const byPid = new Map(snapshot.items.map((item) => [item.pid, item]));
      expect(byPid.get(100)).toMatchObject({ category: 'business-ui', role: 'main' });
      expect(byPid.get(203)).toMatchObject({
        category: 't3-chat',
        source: 'electron',
        workingSetBytes: 4096 * 1024,
      });
      expect(byPid.get(104)?.category).toBe('services');
      expect(byPid.get(105)?.category).toBe('gpu');
      expect(byPid.get(300)).toMatchObject({
        category: 'services',
        role: 't3-server',
        workingSetBytes: 10,
        source: 'os',
      });
      expect(byPid.get(301)).toMatchObject({
        category: 'external-agent',
        workingSetBytes: 40,
        source: 'os',
      });
      expect(byPid.get(302)).toMatchObject({ category: 'external-agent' });
      expect(byPid.get(106)).toMatchObject({ category: 'unclassified', role: 'Renderer' });
      expect(snapshot.unclassifiedPids).toEqual([106]);
      expect(snapshot.groups.find((group) => group.category === 'external-agent')).toMatchObject({
        count: 2,
        workingSetBytes: 100,
      });
      // Registered entries are released idempotently.
      releaseChat();
      releaseChat();
    } finally {
      clearRegisteredMemoryProcesses();
    }
  });

  it('keeps its diagnostics free of command lines and page content fields', async () => {
    const snapshot = await collectProcessMemory({
      getAppMetrics: () =>
        [
          {
            pid: 200,
            type: 'Renderer',
            memory: { workingSetSize: 1 },
            commandLine: '--secret-token=abc',
            title: 'private page content',
          },
        ] as unknown as Electron.ProcessMetric[],
      getRegisteredProcesses: () => [],
      getManagedProcesses: () => [],
      listOsProcesses: async () => [],
    });
    expect(snapshot.items[0]).toEqual({
      pid: 200,
      category: 'unclassified',
      role: 'Renderer',
      workingSetBytes: 1024,
      source: 'electron',
    });
    expect(JSON.stringify(snapshot)).not.toContain('secret');
    expect(JSON.stringify(snapshot)).not.toContain('private');
  });
});

describe('startup diagnostics', () => {
  it('is opt-in via the environment or CLI flag', () => {
    expect(isStartupDiagnosticsEnabled({}, [])).toBe(false);
    expect(isStartupDiagnosticsEnabled({ MEMOFLOW_DESKTOP_DIAGNOSTICS: '1' }, [])).toBe(true);
    expect(isStartupDiagnosticsEnabled({ MEMOFLOW_DESKTOP_DIAGNOSTICS: 'true' }, [])).toBe(true);
    expect(isStartupDiagnosticsEnabled({}, ['--desktop-diagnostics'])).toBe(true);
  });

  it('keeps JS heap, external, ArrayBuffer, RSS and OS private working set separate', () => {
    const sample = sampleDesktopMainMemory(
      () =>
        [
          {
            pid: 999,
            type: 'Browser',
            memory: { workingSetSize: 4096, privateBytes: 2048 },
          },
          {
            pid: process.pid,
            type: 'Browser',
            memory: { workingSetSize: 8192, privateBytes: 3072 },
          },
        ] as unknown as Electron.ProcessMetric[],
    );
    expect(sample).toMatchObject({
      jsHeapUsedBytes: expect.any(Number),
      jsHeapTotalBytes: expect.any(Number),
      externalBytes: expect.any(Number),
      arrayBufferBytes: expect.any(Number),
      rssBytes: expect.any(Number),
      osPrivateWorkingSetBytes: 3072 * 1024,
      osWorkingSetBytes: 8192 * 1024,
    });
  });

  it('does nothing when disabled and records ordered stages when enabled', () => {
    const sampleMemory = vi.fn((): DesktopMainMemorySample => ({
      jsHeapUsedBytes: 1,
      jsHeapTotalBytes: 2,
      externalBytes: 3,
      arrayBufferBytes: 4,
      rssBytes: 5,
      osPrivateWorkingSetBytes: 6,
    }));
    const write = vi.fn();
    const disabled = createStartupDiagnostics({ enabled: false, sampleMemory, write });
    expect(disabled.mark('electron-ready')).toBeNull();
    expect(sampleMemory).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    let now = 100;
    const enabled = createStartupDiagnostics({
      enabled: true,
      now: () => now,
      wallClock: () => new Date('2026-12-29T00:00:00.000Z'),
      sampleMemory,
      write,
    });
    const ready = enabled.mark('electron-ready');
    now = 125.5;
    const unlocked = enabled.mark('profile-unlocked', { profileKind: 'local' });
    expect(ready).toMatchObject({ sequence: 1, stage: 'electron-ready', atMs: 100 });
    expect(unlocked).toMatchObject({
      sequence: 2,
      stage: 'profile-unlocked',
      atMs: 125.5,
      sincePreviousMs: 25.5,
      detail: { profileKind: 'local' },
    });
    expect(unlocked?.memory).toEqual({
      jsHeapUsedBytes: 1,
      jsHeapTotalBytes: 2,
      externalBytes: 3,
      arrayBufferBytes: 4,
      rssBytes: 5,
      osPrivateWorkingSetBytes: 6,
    });
    expect(enabled.getRecords().map((record) => record.stage)).toEqual([
      'electron-ready',
      'profile-unlocked',
    ]);
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe('readOsProcesses on Windows', () => {
  const standardPwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const legacyPowershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

  it('prefers PowerShell 7+ and keeps hidden window, arguments and timeout', async () => {
    const calls: Array<{
      file: string;
      args: string[];
      options: { windowsHide?: boolean; timeout?: number; maxBuffer?: number };
    }> = [];
    const processes = await readOsProcesses({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      existsSync: (candidate) => candidate === standardPwsh || candidate === legacyPowershell,
      readdirSync: (directory) => (directory === 'C:\\Program Files\\PowerShell' ? ['7'] : []),
      runExecFile: async (file, args, options) => {
        calls.push({ file, args, options });
        return {
          stdout: JSON.stringify([{ ProcessId: 42, ParentProcessId: 1, WorkingSetSize: 2048 }]),
        };
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe(standardPwsh);
    expect(calls[0]?.args).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      expect.stringContaining('Get-CimInstance Win32_Process'),
    ]);
    expect(calls[0]?.options).toEqual({
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
    });
    expect(processes).toEqual([{ pid: 42, ppid: 1, rssBytes: 2048 }]);
  });

  it('uses the Scoop stable shim when no standard install exists', async () => {
    const scoopPwsh = 'C:\\Users\\alice\\scoop\\shims\\pwsh.exe';
    const used: string[] = [];
    await readOsProcesses({
      platform: 'win32',
      env: {
        ProgramFiles: 'C:\\Program Files',
        USERPROFILE: 'C:\\Users\\alice',
        SystemRoot: 'C:\\Windows',
      },
      existsSync: (candidate) => candidate === scoopPwsh,
      readdirSync: () => [],
      runExecFile: async (file) => {
        used.push(file);
        return { stdout: '[]' };
      },
    });
    expect(used).toEqual([scoopPwsh]);
  });

  it('falls back to Windows PowerShell 5.1 only when pwsh is not found', async () => {
    const used: string[] = [];
    await readOsProcesses({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      existsSync: (candidate) => candidate === legacyPowershell,
      readdirSync: () => [],
      runExecFile: async (file) => {
        used.push(file);
        return { stdout: '[]' };
      },
    });
    expect(used).toEqual([legacyPowershell]);
  });

  it('degrades to an empty list when neither edition is available', async () => {
    let called = false;
    const processes = await readOsProcesses({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      existsSync: () => false,
      readdirSync: () => [],
      runExecFile: async () => {
        called = true;
        return { stdout: '[]' };
      },
    });
    expect(processes).toEqual([]);
    expect(called).toBe(false);
  });

  it('does not retry or fall back when pwsh runs but fails', async () => {
    const used: string[] = [];
    const processes = await readOsProcesses({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
      existsSync: (candidate) => candidate === standardPwsh || candidate === legacyPowershell,
      readdirSync: (directory) => (directory === 'C:\\Program Files\\PowerShell' ? ['7'] : []),
      runExecFile: async (file) => {
        used.push(file);
        throw new Error('access denied');
      },
    });
    expect(processes).toEqual([]);
    expect(used).toEqual([standardPwsh]);
  });
});
