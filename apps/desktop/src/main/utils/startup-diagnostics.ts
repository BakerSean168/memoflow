/**
 * Desktop main-process startup diagnostics.
 *
 * Off by default. When enabled (`MEMOFLOW_DESKTOP_DIAGNOSTICS=1`,
 * `MEMOFLOW_DESKTOP_DIAGNOSTICS=true` or `--desktop-diagnostics`), records
 * staged startup timings and main-process memory samples. The memory fields
 * overlap and must be read separately, never added together: `arrayBuffers`
 * is part of `external`, `external`/heap are parts of `rss`, and the OS
 * working set includes shared pages as well as private bytes.
 *
 * 桌面主进程启动诊断：默认关闭。开启后按阶段记录时间点和内存采样；
 * 各内存字段存在重叠，只能分开查看，不能相加。
 */

import { appendFileSync } from 'node:fs';
import { app } from 'electron';

export type DesktopStartupStage =
  | 'electron-ready'
  | 'profile-unlocked'
  | 'database-ready'
  | 'sync-ready'
  | 'business-services-registered'
  | 'first-screen-usable'
  | 'feature-first-open'
  | 'profile-exited';

export type DesktopStartupDetail = Record<string, string | number | boolean | null>;

/**
 * Main-process memory sample with explicitly separate, overlapping metrics.
 * 主进程内存采样：各指标明确分开，彼此可能重叠。
 */
export interface DesktopMainMemorySample {
  /** V8 JS heap currently used (process.memoryUsage().heapUsed). */
  jsHeapUsedBytes: number;
  /** V8 JS heap currently reserved (process.memoryUsage().heapTotal). */
  jsHeapTotalBytes: number;
  /** Native/addon/buffer memory (process.memoryUsage().external); arrayBuffers is a subset. */
  externalBytes: number;
  /** ArrayBuffer bytes (process.memoryUsage().arrayBuffers); already included in external. */
  arrayBufferBytes: number;
  /** Process resident set size (process.memoryUsage().rss); includes heap, external and shared pages. */
  rssBytes: number;
  /** Electron Browser process private bytes from ProcessMetric.memory.privateBytes (KB -> bytes). */
  osPrivateWorkingSetBytes?: number;
  /** Electron Browser process working set from ProcessMetric.memory.workingSetSize (KB -> bytes). */
  osWorkingSetBytes?: number;
}

export interface DesktopStartupStageRecord {
  readonly sequence: number;
  readonly stage: DesktopStartupStage;
  /** performance.now() value at capture (ms since process start). */
  readonly atMs: number;
  /** Milliseconds since the previous recorded stage. */
  readonly sincePreviousMs: number;
  readonly recordedAt: string;
  readonly memory: DesktopMainMemorySample;
  readonly detail?: DesktopStartupDetail;
}

export interface StartupDiagnosticsOptions {
  readonly enabled: boolean;
  readonly now?: () => number;
  readonly wallClock?: () => Date;
  readonly sampleMemory?: () => DesktopMainMemorySample;
  readonly write?: (record: DesktopStartupStageRecord) => void;
  readonly maxRecords?: number;
}

export interface StartupDiagnosticsRecorder {
  readonly enabled: boolean;
  mark(stage: DesktopStartupStage, detail?: DesktopStartupDetail): DesktopStartupStageRecord | null;
  getRecords(): readonly DesktopStartupStageRecord[];
}

/** Returns true when the explicit desktop startup diagnostics mode is enabled. */
export function isStartupDiagnosticsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean {
  const flag = env.MEMOFLOW_DESKTOP_DIAGNOSTICS?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  return argv.includes('--desktop-diagnostics');
}

function bytesFromKb(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 1024);
}

function readBrowserProcessMetric(): Electron.ProcessMetric | undefined {
  const getAppMetrics = (app as { getAppMetrics?: () => Electron.ProcessMetric[] } | undefined)
    ?.getAppMetrics;
  if (typeof getAppMetrics !== 'function') return undefined;
  try {
    const metrics = getAppMetrics.call(app);
    const browser = metrics.find(
      (metric) => metric.type === 'Browser' && Number(metric.pid) === process.pid,
    );
    return browser ?? metrics.find((metric) => metric.type === 'Browser');
  } catch {
    return undefined;
  }
}

