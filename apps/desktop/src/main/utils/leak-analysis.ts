import type { MemoryProcessCategory } from '@memoflow/desktop-contracts';

/**
 * Pure analysis for the Windows long-running memory and resource leak
 * regression (#1970). The harness in
 * `apps/desktop/e2e/memory-leak/windows-memory-leak.spec.ts` records
 * structured samples; this module compares rounds, derives noise ranges from
 * repeated baselines, classifies trends (cache plateau vs GC fluctuation vs
 * sustained growth), checks bounded resources and post-exit residual
 * processes, and renders the report artifacts.
 *
 * The module is intentionally free of Electron/Node imports so the desktop
 * unit suite can validate the detection logic with stable and simulated
 * growth samples on every platform, including the Linux CI runners where the
 * Windows harness itself cannot run.
 */

/** Fixed phase names shared by the harness, the analysis and the runbook. */
export const LEAK_PHASES = {
  COLD_START: 'cold-start',
  FIRST_EXPAND: 'first-expand',
  PROVIDERS_TOOLS: 'providers-tools',
  TABS: 'tabs',
  COLLAPSE: 'collapse',
  TRAY_TIMEOUT: 'tray-timeout',
  RESTORE: 'restore',
  IDENTITY: 'identity',
  ROUND_START: 'round-start',
  IDLE: 'idle',
  EXIT: 'exit',
} as const;
export type LeakPhaseName = (typeof LEAK_PHASES)[keyof typeof LEAK_PHASES];

/** Metrics that are summed across the processes of one role. */
export const LEAK_SUMMED_METRICS = [
  'privateWorkingSetBytes',
  'commitBytes',
  'jsHeapUsedBytes',
] as const;
export type LeakSummedMetric = (typeof LEAK_SUMMED_METRICS)[number];

/** Metrics that are summed per category to catch accumulating processes. */
export const LEAK_RESOURCE_METRICS = [
  'handles',
  'threads',
  'views',
  'windows',
  'listeners',
  'contents',
] as const;
export type LeakResourceMetric = (typeof LEAK_RESOURCE_METRICS)[number];

export type LeakMetricName = LeakSummedMetric | LeakResourceMetric;

/** Shared RSS is deliberately never summed across processes (#1970). */
export const LEAK_NON_AGGREGATED_METRICS = ['workingSetBytes'] as const;

export interface LeakMissingMetric {
  metric: string;
  reason: string;
}

export interface LeakProcessMetric {
  pid: number;
  /** OS process creation time (epoch ms); guards against PID reuse. */
  startedAtMs: number | null;
  category: MemoryProcessCategory;
  /** Controlled role label mirroring `process-memory.ts`. */
  role: string;
  source: 'electron' | 'os' | 'managed';
  workingSetBytes?: number;
  privateWorkingSetBytes?: number;
  commitBytes?: number;
  jsHeapUsedBytes?: number;
  handles?: number;
  threads?: number;
  /** WebContentsView count attributed to this process. */
  views?: number;
  windows?: number;
  listeners?: number;
  contents?: number;
  /** Grouped `process.getActiveResourcesInfo()` counts (main process only). */
  activeResources?: Record<string, number>;
  missing?: LeakMissingMetric[];
}

type Identity = { pid: number; startedAtMs: number; parent: number };
type Attribution = Pick<LeakProcessMetric, 'category' | 'role' | 'source'>;

/** Retain descendants across reparenting, never transfer ownership to a reused PID. */
export class LeakProcessTree {
  private readonly known = new Map<number, Attribution & { startedAtMs: number }>();

  observe<T extends Identity>(rows: T[], items: (Attribution & { pid: number })[]) {
    const current = new Map(rows.map((row) => [row.pid, row]));
    for (const { pid, category, role, source } of items) {
      const row = current.get(pid);
      if (row) this.known.set(pid, { startedAtMs: row.startedAtMs, category, role, source });
    }
    const live = rows.filter((row) => this.known.get(row.pid)?.startedAtMs === row.startedAtMs);
    for (const parent of live) {
      for (const child of rows) {
        if (
          child.parent !== parent.pid ||
          child.startedAtMs < parent.startedAtMs ||
          this.known.get(child.pid)?.startedAtMs === child.startedAtMs
        )
          continue;
        const owner = this.known.get(parent.pid)!;
        const agent = owner.role === 't3-server' || owner.category === 'external-agent';
        this.known.set(child.pid, {
          startedAtMs: child.startedAtMs,
          category: agent ? 'external-agent' : 'unclassified',
          role: agent ? 't3-agent' : 'descendant',
          source: 'os',
        });
        live.push(child);
      }
    }
    return live.map((row) => ({ ...row, ...this.known.get(row.pid)! }));
  }
}

