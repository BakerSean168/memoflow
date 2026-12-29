import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEAK_ANALYSIS_CONFIG,
  LEAK_PHASES,
  LeakProcessTree,
  activeResourceRounds,
  buildLeakReport,
  categoryRoundsByMetric,
  classifyMemorySeries,
  classifyResourceSeries,
  formatLeakReportMarkdown,
  linearRegressionSlope,
  median,
  observedActiveResources,
  renderTrendSvg,
  type LeakProcessMetric,
  type LeakSample,
} from './leak-analysis';

const MiB = 1024 * 1024;

function processMetric(
  overrides: Partial<LeakProcessMetric> & { category: LeakProcessMetric['category'] },
): LeakProcessMetric {
  return {
    pid: 1000,
    startedAtMs: 1_700_000_000_000,
    role: overrides.category,
    source: 'electron',
    ...overrides,
  };
}

function sample(
  round: number,
  phase: string,
  processes: LeakProcessMetric[],
  overrides: Partial<LeakSample> = {},
): LeakSample {
  return {
    sampledAtMs: 1_700_000_000_000 + round * 60_000,
    round,
    phase,
    settledMs: 15_000,
    collectionMs: 420,
    windows: { total: 1, visible: 1 },
    processes,
    ...overrides,
  };
}

function mainProcess(privateMiB: number, handles = 900): LeakProcessMetric {
  return processMetric({
    category: 'main',
    role: 'main',
    pid: 10,
    privateWorkingSetBytes: privateMiB * MiB,
    commitBytes: (privateMiB + 40) * MiB,
    handles,
    threads: 12,
    activeResources: { Timeout: 6, TCPSocketWrap: 2 },
  });
}

function chatProcess(privateMiB: number, views = 1, handles = 300): LeakProcessMetric {
  return processMetric({
    category: 't3-chat',
    role: 't3-chat',
    pid: 11,
    privateWorkingSetBytes: privateMiB * MiB,
    jsHeapUsedBytes: Math.round(privateMiB * 0.5) * MiB,
    views,
    handles,
  });
}

describe('leak-analysis statistics', () => {
  it('median picks the middle value and averages pairs', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(() => median([])).toThrow();
  });

  it('linearRegressionSlope detects flat and rising series', () => {
    expect(linearRegressionSlope([5, 5, 5, 5])).toBe(0);
    expect(linearRegressionSlope([1, 2, 3, 4])).toBeCloseTo(1, 6);
    expect(linearRegressionSlope([4, 3, 2, 1])).toBeCloseTo(-1, 6);
    expect(linearRegressionSlope([7])).toBe(0);
  });
});

describe('classifyMemorySeries', () => {
  const config = { ...DEFAULT_LEAK_ANALYSIS_CONFIG, growthFloorBytes: 8 * MiB };

  it('classifies a stable series as plateau without failing', () => {
    const result = classifyMemorySeries([100 * MiB, 101 * MiB, 99 * MiB, 100 * MiB], config);
    expect(result.classification).toBe('plateau');
    expect(result.noiseRangeBytes).toBe(2 * MiB);
    expect(result.alertThresholdBytes).toBe(8 * MiB);
    expect(result.fail).toBe(false);
  });

  it('uses the baseline noise range as the alert threshold when it exceeds the floor', () => {
    const result = classifyMemorySeries([100 * MiB, 120 * MiB, 105 * MiB, 110 * MiB, 112 * MiB], {
      ...config,
      baselineRounds: 2,
    });
    expect(result.noiseRangeBytes).toBe(20 * MiB);
    expect(result.alertThresholdBytes).toBe(20 * MiB);
  });

  it('classifies GC sawtooth swings as gc-fluctuation, not a leak', () => {
    const result = classifyMemorySeries(
      [100 * MiB, 140 * MiB, 100 * MiB, 139 * MiB, 101 * MiB, 140 * MiB],
      config,
    );
    expect(result.classification).toBe('gc-fluctuation');
    expect(result.fail).toBe(false);
  });

  it('detects simulated sustained growth and fails the gate', () => {
    const result = classifyMemorySeries(
      [100, 40, 80, 120, 160, 200].map((value) => value * MiB),
      config,
    );
    expect(result.classification).toBe('sustained-growth');
    expect(result.fail).toBe(true);
    expect(result.medianDeltaBytes).toBeGreaterThan(0);
    expect(result.slopeBytesPerRound).toBeGreaterThan(0);
  });

  it('accepts growth that settled on a higher plateau mid-run', () => {
    const result = classifyMemorySeries(
      [100 * MiB, 100 * MiB, 100 * MiB, 160 * MiB, 160 * MiB, 160 * MiB],
      config,
    );
    expect(result.classification).toBe('plateau');
  });

  it('requires a minimum number of rounds before judging a trend', () => {
    const result = classifyMemorySeries([100 * MiB, 200 * MiB], config);
    expect(result.classification).toBe('insufficient-data');
    expect(result.fail).toBe(false);
  });
});

