import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { app } from 'electron';
import {
  MemoryProcessCategorySchema,
  type MemoryProcessCategory,
  type MemoryProcessMetric,
  type ProcessMemorySnapshot,
} from '@memoflow/desktop-contracts';
import { snapshotRegisteredMemoryProcesses } from './memory-process-registry';
import { resolveWindowsPowerShellExecutable } from './powershell-executable';

export interface ManagedProcessDescriptor {
  pid: number;
  category?: MemoryProcessCategory;
  role: string;
}

export interface OsProcess {
  pid: number;
  ppid: number;
  rssBytes: number;
}

export interface CollectMemoryOptions {
  getAppMetrics?: () => Electron.ProcessMetric[];
  getRegisteredProcesses?: () => Array<{
    pid: number;
    category: MemoryProcessCategory;
    role: string;
  }>;
  getManagedProcesses?: () => ManagedProcessDescriptor[];
  listOsProcesses?: () => Promise<OsProcess[]>;
  now?: () => Date;
}

export interface ReadOsProcessesOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (candidate: string) => boolean;
  readdirSync?: (directory: string) => string[];
  runExecFile?: (
    file: string,
    args: string[],
    options: { windowsHide?: boolean; timeout?: number; maxBuffer?: number },
  ) => Promise<{ stdout: string }>;
}

const KB = 1024;
const WINDOWS_PROCESS_COMMAND =
  'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress';

function bytesFromKb(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * KB);
}

function safeRole(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > 0 ? normalized.slice(0, 96) : 'unknown';
}

function electronCategory(metric: Electron.ProcessMetric): {
  category: MemoryProcessCategory;
  role: string;
} {
  const type = typeof metric.type === 'string' ? metric.type : 'Unknown';
  switch (type) {
    case 'Browser':
      return { category: 'main', role: 'main' };
    case 'GPU':
      return { category: 'gpu', role: 'gpu' };
    case 'Utility':
    case 'Zygote':
    case 'Sandbox helper':
    case 'Pepper Plugin':
    case 'Pepper Plugin Broker': {
      const serviceName =
        typeof (metric as { serviceName?: unknown }).serviceName === 'string'
          ? (metric as { serviceName: string }).serviceName
          : undefined;
      return {
        category: 'services',
        role: safeRole(serviceName ? `${type}:${serviceName}` : type),
      };
    }
    default:
      return { category: 'unclassified', role: safeRole(type) };
  }
}

function parsePosixPs(output: string): OsProcess[] {
  const processes: OsProcess[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [pid, ppid, rss] = line.trim().split(/\s+/);
    if (!pid || !ppid || !rss) continue;
    const parsedPid = Number(pid);
    const parsedPpid = Number(ppid);
    const parsedRss = Number(rss);
    if (!Number.isInteger(parsedPid) || parsedPid <= 0) continue;
    if (!Number.isInteger(parsedPpid) || parsedPpid < 0) continue;
    if (!Number.isFinite(parsedRss) || parsedRss < 0) continue;
    processes.push({ pid: parsedPid, ppid: parsedPpid, rssBytes: Math.round(parsedRss * KB) });
  }
  return processes;
}

function parseWindowsPs(output: string): OsProcess[] {
  if (!output.trim()) return [];
  const parsed = JSON.parse(output) as
    | { ProcessId?: number; ParentProcessId?: number; WorkingSetSize?: number }
    | Array<{ ProcessId?: number; ParentProcessId?: number; WorkingSetSize?: number }>;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const processes: OsProcess[] = [];
  for (const row of rows) {
    const pid = Number(row.ProcessId);
    const ppid = Number(row.ParentProcessId);
    const rss = Number(row.WorkingSetSize);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (!Number.isInteger(ppid) || ppid < 0) continue;
    processes.push({
      pid,
      ppid,
      rssBytes: Number.isFinite(rss) && rss > 0 ? Math.round(rss) : 0,
    });
  }
  return processes;
}

/**
 * On-demand OS process snapshot used only to attribute descendants of a managed
 * T3 server process (external agents). Returns pid/ppid/RSS only; never command
 * lines. Missing tools or unsupported platforms degrade to an empty list.
 */
export async function readOsProcesses(options: ReadOsProcessesOptions = {}): Promise<OsProcess[]> {
  const platform = options.platform ?? process.platform;
  const run =
    options.runExecFile ??
    (promisify(execFile) as unknown as NonNullable<ReadOsProcessesOptions['runExecFile']>);
  try {
    if (platform === 'win32') {
      const powershell = resolveWindowsPowerShellExecutable({
        env: options.env ?? process.env,
        existsSync: options.existsSync ?? fs.existsSync,
        readdirSync: options.readdirSync ?? ((directory) => fs.readdirSync(directory)),
      });
      if (!powershell) return [];
      const { stdout } = await run(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_COMMAND],
        { windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 },
      );
      return parseWindowsPs(stdout);
    }
    const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,rss='], {
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parsePosixPs(stdout);
  } catch {
    return [];
  }
}

