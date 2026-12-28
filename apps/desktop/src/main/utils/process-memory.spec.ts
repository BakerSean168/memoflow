import { describe, expect, it } from 'vitest';
import { collectProcessMemory, type OsProcess } from './process-memory';
import {
  clearRegisteredMemoryProcesses,
  registerMemoryWebContents,
} from './memory-process-registry';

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