export interface LeakSample {
  sampledAtMs: number;
  /** 0 = warm-up/cold samples (excluded from trends); >= 1 are comparable cycles. */
  round: number;
  phase: string;
  /** Quiet time elapsed in this business state before the sample was taken. */
  settledMs: number;
  /** Wall-clock cost of collecting this sample; keeps diagnostics overhead auditable. */
  collectionMs: number;
  windows: { total: number; visible: number };
  processes: LeakProcessMetric[];
  missing?: LeakMissingMetric[];
}

export interface LeakResidualProcess {
  pid: number;
  name: string;
  startedAtMs: number | null;
  origin: 'packaged-tree' | 'managed-descendant';
}

export interface LeakResidualCheck {
  checkedAtMs: number;
  residuals: LeakResidualProcess[];
}

export interface LeakEnvironment {
  /** Free-form but complete: version, OS, hardware, policy, layout, sampling. */
  [key: string]: unknown;
}

export interface LeakRecoveryTiming {
  stage: string;
  rounds: number;
  medianMs: number;
  maxMs: number;
}

export interface LeakAnalysisConfig {
  /** Comparable rounds used to derive the per-series noise range (after warm-up). */
  baselineRounds: number;
  /** Minimum comparable rounds required for a trend verdict. */
  minRoundsForTrend: number;
  /**
   * Absolute floor for the sustained-growth alert delta. The alert threshold
   * is `max(noiseRange, growthFloorBytes)` so repeated baselines tighten it.
   */
  growthFloorBytes: number;
  /** Minimal slope a genuinely growing series must show, per round. */
  sustainedSlopeBytesPerRound: number;
  /** Handle growth alert floor per (phase, role) across the run. */
  handleGrowthFloor: number;
  /** Main-process active resource growth alert floor per series. */
  activeResourceGrowthFloor: number;
  /** Allowed absolute drift for resources that must never accumulate. */
  strictResourceAllowance: number;
}

export const DEFAULT_LEAK_ANALYSIS_CONFIG: LeakAnalysisConfig = {
  baselineRounds: 3,
  minRoundsForTrend: 3,
  growthFloorBytes: 16 * 1024 * 1024,
  sustainedSlopeBytesPerRound: 0,
  handleGrowthFloor: 8,
  activeResourceGrowthFloor: 8,
  strictResourceAllowance: 1,
};

export type LeakTrendClassification =
  | 'sustained-growth'
  | 'gc-fluctuation'
  | 'plateau'
  | 'insufficient-data'
  | 'missing';

export interface LeakMemorySeriesResult {
  phase: string;
  category: MemoryProcessCategory;
  role: string;
  metric: LeakSummedMetric;
  /** Settled value per comparable round, oldest first. */
  values: number[];
  roundsCounted: number;
  noiseRangeBytes: number | null;
  alertThresholdBytes: number | null;
  firstThirdMedianBytes: number | null;
  lastThirdMedianBytes: number | null;
  medianDeltaBytes: number | null;
  slopeBytesPerRound: number | null;
  amplitudeBytes: number | null;
  classification: LeakTrendClassification;
  /** A sustained-growth verdict fails the gate. */
  fail: boolean;
  /** Rounds where at least one process of the role did not report the metric. */
  partialCoverageRounds: number;
}

export interface LeakResourceSeriesResult {
  phase: string;
  category: MemoryProcessCategory;
  role: string;
  metric: LeakResourceMetric;
  values: number[];
  roundsCounted: number;
  noiseRange: number | null;
  firstThirdMedian: number | null;
  lastThirdMedian: number | null;
  medianDelta: number | null;
  classification: 'bounded' | 'unbounded' | 'insufficient-data' | 'missing';
  fail: boolean;
  partialCoverageRounds: number;
}

export interface LeakActiveResourceSeriesResult {
  resource: string;
  phase: string;
  values: number[];
  roundsCounted: number;
  noiseRange: number | null;
  medianDelta: number | null;
  classification: 'bounded' | 'unbounded' | 'insufficient-data' | 'missing';
  fail: boolean;
}