describe('classifyResourceSeries', () => {
  const config = DEFAULT_LEAK_ANALYSIS_CONFIG;

  it('flags unbounded handle growth', () => {
    const values = [900, 940, 980, 1050, 1120, 1200];
    const result = classifyResourceSeries(values, config, config.handleGrowthFloor, false);
    expect(result.classification).toBe('unbounded');
    expect(result.fail).toBe(true);
  });

  it('keeps noisy-but-bounded handles within the gate', () => {
    const values = [900, 960, 905, 955, 910];
    const result = classifyResourceSeries(values, config, config.handleGrowthFloor, false);
    expect(result.classification).toBe('bounded');
    expect(result.fail).toBe(false);
  });

  it('treats views strictly: any drift beyond the allowance is unbounded', () => {
    const growing = classifyResourceSeries([1, 1, 2, 2, 3], config, 0, true);
    expect(growing.classification).toBe('unbounded');
    const jitter = classifyResourceSeries([1, 2, 1, 2, 1], config, 0, true);
    expect(jitter.classification).toBe('bounded');
  });

  it('reports missing and insufficient data without failing', () => {
    expect(classifyResourceSeries([], config, 0, false).classification).toBe('missing');
    expect(classifyResourceSeries([5], config, 0, false).classification).toBe('insufficient-data');
  });
});

describe('leak sample aggregation', () => {
  it('tracks orphaned agents without counting reused PIDs after shutdown', () => {
    const tree = new LeakProcessTree();
    const server = { pid: 10, parent: 1, startedAtMs: 100 };
    const agent = { pid: 11, parent: 10, startedAtMs: 200 };
    const rows = tree.observe(
      [server, agent],
      [{ pid: 10, category: 'services', role: 't3-server', source: 'managed' }],
    );
    expect(rows[1]?.category).toBe('external-agent');
    expect(
      tree.observe([{ ...server, startedAtMs: 300 }, agent], []).map((row) => row.pid),
    ).toEqual([11]);
    expect(tree.observe([{ ...agent, startedAtMs: 400 }], [])).toEqual([]);
  });

  it('does not hide slow growth in a service behind a shrinking sibling', () => {
    const samples = Array.from({ length: 60 }, (_, round) =>
      sample(round + 1, 'restore', [
        { ...mainProcess(80 + round / 2), category: 'services', role: 't3-server' },
        { ...mainProcess(90 - round / 2), category: 'services', role: 'utility', pid: 20 },
      ]),
    );
    expect(buildLeakReport({ samples, residuals: null }).failReasons).toContain(
      'sustained-growth:restore:t3-server:privateWorkingSetBytes',
    );
  });
  it('sums a category metric per round and keeps the last settled sample', () => {
    const samples = [
      sample(1, LEAK_PHASES.ROUND_START, [mainProcess(120), chatProcess(80), chatProcess(20)]),
      sample(1, LEAK_PHASES.ROUND_START, [mainProcess(118), chatProcess(78), chatProcess(20)]),
      sample(2, LEAK_PHASES.ROUND_START, [mainProcess(121), chatProcess(79), chatProcess(21)]),
    ];
    const { values, partialCoverageRounds } = categoryRoundsByMetric(
      samples,
      LEAK_PHASES.ROUND_START,
      't3-chat',
      'privateWorkingSetBytes',
    );
    expect(values).toEqual([98 * MiB, 100 * MiB]);
    expect(partialCoverageRounds).toBe(0);
  });

  it('never treats a missing measurement as zero', () => {
    const samples = [
      sample(1, LEAK_PHASES.ROUND_START, [
        mainProcess(120),
        processMetric({ category: 't3-providers', role: 't3-providers', pid: 12 }),
      ]),
      sample(2, LEAK_PHASES.ROUND_START, [
        mainProcess(121),
        processMetric({
          category: 't3-providers',
          role: 't3-providers',
          pid: 12,
          privateWorkingSetBytes: 30 * MiB,
        }),
      ]),
    ];
    const { values, partialCoverageRounds } = categoryRoundsByMetric(
      samples,
      LEAK_PHASES.ROUND_START,
      't3-providers',
      'privateWorkingSetBytes',
    );
    expect(values).toEqual([30 * MiB]);
    expect(partialCoverageRounds).toBe(1);
    const empty = categoryRoundsByMetric(
      samples,
      LEAK_PHASES.ROUND_START,
      'gpu',
      'privateWorkingSetBytes',
    );
    expect(empty.values).toEqual([]);
  });

  it('counts all processes for resource metrics', () => {
    const samples = [
      sample(1, LEAK_PHASES.ROUND_START, [
        mainProcess(120, 900),
        chatProcess(80, 1, 350),
        chatProcess(80, 1, 260),
      ]),
    ];
    const { values } = categoryRoundsByMetric(
      samples,
      LEAK_PHASES.ROUND_START,
      't3-chat',
      'handles',
    );
    expect(values).toEqual([610]);
  });

  it('excludes warm-up rounds and tracks main-process active resources', () => {
    const samples = [
      sample(0, LEAK_PHASES.COLD_START, [mainProcess(200, 700)]),
      sample(1, LEAK_PHASES.ROUND_START, [mainProcess(120, 900)]),
      sample(2, LEAK_PHASES.ROUND_START, [mainProcess(121, 910)]),
      sample(3, LEAK_PHASES.ROUND_START, [mainProcess(122, 905)]),
    ];
    expect(
      categoryRoundsByMetric(samples, LEAK_PHASES.ROUND_START, 'main', 'privateWorkingSetBytes')
        .values,
    ).toEqual([120 * MiB, 121 * MiB, 122 * MiB]);
    expect(activeResourceRounds(samples, LEAK_PHASES.ROUND_START, 'Timeout')).toEqual([6, 6, 6]);
    expect(observedActiveResources(samples, LEAK_PHASES.ROUND_START)).toEqual([
      'TCPSocketWrap',
      'Timeout',
    ]);
  });
});

