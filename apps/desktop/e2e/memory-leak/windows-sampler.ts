import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ElectronApplication, Page } from 'playwright';
import type { MemoryProcessMetric } from '@memoflow/desktop-contracts';
import { resolveWindowsPowerShellExecutable } from '../../src/main/utils/powershell-executable';
import {
  LeakProcessTree,
  type LeakProcessMetric,
  type LeakResidualCheck,
  type LeakSample,
} from '../../src/main/utils/leak-analysis';

interface WindowsRow {
  pid: number;
  parent: number;
  startedAtMs: number;
  privateWorkingSetBytes: number | null;
  commitBytes: number;
  handles: number;
  threads: number;
}

// PrivateBytes is committed private memory. Only WorkingSetPrivate measures resident private pages.
const snapshot = String.raw`
$ErrorActionPreference = 'Stop'
$resident = @{}
Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate | ForEach-Object {
  $resident[[int]$_.IDProcess] = $_.WorkingSetPrivate
}
Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,PrivatePageCount,HandleCount,ThreadCount | Where-Object { $_.CreationDate } | ForEach-Object {
  [pscustomobject]@{
    pid = $_.ProcessId
    parent = $_.ParentProcessId
    startedAtMs = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()
    privateWorkingSetBytes = $resident[[int]$_.ProcessId]
    commitBytes = $_.PrivatePageCount
    handles = $_.HandleCount
    threads = $_.ThreadCount
  }
} | ConvertTo-Json -Compress
`;

async function readWindowsProcesses(): Promise<WindowsRow[]> {
  const shell = resolveWindowsPowerShellExecutable();
  if (!shell) throw new Error('PowerShell unavailable');
  const { stdout } = await promisify(execFile)(
    shell,
    ['-NoProfile', '-NonInteractive', '-Command', snapshot],
    { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
  );
  const rows: WindowsRow[] = JSON.parse(stdout);
  if (!Array.isArray(rows) || !rows.some((row) => row.pid === process.pid))
    throw new Error('Incomplete Windows process census');
  return rows;
}

export async function invoke<T>(page: Page, channel: string, payload?: unknown): Promise<T> {
  return page.evaluate(
    async ([name, input]) => {
      const bridge = (
        window as unknown as Window & {
          electronAPI: {
            invoke(channel: string, input: unknown): Promise<{ ok: boolean; data: T }>;
          };
        }
      ).electronAPI;
      const result = await bridge.invoke(name, input);
      if (!result.ok) throw new Error(name + ' failed');
      return result.data;
    },
    [channel, payload] as const,
  );
}

async function electronCounts(app: ElectronApplication) {
  return app.evaluate(async ({ app, BrowserWindow, WebContentsView, webContents, ipcMain }) => {
    const windows = BrowserWindow.getAllWindows();
    const contents = webContents.getAllWebContents();
    const emitters: NodeJS.EventEmitter[] = [process, app, ipcMain, ...windows, ...contents];
    const listeners = emitters.reduce(
      (sum, emitter) =>
        sum +
        emitter.eventNames().reduce((count, event) => count + emitter.listenerCount(event), 0),
      0,
    );
    const activeResources: Record<string, number> = {};
    for (const name of process.getActiveResourcesInfo())
      activeResources[name] = (activeResources[name] ?? 0) + 1;
    const heap: Record<number, number> = { [process.pid]: process.memoryUsage().heapUsed };
    for (const web of contents) {
      const pid = web.getOSProcessId();
      if (!pid || heap[pid] !== undefined || web.isLoading()) continue;
      const used = await web
        .executeJavaScript('performance.memory?.usedJSHeapSize')
        .catch(() => undefined);
      if (typeof used === 'number') heap[pid] = used;
    }
    return {
      pid: process.pid,
      heap,
      windows: { total: windows.length, visible: windows.filter((win) => win.isVisible()).length },
      main: {
        listeners,
        activeResources,
        windows: windows.length,
        contents: contents.length,
        views: windows
          .flatMap((win) => win.contentView.children)
          .filter((child) => child instanceof WebContentsView).length,
      },
    };
  });
}

export class WindowsSampler {
  private readonly tree = new LeakProcessTree();

  async collect(
    app: ElectronApplication,
    page: Page | undefined,
    round: number,
    phase: string,
    settledMs: number,
  ): Promise<LeakSample> {
    const sampledAtMs = Date.now();
    const items = page
      ? (
          await invoke<{ processes: { items: MemoryProcessMetric[] } }>(
            page,
            'system:getMemoryUsage',
          )
        ).processes.items
      : [];
    const counts = await electronCounts(app);
    const rows = await readWindowsProcesses();
    const live = this.tree.observe(rows, items);
    const processes: LeakProcessMetric[] = live.map((row) => {
      const { pid, commitBytes, handles, threads, privateWorkingSetBytes } = row;
      const jsHeapUsedBytes = counts.heap[pid];
      const missing = [];
      if (privateWorkingSetBytes == null)
        missing.push({ metric: 'privateWorkingSetBytes', reason: 'WorkingSetPrivate unavailable' });
      if (jsHeapUsedBytes == null)
        missing.push({ metric: 'jsHeapUsedBytes', reason: 'no accessible V8 context' });
      return {
        category: row.category,
        role: row.role,
        source: row.source,
        startedAtMs: row.startedAtMs,
        pid,
        commitBytes,
        handles,
        threads,
        privateWorkingSetBytes: privateWorkingSetBytes ?? undefined,
        jsHeapUsedBytes,
        missing,
        ...(pid === counts.pid ? counts.main : {}),
      };
    });
    const missing = items
      .filter((item) => !live.some((row) => row.pid === item.pid))
      .map((item) => ({ metric: item.role, reason: 'PID absent from CIM snapshot' }));
    if (!page)
      missing.push({
        metric: 'attribution',
        reason: 'tray sleep, using last known PID and birth time',
      });
    const main = processes.find((entry) => entry.pid === counts.pid);
    if (
      !main ||
      !Number.isFinite(main.handles) ||
      !Number.isFinite(main.privateWorkingSetBytes) ||
      !Number.isFinite(main.commitBytes)
    )
      throw new Error('Missing required main process counters');
    return {
      sampledAtMs,
      round,
      phase,
      settledMs,
      windows: counts.windows,
      processes,
      missing,
      collectionMs: Date.now() - sampledAtMs,
    };
  }

  async afterExit(): Promise<LeakResidualCheck> {
    const live = this.tree.observe(await readWindowsProcesses(), []);
    return {
      checkedAtMs: Date.now(),
      residuals: live.map((item) => {
        const { pid, startedAtMs } = item;
        return {
          pid,
          startedAtMs,
          name: item.role,
          origin:
            item.category === 'external-agent' || item.role === 't3-server'
              ? 'managed-descendant'
              : 'packaged-tree',
        };
      }),
    };
  }
}