/**
 * Samples main-process memory without summing overlapping metrics.
 * 采样主进程内存，不将重叠指标相加。
 */
export function sampleDesktopMainMemory(
  getAppMetrics?: () => Electron.ProcessMetric[],
): DesktopMainMemorySample {
  const usage = process.memoryUsage();
  const metric = getAppMetrics
    ? (() => {
        try {
          const metrics = getAppMetrics();
          return (
            metrics.find(
              (entry) => entry.type === 'Browser' && Number(entry.pid) === process.pid,
            ) ?? metrics.find((entry) => entry.type === 'Browser')
          );
        } catch {
          return undefined;
        }
      })()
    : readBrowserProcessMetric();
  const memory = (metric?.memory ?? {}) as { workingSetSize?: number; privateBytes?: number };
  const osPrivateWorkingSetBytes = bytesFromKb(memory.privateBytes);
  const osWorkingSetBytes = bytesFromKb(memory.workingSetSize);
  return {
    jsHeapUsedBytes: Math.round(usage.heapUsed),
    jsHeapTotalBytes: Math.round(usage.heapTotal),
    externalBytes: Math.round(usage.external),
    arrayBufferBytes: Math.round(usage.arrayBuffers),
    rssBytes: Math.round(usage.rss),
    ...(osPrivateWorkingSetBytes !== undefined ? { osPrivateWorkingSetBytes } : {}),
    ...(osWorkingSetBytes !== undefined ? { osWorkingSetBytes } : {}),
  };
}

function defaultWriter(
  outputFile: string | undefined,
): (record: DesktopStartupStageRecord) => void {
  let writeFailed = false;
  return (record) => {
    const line = `[startup-diagnostics] ${JSON.stringify(record)}`;
    console.log(line);
    if (!outputFile) return;
    try {
      appendFileSync(outputFile, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (error) {
      if (writeFailed) return;
      writeFailed = true;
      console.warn('[startup-diagnostics] Failed to write diagnostics file', error);
    }
  };
}

/**
 * Creates a startup diagnostics recorder. When disabled, `mark` is a no-op
 * that never samples memory or writes output.
 * 创建启动诊断记录器；关闭时 mark 为空操作，不采样内存也不写输出。
 */
export function createStartupDiagnostics(
  options: StartupDiagnosticsOptions,
): StartupDiagnosticsRecorder {
  const now = options.now ?? (() => performance.now());
  const wallClock = options.wallClock ?? (() => new Date());
  const sampleMemory = options.sampleMemory ?? (() => sampleDesktopMainMemory());
  const write = options.write ?? defaultWriter(process.env.MEMOFLOW_DESKTOP_DIAGNOSTICS_FILE);
  const maxRecords = Math.max(1, options.maxRecords ?? 256);
  const records: DesktopStartupStageRecord[] = [];
  let previousAt = 0;

  return {
    enabled: options.enabled,
    mark(stage, detail) {
      if (!options.enabled) return null;
      const atMs = Math.round(now() * 10) / 10;
      const record: DesktopStartupStageRecord = {
        sequence: records.length + 1,
        stage,
        atMs,
        sincePreviousMs: Math.round((atMs - previousAt) * 10) / 10,
        recordedAt: wallClock().toISOString(),
        memory: sampleMemory(),
        ...(detail ? { detail } : {}),
      };
      previousAt = atMs;
      records.push(record);
      while (records.length > maxRecords) records.shift();
      write(record);
      return record;
    },
    getRecords() {
      return [...records];
    },
  };
}

/** Process-wide recorder used by main-process lifecycle hooks. */
export const startupDiagnostics = createStartupDiagnostics({
  enabled: isStartupDiagnosticsEnabled(),
});