describe('buildLeakReport', () => {
  const config = {
    ...DEFAULT_LEAK_ANALYSIS_CONFIG,
    growthFloorBytes: 8 * MiB,
    minRoundsForTrend: 3,
  };

  function stableSamples(rounds: number, mainMiB = 120, chatMiB = 80): LeakSample[] {
    const samples: LeakSample[] = [
      sample(0, LEAK_PHASES.COLD_START, [mainProcess(200), chatProcess(140)]),
      sample(0, LEAK_PHASES.FIRST_EXPAND, [mainProcess(180), chatProcess(120)]),
    ];
    for (let round = 1; round <= rounds; round += 1) {
      samples.push(
        sample(round, LEAK_PHASES.ROUND_START, [mainProcess(mainMiB), chatProcess(chatMiB)]),
        sample(round, LEAK_PHASES.TABS, [mainProcess(mainMiB + 2), chatProcess(chatMiB + 3)]),
        sample(round, LEAK_PHASES.COLLAPSE, [mainProcess(mainMiB), chatProcess(chatMiB, 0)]),
      );
    }
    return samples;
  }

  it('passes a stable run with clean residual checks and bounded resources', () => {
    const report = buildLeakReport({
      samples: stableSamples(9),
      residuals: { checkedAtMs: 1_700_000_900_000, residuals: [] },
      config,
      environment: { version: '1.2.3', platform: 'win32' },
      recoveryStageSamples: [{ stage: LEAK_PHASES.RESTORE, durationsMs: [800, 900, 1000] }],
    });
    expect(report.overall).toBe('pass');
    expect(report.failReasons).toEqual([]);
    expect(report.residuals.classification).toBe('clean');
    const roundStartMemory = report.memorySeries.filter(
      (entry) => entry.phase === LEAK_PHASES.ROUND_START,
    );
    expect(roundStartMemory.length).toBeGreaterThan(0);
    for (const entry of roundStartMemory) {
      expect(['plateau', 'missing']).toContain(entry.classification);
    }
    const restore = report.recoveryTimings.find((entry) => entry.stage === LEAK_PHASES.RESTORE);
    expect(restore?.medianMs).toBe(900);
    expect(restore?.maxMs).toBe(1000);
  });

  it('fails on simulated sustained growth in one role', () => {
    const samples = stableSamples(9).map((entry) => {
      if (entry.round < 1) return entry;
      return {
        ...entry,
        processes: entry.processes.map((process) =>
          process.category === 't3-chat'
            ? { ...process, privateWorkingSetBytes: (80 + entry.round * 12) * MiB }
            : process,
        ),
      };
    });
    const report = buildLeakReport({ samples, residuals: null, config });
    expect(report.overall).toBe('fail');
    expect(report.failReasons).toContain(
      `sustained-growth:${LEAK_PHASES.ROUND_START}:t3-chat:privateWorkingSetBytes`,
    );
  });

  it('fails on unbounded view accumulation', () => {
    const samples = stableSamples(9).map((entry) => {
      if (entry.round < 1) return entry;
      return {
        ...entry,
        processes: entry.processes.map((process) =>
          process.category === 't3-chat' ? { ...process, views: 1 + entry.round } : process,
        ),
      };
    });
    const report = buildLeakReport({ samples, residuals: null, config });
    expect(report.overall).toBe('fail');
    expect(report.failReasons.some((reason) => reason.startsWith('unbounded-resource:'))).toBe(
      true,
    );
  });

  it('rejects unchecked exits and growing listener counts', () => {
    const samples = stableSamples(9);
    for (const entry of samples) entry.processes[0]!.listeners = 10 + entry.round;
    const report = buildLeakReport({ samples, residuals: null });
    expect(report.residuals.classification).toBe('unchecked');
    expect(report.failReasons).toContain('unchecked-exit');
    expect(report.failReasons).toContain('unbounded-resource:round-start:main:listeners');
  });

  it('fails when managed processes survive a full exit', () => {
    const report = buildLeakReport({
      samples: stableSamples(3),
      residuals: {
        checkedAtMs: 1_700_000_900_000,
        residuals: [
          { pid: 4242, name: 'memoflow-developer.exe', startedAtMs: 123, origin: 'packaged-tree' },
        ],
      },
      config,
    });
    expect(report.residuals.classification).toBe('residual-processes');
    expect(report.overall).toBe('fail');
    expect(report.failReasons[0]).toContain('residual-processes:4242');
  });

  it('reports missing series instead of inventing values', () => {
    // The main process never reports a JS heap here; external agents never
    // appear at all. Neither may surface as a zero-valued or fabricated series.
    const samples = stableSamples(3).map((entry) =>
      entry.round < 1
        ? entry
        : {
            ...entry,
            processes: entry.processes.map((process) =>
              process.category === 'main' ? { ...process, jsHeapUsedBytes: undefined } : process,
            ),
          },
    );
    const report = buildLeakReport({ samples, residuals: null, config });
    expect(
      report.memorySeries.find(
        (entry) =>
          entry.phase === LEAK_PHASES.ROUND_START &&
          entry.category === 'main' &&
          entry.metric === 'jsHeapUsedBytes',
      ),
    ).toMatchObject({ classification: 'missing' });
    expect(report.memorySeries.some((entry) => entry.category === 'external-agent')).toBe(false);
    for (const entry of report.memorySeries.filter((entry) => entry.classification === 'missing')) {
      expect(entry.roundsCounted).toBe(0);
    }
  });
});