function mergeWorkingSet(
  current: MemoryProcessMetric | undefined,
  pid: number,
  fallback: { category: MemoryProcessCategory; role: string; workingSetBytes: number },
): MemoryProcessMetric {
  if (current) return current;
  return {
    pid,
    category: fallback.category,
    role: safeRole(fallback.role),
    workingSetBytes: fallback.workingSetBytes,
    source: 'os',
  };
}

export async function collectProcessMemory(
  options: CollectMemoryOptions = {},
): Promise<ProcessMemorySnapshot> {
  const getAppMetrics =
    options.getAppMetrics ??
    (() => (typeof app.getAppMetrics === 'function' ? app.getAppMetrics() : []));
  const getRegistered = options.getRegisteredProcesses ?? snapshotRegisteredMemoryProcesses;
  const getManaged = options.getManagedProcesses ?? (() => []);
  const listOs =
    options.listOsProcesses ??
    (getManaged().length > 0 ? readOsProcesses : async () => [] as OsProcess[]);
  const now = options.now ?? (() => new Date());

  const registeredByPid = new Map<number, { category: MemoryProcessCategory; role: string }>();
  for (const entry of getRegistered()) {
    if (!registeredByPid.has(entry.pid)) registeredByPid.set(entry.pid, entry);
  }

  const items = new Map<number, MemoryProcessMetric>();
  for (const metric of getAppMetrics()) {
    const pid = Number(metric.pid);
    if (!Number.isInteger(pid) || pid <= 0 || items.has(pid)) continue;
    const registered = registeredByPid.get(pid);
    const mapped = registered ?? electronCategory(metric);
    const category = MemoryProcessCategorySchema.parse(mapped.category);
    const memory = (metric.memory ?? {}) as {
      workingSetSize?: number;
      privateBytes?: number;
      sharedBytes?: number;
    };
    const item: MemoryProcessMetric = {
      pid,
      category,
      role: safeRole(mapped.role),
      workingSetBytes: bytesFromKb(memory.workingSetSize) ?? 0,
      source: 'electron',
    };
    const privateBytes = bytesFromKb(memory.privateBytes);
    const sharedBytes = bytesFromKb(memory.sharedBytes);
    if (privateBytes !== undefined) item.privateBytes = privateBytes;
    if (sharedBytes !== undefined) item.sharedBytes = sharedBytes;
    items.set(pid, item);
  }

  const managed = getManaged().filter((entry) => Number.isInteger(entry.pid) && entry.pid > 0);
  const managedPids = new Set(managed.map((entry) => entry.pid));
  const osProcesses = managedPids.size > 0 ? await listOs() : [];
  const osByPid = new Map(osProcesses.map((entry) => [entry.pid, entry]));

  for (const entry of managed) {
    if (items.has(entry.pid)) continue;
    const os = osByPid.get(entry.pid);
    items.set(entry.pid, {
      pid: entry.pid,
      category: entry.category ?? 'services',
      role: safeRole(entry.role),
      workingSetBytes: os?.rssBytes ?? 0,
      source: os ? 'os' : 'managed',
    });
  }

  if (managedPids.size > 0 && osProcesses.length > 0) {
    const children = new Map<number, OsProcess[]>();
    for (const process of osProcesses) {
      const list = children.get(process.ppid);
      if (list) list.push(process);
      else children.set(process.ppid, [process]);
    }
    const queue = [...managedPids];
    const visited = new Set<number>(managedPids);
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const child of children.get(parent) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        queue.push(child.pid);
        // Never relabel an Electron helper process as an external agent.
        if (items.has(child.pid)) continue;
        items.set(
          child.pid,
          mergeWorkingSet(items.get(child.pid), child.pid, {
            category: 'external-agent',
            role: 't3-agent',
            workingSetBytes: child.rssBytes,
          }),
        );
      }
    }
  }

  const sortedItems = [...items.values()].sort((left, right) => left.pid - right.pid);
  const groupMap = new Map<
    MemoryProcessCategory,
    { count: number; workingSetBytes: number; privateBytes?: number }
  >();
  for (const item of sortedItems) {
    const group = groupMap.get(item.category) ?? {
      count: 0,
      workingSetBytes: 0,
      privateBytes: undefined,
    };
    group.count += 1;
    group.workingSetBytes += item.workingSetBytes;
    if (item.privateBytes !== undefined) {
      group.privateBytes = (group.privateBytes ?? 0) + item.privateBytes;
    }
    groupMap.set(item.category, group);
  }
  const groups = [...groupMap.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([category, group]) => ({
      category,
      count: group.count,
      workingSetBytes: group.workingSetBytes,
      ...(group.privateBytes !== undefined ? { privateBytes: group.privateBytes } : {}),
    }));

  return {
    sampledAt: now().toISOString(),
    items: sortedItems,
    groups,
    unclassifiedPids: sortedItems
      .filter((item) => item.category === 'unclassified')
      .map((item) => item.pid),
  };
}