export interface LeakReport {
  environment: LeakEnvironment;
  config: LeakAnalysisConfig;
  memorySeries: LeakMemorySeriesResult[];
  resourceSeries: LeakResourceSeriesResult[];
  activeResourceSeries: LeakActiveResourceSeriesResult[];
  residuals: {
    checkedAtMs: number | null;
    count: number;
    classification: 'unchecked' | 'clean' | 'residual-processes';
    processes: LeakResidualProcess[];
    fail: boolean;
  };
  recoveryTimings: LeakRecoveryTiming[];
  overall: 'pass' | 'fail';
  failReasons: string[];
}

// ============ Statistics helpers ============

export function median(values: number[]): number {
  if (values.length === 0) throw new Error('median requires at least one value');
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Least-squares slope over index-based x values (0, 1, 2, ...). */
export function linearRegressionSlope(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumY = 0;
  let sumXY = 0;
  for (let i = 0; i < n; i += 1) {
    sumY += values[i]!;
    sumXY += i * values[i]!;
  }
  const sumX = (n * (n - 1)) / 2;
  const sumX2 = (n * (n - 1) * (2 * n - 1)) / 6;
  const denominator = n * sumX2 - sumX * sumX;
  if (denominator === 0) return 0;
  return (n * sumXY - sumX * sumY) / denominator;
}

function thirdsMedian(values: number[], which: 'first' | 'last'): number | null {
  if (values.length === 0) return null;
  if (values.length < 3) return median(values);
  const third = Math.ceil(values.length / 3);
  const slice = which === 'first' ? values.slice(0, third) : values.slice(values.length - third);
  return median(slice);
}

// ============ Sample aggregation ============

/** Compare complete totals only. Missing PIDs would cause false drops. */
export function categoryRoundsByMetric(
  samples: LeakSample[],
  phase: string,
  category: MemoryProcessCategory,
  metric: LeakMetricName,
  role?: string,
) {
  const rounds = new Map<number, LeakSample>();
  for (const sample of samples) {
    if (sample.round > 0 && sample.phase === phase) rounds.set(sample.round, sample);
  }
  const values: number[] = [];
  let partialCoverageRounds = 0;
  for (const sample of [...rounds.values()].sort((a, b) => a.round - b.round)) {
    const group = sample.processes.filter(
      (process) => process.category === category && (!role || process.role === role),
    );
    if (!group.length) continue;
    if (group.some((process) => !Number.isFinite(process[metric]))) {
      partialCoverageRounds++;
      continue;
    }
    values.push(group.reduce((sum, process) => sum + process[metric]!, 0));
  }
  return { values, partialCoverageRounds };
}

/** Main-process grouped active resource counts per round for one phase. */
export function activeResourceRounds(
  samples: LeakSample[],
  phase: string,
  resource: string,
): number[] {
  const rounds = new Map<number, number>();
  for (const sample of samples) {
    if (sample.round < 1 || sample.phase !== phase) continue;
    const entry = sample.processes.find(
      (process) => process.category === 'main' && process.activeResources,
    );
    const value = entry?.activeResources?.[resource];
    if (typeof value === 'number') rounds.set(sample.round, value);
  }
  return [...rounds.entries()].sort((left, right) => left[0] - right[0]).map(([, value]) => value);
}

/** All main-process active resource names seen in comparable samples. */
export function observedActiveResources(samples: LeakSample[], phase: string): string[] {
  const names = new Set<string>();
  for (const sample of samples) {
    if (sample.round < 1 || sample.phase !== phase) continue;
    for (const process of sample.processes) {
      if (process.category !== 'main') continue;
      for (const name of Object.keys(process.activeResources ?? {})) names.add(name);
    }
  }
  return [...names].sort();
}

function observedRoles(samples: LeakSample[], phase: string) {
  const roles = new Map<string, Pick<LeakProcessMetric, 'category' | 'role'>>();
  for (const sample of samples) {
    if (sample.round < 1 || sample.phase !== phase) continue;
    for (const { category, role } of sample.processes)
      roles.set(category + ':' + role, { category, role });
  }
  return roles.values();
}

/** Phase names that carry comparable (round >= 1) samples, in first-seen order. */
export function observedComparablePhases(samples: LeakSample[]): string[] {
  const phases: string[] = [];
  for (const sample of samples) {
    if (sample.round < 1 || phases.includes(sample.phase)) continue;
    phases.push(sample.phase);
  }
  return phases;
}

// ============ Classification ============

export function classifyMemorySeries(
  values: number[],
  config: LeakAnalysisConfig,
): {
  noiseRangeBytes: number;
  alertThresholdBytes: number;
  firstThirdMedianBytes: number | null;
  lastThirdMedianBytes: number | null;
  medianDeltaBytes: number | null;
  slopeBytesPerRound: number;
  amplitudeBytes: number;
  classification: LeakTrendClassification;
  fail: boolean;
} {
  const baseline = values.slice(0, Math.max(1, Math.min(config.baselineRounds, values.length)));
  const noiseRangeBytes = baseline.length > 0 ? Math.max(...baseline) - Math.min(...baseline) : 0;
  const alertThresholdBytes = Math.max(noiseRangeBytes, config.growthFloorBytes);
  const firstThirdMedianBytes = thirdsMedian(values, 'first');
  const lastThirdMedianBytes = thirdsMedian(values, 'last');
  const medianDeltaBytes =
    firstThirdMedianBytes !== null && lastThirdMedianBytes !== null
      ? lastThirdMedianBytes - firstThirdMedianBytes
      : null;
  const slopeBytesPerRound = linearRegressionSlope(values);
  const amplitudeBytes = values.length > 0 ? Math.max(...values) - Math.min(...values) : 0;

  let classification: LeakTrendClassification;
  // A one-time cache fill can shift both the median and the global slope.
  const tail = values.slice(-Math.max(3, Math.ceil(values.length / 2)));
  const noisy = noiseRangeBytes >= config.growthFloorBytes || amplitudeBytes > 2 * noiseRangeBytes;
  if (values.length < config.minRoundsForTrend) {
    classification = 'insufficient-data';
  } else if (
    medianDeltaBytes !== null &&
    medianDeltaBytes >= alertThresholdBytes &&
    slopeBytesPerRound > config.sustainedSlopeBytesPerRound &&
    linearRegressionSlope(tail) > 0
  ) {
    classification = 'sustained-growth';
  } else if (
    medianDeltaBytes !== null &&
    Math.abs(medianDeltaBytes) < alertThresholdBytes &&
    noisy
  ) {
    // Swings at or beyond the baseline noise without a persistent offset:
    // GC fluctuation, not a leak.
    classification = 'gc-fluctuation';
  } else {
    // Flat, including a settled cache plateau at any level.
    classification = 'plateau';
  }
  return {
    noiseRangeBytes,
    alertThresholdBytes,
    firstThirdMedianBytes,
    lastThirdMedianBytes,
    medianDeltaBytes,
    slopeBytesPerRound,
    amplitudeBytes,
    classification,
    fail: classification === 'sustained-growth',
  };
}

export function classifyResourceSeries(
  values: number[],
  config: LeakAnalysisConfig,
  floor: number,
  strict: boolean,
): {
  noiseRange: number;
  firstThirdMedian: number | null;
  lastThirdMedian: number | null;
  medianDelta: number | null;
  classification: 'bounded' | 'unbounded' | 'insufficient-data' | 'missing';
  fail: boolean;
} {
  if (values.length === 0) {
    return {
      noiseRange: 0,
      firstThirdMedian: null,
      lastThirdMedian: null,
      medianDelta: null,
      classification: 'missing',
      fail: false,
    };
  }
  const firstThirdMedian = thirdsMedian(values, 'first');
  const lastThirdMedian = thirdsMedian(values, 'last');
  const medianDelta =
    firstThirdMedian !== null && lastThirdMedian !== null
      ? lastThirdMedian - firstThirdMedian
      : null;
  const baseline = values.slice(0, Math.max(1, Math.min(config.baselineRounds, values.length)));
  const noiseRange = Math.max(...baseline) - Math.min(...baseline);
  if (values.length < config.minRoundsForTrend) {
    return {
      noiseRange,
      firstThirdMedian,
      lastThirdMedian,
      medianDelta,
      classification: 'insufficient-data',
      fail: false,
    };
  }
  const unbounded = strict
    ? medianDelta !== null && medianDelta > config.strictResourceAllowance
    : medianDelta !== null &&
      medianDelta >= Math.max(noiseRange, floor) &&
      linearRegressionSlope(values) > 0;
  return {
    noiseRange,
    firstThirdMedian,
    lastThirdMedian,
    medianDelta,
    classification: unbounded ? 'unbounded' : 'bounded',
    fail: unbounded,
  };
}

// ============ Report ============

export interface BuildLeakReportInput {
  samples: LeakSample[];
  residuals: LeakResidualCheck | null;
  config?: LeakAnalysisConfig;
  environment?: LeakEnvironment;
  recoveryStageSamples?: Array<{ stage: string; durationsMs: number[] }>;
}

export function buildLeakReport(input: BuildLeakReportInput): LeakReport {
  const config = input.config ?? DEFAULT_LEAK_ANALYSIS_CONFIG;
  const samples = input.samples;
  const failReasons: string[] = [];

  const memorySeries: LeakMemorySeriesResult[] = [];
  const resourceSeries: LeakResourceSeriesResult[] = [];
  const activeResourceSeries: LeakActiveResourceSeriesResult[] = [];

  for (const phase of observedComparablePhases(samples)) {
    for (const { category, role } of observedRoles(samples, phase)) {
      for (const metric of LEAK_SUMMED_METRICS) {
        const { values, partialCoverageRounds } = categoryRoundsByMetric(
          samples,
          phase,
          category,
          metric,
          role,
        );
        if (values.length === 0) {
          if (partialCoverageRounds > 0) {
            memorySeries.push({
              phase,
              category,
              role,
              metric,
              values: [],
              roundsCounted: 0,
              noiseRangeBytes: null,
              alertThresholdBytes: null,
              firstThirdMedianBytes: null,
              lastThirdMedianBytes: null,
              medianDeltaBytes: null,
              slopeBytesPerRound: null,
              amplitudeBytes: null,
              classification: 'missing',
              fail: false,
              partialCoverageRounds,
            });
          }
          continue;
        }
        const classified = classifyMemorySeries(values, config);
        memorySeries.push({
          phase,
          category,
          role,
          metric,
          values,
          roundsCounted: values.length,
          partialCoverageRounds,
          ...classified,
        });
        if (classified.fail) {
          failReasons.push(`sustained-growth:${phase}:${role}:${metric}`);
        }
      }

      for (const metric of LEAK_RESOURCE_METRICS) {
        const { values, partialCoverageRounds } = categoryRoundsByMetric(
          samples,
          phase,
          category,
          metric,
          role,
        );
        if (values.length === 0 && partialCoverageRounds === 0) continue;
        const classified = classifyResourceSeries(
          values,
          config,
          metric === 'handles' ? config.handleGrowthFloor : config.activeResourceGrowthFloor,
          metric !== 'handles' && metric !== 'threads',
        );
        resourceSeries.push({
          phase,
          category,
          role,
          metric,
          values,
          roundsCounted: values.length,
          partialCoverageRounds,
          ...classified,
        });
        if (classified.fail) {
          failReasons.push(`unbounded-resource:${phase}:${role}:${metric}`);
        }
      }
    }

    for (const resource of observedActiveResources(samples, phase)) {
      const values = activeResourceRounds(samples, phase, resource);
      if (values.length === 0) continue;
      const classified = classifyResourceSeries(
        values,
        config,
        config.activeResourceGrowthFloor,
        false,
      );
      activeResourceSeries.push({
        resource,
        phase,
        values,
        roundsCounted: values.length,
        ...classified,
      });
      if (classified.fail) {
        failReasons.push(`unbounded-active-resource:${phase}:${resource}`);
      }
    }
  }

  const residualList = input.residuals?.residuals ?? [];
  const residualFail = !input.residuals || residualList.length > 0;
  if (!input.residuals) failReasons.push('unchecked-exit');
  if (
    !memorySeries.some(
      (series) =>
        series.category === 'main' &&
        series.metric === 'privateWorkingSetBytes' &&
        series.roundsCounted >= config.minRoundsForTrend,
    )
  )
    failReasons.push('insufficient-main-samples');
  if (residualList.length) {
    failReasons.push(
      `residual-processes:${residualList.map((entry) => `${entry.pid}:${entry.origin}`).join(',')}`,
    );
  }

  const recoveryTimings: LeakRecoveryTiming[] = [];
  for (const stage of input.recoveryStageSamples ?? []) {
    if (stage.durationsMs.length === 0) continue;
    recoveryTimings.push({
      stage: stage.stage,
      rounds: stage.durationsMs.length,
      medianMs: median(stage.durationsMs),
      maxMs: Math.max(...stage.durationsMs),
    });
  }

  return {
    environment: input.environment ?? {},
    config,
    memorySeries,
    resourceSeries,
    activeResourceSeries,
    residuals: {
      checkedAtMs: input.residuals?.checkedAtMs ?? null,
      count: residualList.length,
      classification: !input.residuals
        ? 'unchecked'
        : residualFail
          ? 'residual-processes'
          : 'clean',
      processes: residualList,
      fail: residualFail,
    },
    recoveryTimings,
    overall: failReasons.length > 0 ? 'fail' : 'pass',
    failReasons,
  };
}

// ============ Rendering ============

export interface TrendSeriesInput {
  label: string;
  values: number[];
}

export interface RenderTrendOptions {
  title: string;
  /** Value label rendered on the y axis, e.g. `MiB` or `handles`. */
  unit: string;
  /** Divisor applied before rendering, e.g. 1048576 for MiB. */
  scale?: number;
  width?: number;
  height?: number;
}

/**
 * Deterministic SVG line chart for the report artifacts. No external
 * dependencies, no content from the sampled app beyond aggregate numbers.
 */
export function renderTrendSvg(series: TrendSeriesInput[], options: RenderTrendOptions): string {
  const scale = options.scale ?? 1;
  const width = options.width ?? 960;
  const height = options.height ?? 420;
  const padding = {
    top: 36,
    right: 24,
    bottom: 44 + 16 * Math.floor(Math.max(0, series.length - 1) / 4),
    left: 76,
  };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const points = series.flatMap((entry) => entry.values.map((value) => value / scale));
  const minX = 0;
  const maxX = Math.max(1, ...series.map((entry) => entry.values.length - 1));
  const minY = points.length > 0 ? Math.min(...points) : 0;
  const maxY = points.length > 0 ? Math.max(...points) : 1;
  const spanY = maxY === minY ? 1 : maxY - minY;
  const x = (index: number) => padding.left + (maxX === minX ? 0 : (index / maxX) * plotWidth);
  const y = (value: number) => padding.top + plotHeight - ((value - minY) / spanY) * plotHeight;

  const palette = [
    '#2563eb',
    '#dc2626',
    '#16a34a',
    '#9333ea',
    '#ea580c',
    '#0891b2',
    '#65a30d',
    '#be185d',
  ];
  const body = series
    .map((entry, seriesIndex) => {
      const color = palette[seriesIndex % palette.length]!;
      const path = entry.values
        .map((value, index) => `${index === 0 ? 'M' : 'L'} ${x(index)} ${y(value / scale)}`)
        .join(' ');
      const label = escapeXml(entry.label);
      const labelX = padding.left + (seriesIndex % 4) * ((plotWidth - 8) / 4);
      const labelY = height - padding.bottom + 26 + 16 * Math.floor(seriesIndex / 4);
      return `<path d="${path}" fill="none" stroke="${color}" stroke-width="2"/><text x="${labelX}" y="${labelY}" font-size="11" fill="${color}">${label}</text>`;
    })
    .join('');

  const yTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((fraction) => minY + spanY * fraction)
    .map(
      (value) =>
        `<line x1="${padding.left}" x2="${width - padding.right}" y1="${y(value)}" y2="${y(value)}" stroke="#e2e8f0"/><text x="${padding.left - 8}" y="${y(value) + 4}" font-size="11" fill="#475569" text-anchor="end">${formatTick(value)}</text>`,
    )
    .join('');
  const xTicks = [0, Math.round(maxX / 2), maxX]
    .filter((tick, index, ticks) => ticks.indexOf(tick) === index)
    .map(
      (tick) =>
        `<line x1="${x(tick)}" x2="${x(tick)}" y1="${padding.top}" y2="${padding.top + plotHeight}" stroke="#f1f5f9"/><text x="${x(tick)}" y="${height - padding.bottom + 14}" font-size="11" fill="#475569" text-anchor="middle">${tick}</text>`,
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#ffffff"/>
  <text x="${padding.left}" y="20" font-size="14" font-weight="600" fill="#0f172a">${escapeXml(options.title)}</text>
  <text x="${padding.left}" y="${height - 6}" font-size="11" fill="#475569">round (oldest to newest) - ${escapeXml(options.unit)}</text>
  ${yTicks}
  ${xTicks}
  ${body}
</svg>`;
}

function formatTick(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return 'n/a';
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(mib >= 100 ? 0 : 1)} MiB`;
}

function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'n/a';
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** Markdown report for the PR / run artifacts. */
export function formatLeakReportMarkdown(report: LeakReport): string {
  const lines: string[] = [];
  lines.push('# Windows memory leak regression report', '');
  lines.push(`Overall: **${report.overall}**`, '');
  if (report.failReasons.length > 0) {
    lines.push('Failure reasons:', '');
    for (const reason of report.failReasons) lines.push(`- \`${reason}\``);
    lines.push('');
  }
  lines.push('## Environment', '');
  for (const [key, value] of Object.entries(report.environment)) {
    lines.push(`- **${key}**: ${String(value)}`);
  }
  lines.push('', '## Configuration', '');
  lines.push(
    `- baselineRounds: ${report.config.baselineRounds}`,
    `- minRoundsForTrend: ${report.config.minRoundsForTrend}`,
    `- growthFloorBytes: ${formatBytes(report.config.growthFloorBytes)}`,
    `- sustainedSlopeBytesPerRound: ${formatBytes(report.config.sustainedSlopeBytesPerRound)}`,
    `- handleGrowthFloor: ${report.config.handleGrowthFloor}`,
    `- activeResourceGrowthFloor: ${report.config.activeResourceGrowthFloor}`,
    '- alert threshold per series: max(baseline noise range, growth floor)',
    '',
  );

  lines.push('## Memory trends (settled samples per round)', '');
  const memorySeries = report.memorySeries.filter((entry) => entry.roundsCounted > 0);
  if (memorySeries.length === 0) {
    lines.push('_No comparable memory series were recorded._', '');
  } else {
    lines.push(
      '| phase | role | metric | rounds | noise | alert | first/last third median | delta | slope/round | classification |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const entry of memorySeries) {
      lines.push(
        `| ${entry.phase} | ${entry.role} | ${entry.metric} | ${entry.roundsCounted} | ${formatBytes(entry.noiseRangeBytes)} | ${formatBytes(entry.alertThresholdBytes)} | ${formatBytes(entry.firstThirdMedianBytes)} / ${formatBytes(entry.lastThirdMedianBytes)} | ${formatBytes(entry.medianDeltaBytes)} | ${formatBytes(entry.slopeBytesPerRound)} | ${entry.classification} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Bounded resources (views / handles / threads)', '');
  const resourceSeries = report.resourceSeries.filter((entry) => entry.roundsCounted > 0);
  if (resourceSeries.length === 0) {
    lines.push('_No comparable resource series were recorded._', '');
  } else {
    lines.push(
      '| phase | role | metric | rounds | noise | first/last third median | delta | classification |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const entry of resourceSeries) {
      lines.push(
        `| ${entry.phase} | ${entry.role} | ${entry.metric} | ${entry.roundsCounted} | ${formatNumber(entry.noiseRange)} | ${formatNumber(entry.firstThirdMedian)} / ${formatNumber(entry.lastThirdMedian)} | ${formatNumber(entry.medianDelta)} | ${entry.classification} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Main-process active resources', '');
  if (report.activeResourceSeries.length === 0) {
    lines.push('_No main-process active resource counts were recorded._', '');
  } else {
    lines.push(
      '| phase | resource | rounds | noise | delta | classification |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const entry of report.activeResourceSeries) {
      lines.push(
        `| ${entry.phase} | ${entry.resource} | ${entry.roundsCounted} | ${formatNumber(entry.noiseRange)} | ${formatNumber(entry.medianDelta)} | ${entry.classification} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Residual processes after full exit', '');
  lines.push(
    `Classification: **${report.residuals.classification}** (${report.residuals.count} process(es))`,
    '',
  );
  for (const process of report.residuals.processes) {
    lines.push(`- pid ${process.pid} (${process.origin}, ${process.name})`);
  }
  lines.push('', '## Recovery timings', '');
  if (report.recoveryTimings.length === 0) {
    lines.push('_No recovery timings were recorded._', '');
  } else {
    lines.push('| stage | rounds | median | max |', '| --- | --- | --- | --- |');
    for (const timing of report.recoveryTimings) {
      lines.push(
        `| ${timing.stage} | ${timing.rounds} | ${timing.medianMs} ms | ${timing.maxMs} ms |`,
      );
    }
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}