describe('leak report rendering', () => {
  it('renders a deterministic SVG trend chart', () => {
    const svg = renderTrendSvg(
      [
        { label: 'main', values: [100, 102, 101] },
        { label: 't3-chat & views', values: [60, 62, 64] },
      ],
      { title: 'Round <trend> & phases', unit: 'MiB', scale: MiB },
    );
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('stroke="#2563eb"');
    expect(svg).toContain('Round &lt;trend&gt; &amp; phases');
    expect(svg).toContain('t3-chat &amp; views');
    expect(svg).toContain('MiB');
  });

  it('renders an SVG even without series', () => {
    const svg = renderTrendSvg([], { title: 'empty', unit: 'handles' });
    expect(svg).toContain('<svg');
    expect(svg).toContain('empty');
  });

  it('renders a markdown report with all sections', () => {
    const report = buildLeakReport({
      samples: [
        sample(0, LEAK_PHASES.COLD_START, [mainProcess(200)]),
        sample(1, LEAK_PHASES.ROUND_START, [mainProcess(120, 900)]),
        sample(2, LEAK_PHASES.ROUND_START, [mainProcess(121, 902)]),
        sample(3, LEAK_PHASES.ROUND_START, [mainProcess(119, 898)]),
      ],
      residuals: { checkedAtMs: 5, residuals: [] },
      environment: { version: '1.2.3', policy: 'balanced' },
    });
    const markdown = formatLeakReportMarkdown(report);
    expect(markdown).toContain('# Windows memory leak regression report');
    expect(markdown).toContain('Overall: **pass**');
    expect(markdown).toContain('## Environment');
    expect(markdown).toContain('## Memory trends');
    expect(markdown).toContain('## Bounded resources');
    expect(markdown).toContain('## Main-process active resources');
    expect(markdown).toContain('## Residual processes after full exit');
    expect(markdown).toContain('## Recovery timings');
  });
});
