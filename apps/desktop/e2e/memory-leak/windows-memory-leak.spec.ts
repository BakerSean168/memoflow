import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import type { DesktopPerformanceSnapshot } from '@memoflow/desktop-contracts';
import { createIsolatedNativeAgentEnvironment } from '../packaged-runtime/isolated-native-env';
import {
  registerLocalProfile,
  switchToProfileGate,
  unlockLocalProfile,
} from '../support/profile-access';
import { expectT3NativeSettings, expectT3Surface } from '../support/t3-surface';
import {
  buildLeakReport,
  formatLeakReportMarkdown,
  LEAK_PHASES as phase,
  renderTrendSvg,
  type LeakSample,
} from '../../src/main/utils/leak-analysis';
import { invoke, WindowsSampler } from './windows-sampler';

const mode = process.env.MEMOFLOW_LEAK_MODE;
test.skip(process.platform !== 'win32' || !mode, 'Opt-in Windows packaged memory regression');
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

function seedMockAgent(profile: string, executable: string) {
  const databases = fs
    .readdirSync(profile, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith(path.join('t3code', 'userdata', 'statev2.sqlite')));
  expect(databases.length).toBeGreaterThan(0);
  const instanceId = 'acpRegistry_memoflow';
  const commandPath = path.join(path.dirname(executable), 'resources/t3/node.exe');
  const agent = path.resolve(
    __dirname,
    '../../../../vendor/t3code/apps/server/scripts/acp-mock-agent.ts',
  );
  expect(fs.existsSync(commandPath) && fs.existsSync(agent)).toBe(true);
  for (const database of databases) {
    const settings = path.join(profile, path.dirname(database), 'settings.json');
    fs.writeFileSync(
      settings,
      JSON.stringify({
        defaultRuntimeMode: 'approval-required',
        defaultModelSelection: { instanceId, model: 'default' },
        providerInstances: {
          [instanceId]: {
            driver: 'acpRegistry',
            enabled: true,
            displayName: 'Isolated ACP test',
            environment: [],
            config: { source: 'local', commandPath, commandArgs: [agent] },
          },
        },
      }),
    );
  }
}

async function lock(app: ElectronApplication, page: Page) {
  const next = app.waitForEvent('window');
  await invoke(page, 'window:transition-to-profile-access').catch((error) => {
    if (!page.isClosed()) throw error;
  });
  const gate = await next;
  await expect(gate.getByTestId('desktop-profile-access')).toBeVisible();
  return gate;
}

async function navigate(page: Page, route: string) {
  await page.evaluate((hash) => {
    location.hash = hash;
  }, route);
  await expect(page).toHaveURL(new RegExp(route + '$'));
  await expect(page.locator('[data-business-tab-id][aria-pressed="true"]')).toBeVisible();
}

async function focusGoals(app: ElectronApplication, page: Page) {
  const owner = await app.browserWindow(page);
  await owner.evaluate((win) => {
    win.unmaximize();
    win.setContentSize(1440, 900);
  });
  await owner.dispose();
  await navigate(page, '#/goals');
  const shell = page.getByTestId('app-shell');
  await expect(shell).toHaveAttribute('data-shell-state', /split|focus/);
  if ((await shell.getAttribute('data-shell-state')) === 'split')
    await page.getByTestId('business-panel-focus-toggle').click();
  await expect(shell).toHaveAttribute('data-shell-state', 'focus');
}

async function settingsTrip(app: ElectronApplication, page: Page) {
  const id = await expectT3Surface(app, page, 'chat');
  for (const surface of ['providers', 'tools'] as const) {
    await app.evaluate(
      ({ webContents }, { id, surface }) =>
        webContents
          .fromId(id)!
          .executeJavaScript("history.pushState(null,'','/settings/" + surface + "')", true),
      { id, surface },
    );
    await expectT3NativeSettings(app, page, surface);
    await app.evaluate(
      ({ webContents }, id) => webContents.fromId(id)!.executeJavaScript('history.back()', true),
      id,
    );
    await expectT3Surface(app, page, 'chat');
  }
}

test('packaged Windows settled memory and resource trends', async ({}, info) => {
  expect(['idle', 'interaction']).toContain(mode);
  const long = process.env.MEMOFLOW_LEAK_LONG === '1';
  const rounds = Number(process.env.MEMOFLOW_LEAK_ROUNDS ?? (long ? 30 : 6));
  expect(Number.isSafeInteger(rounds) && rounds >= (long ? 30 : 6)).toBe(true);
  const executablePath = process.env.MEMOFLOW_PACKAGED_EXECUTABLE;
  if (!executablePath || !path.isAbsolute(executablePath) || !fs.statSync(executablePath).isFile())
    throw new Error('Set MEMOFLOW_PACKAGED_EXECUTABLE to the installed Windows executable');
  const settledMs = long ? 15000 : 3000;
  const idleMs = long ? 300000 : 10000;
  test.setTimeout((rounds + 2) * 12 * 60000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-leak-'));
  const profile = path.join(root, 'profile');
  const launch = () =>
    electron.launch({
      executablePath,
      args: ['--lang=zh-CN'],
      env: {
        ...createIsolatedNativeAgentEnvironment(root),
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: profile,
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
      },
    });
  const registry = () =>
    JSON.parse(
      fs.readFileSync(path.join(profile, 'data', 'shared', 'profiles', 'registry.json'), 'utf8'),
    ) as { activeProfileId: string };
  let running: ElectronApplication | undefined;
  try {
    // Persist a real business-only layout before the measured cold launch.
    const seed = await launch();
    running = seed;
    expect(await seed.evaluate(({ app }) => app.isPackaged)).toBe(true);
    const first = await registerLocalProfile(seed, await seed.firstWindow(), 'Leak A');
    const primary = registry().activeProfileId;
    await expectT3Surface(seed, first, 'chat');
    const second = await registerLocalProfile(seed, await lock(seed, first), 'Leak B');
    const alternate = registry().activeProfileId;
    expect(alternate).not.toBe(primary);
    await invoke(second, 'desktop:performance:update', { memoryPolicy: 'memory-saver' });
    await focusGoals(seed, second);
    await second.getByTestId('shell-account-card').click();
    await second.getByTestId('shell-switch-account').click();
    const prepared = await unlockLocalProfile(
      seed,
      await switchToProfileGate(seed, second, primary),
    );
    await navigate(prepared, '#/tasks');
    await focusGoals(seed, prepared);
    await seed.close();
    running = undefined;
    seedMockAgent(profile, executablePath);

    const sampler = new WindowsSampler();
    const samples: LeakSample[] = [];
    const timings = new Map<string, number[]>();
    const record = (stage: string, start: number) => {
      const durations = timings.get(stage) ?? [];
      durations.push(Date.now() - start);
      timings.set(stage, durations);
    };
    const cold = Date.now();
    const app = await launch();
    running = app;
    let page = await unlockLocalProfile(app, await app.firstWindow(), primary);
    await expect(page.getByTestId('app-shell')).toHaveAttribute('data-shell-state', 'focus');
    record(phase.COLD_START, cold);
    const policy = await invoke<DesktopPerformanceSnapshot>(page, 'desktop:performance:get');
    expect(policy.memoryPolicy).toBe('memory-saver');
    expect(policy.timings.traySleepMs).toBeGreaterThan(0);
    const environment = {
      mode,
      long,
      rounds,
      settledMs,
      idleMs,
      version: await app.evaluate(({ app }) => app.getVersion()),
      os: os.version(),
      arch: os.arch(),
      cpu: os.cpus()[0]?.model,
      cores: os.cpus().length,
      ramBytes: os.totalmem(),
      policy: policy.memoryPolicy,
      traySleepMs: policy.timings.traySleepMs,
      layout: await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio].join(' x ')),
      fixture: 'two empty local profiles, goals/tasks, local ACP mock, no prompts',
    };
    const write = (name: string, data: string) => fs.writeFileSync(info.outputPath(name), data);
    write('environment.json', JSON.stringify(environment, null, 2));
    let round = 0;
    async function sample(stage: string) {
      await delay(settledMs);
      const entry = await sampler.collect(
        app,
        stage === phase.TRAY_TIMEOUT ? undefined : page,
        round,
        stage,
        settledMs,
      );
      samples.push(entry);
      fs.appendFileSync(info.outputPath('samples.jsonl'), JSON.stringify(entry) + '\n');
    }
    async function step(stage: string, action: () => Promise<void>) {
      const start = Date.now();
      await action();
      record(stage, start);
      await sample(stage);
    }
    await sample(phase.COLD_START);
    const start = Date.now();
    for (round = 0; round <= rounds; round++) {
      if (mode === 'idle') {
        await delay(idleMs);
        await sample(phase.IDLE);
        continue;
      }
      await sample(phase.ROUND_START);
      await step(phase.FIRST_EXPAND, async () => {
        await page.getByTestId('business-panel-focus-toggle').click();
        await expectT3Surface(app, page, 'chat');
      });
      await step(phase.PROVIDERS_TOOLS, () => settingsTrip(app, page));
      await step(phase.TABS, async () => {
        const active = page.locator('[data-business-tab-id][aria-pressed="true"]');
        const goals = await active.getAttribute('data-business-tab-id');
        await navigate(page, '#/tasks');
        await expect(active).not.toHaveAttribute('data-business-tab-id', goals!);
        await navigate(page, '#/goals');
        await expect(active).toHaveAttribute('data-business-tab-id', goals!);
      });
      await step(phase.COLLAPSE, () => focusGoals(app, page));
      await step(phase.TRAY_TIMEOUT, async () => {
        const owner = await app.browserWindow(page);
        const closed = page.waitForEvent('close', { timeout: policy.timings.traySleepMs + 60000 });
        await owner.evaluate((win) => win.hide());
        await owner.dispose();
        await closed;
      });
      await step(phase.RESTORE, async () => {
        const next = app.waitForEvent('window');
        await app.evaluate(({ app }) => app.emit('second-instance', {}, [], ''));
        page = await next;
        await expect(page.getByTestId('app-shell')).toHaveAttribute('data-shell-state', 'focus');
        await expect.poll(() => registry().activeProfileId).toBe(primary);
      });
      await step(phase.IDENTITY, async () => {
        const gate = await lock(app, page);
        page = await unlockLocalProfile(app, gate, alternate);
        expect(registry().activeProfileId).toBe(alternate);
        await page.getByTestId('shell-account-card').click();
        await page.getByTestId('shell-switch-account').click();
        page = await unlockLocalProfile(app, await switchToProfileGate(app, page, primary));
        expect(registry().activeProfileId).toBe(primary);
        await focusGoals(app, page);
      });
    }
    const durationMs = Date.now() - start;
    const exit = Date.now();
    await app.close();
    running = undefined;
    record(phase.EXIT, exit);
    await delay(10000);
    const residuals = await sampler.afterExit();
    const report = buildLeakReport({
      samples,
      residuals,
      environment: { ...environment, durationMs },
      recoveryStageSamples: Array.from(timings, ([stage, durationsMs]) => ({ stage, durationsMs })),
    });
    write('report.json', JSON.stringify(report, null, 2));
    write('report.md', formatLeakReportMarkdown(report));
    for (const stage of new Set(report.memorySeries.map((series) => series.phase))) {
      const series = report.memorySeries.filter(
        (series) =>
          series.phase === stage &&
          series.metric === 'privateWorkingSetBytes' &&
          series.values.length,
      );
      write(
        stage + '.svg',
        renderTrendSvg(
          series.map((entry) => ({ label: entry.role, values: entry.values })),
          { title: stage + ' private working set', unit: 'MiB', scale: 1024 * 1024 },
        ),
      );
    }
    if (long) expect(durationMs).toBeGreaterThanOrEqual(7200000);
    expect(report.failReasons).toEqual([]);
  } finally {
    try {
      await running?.close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 });
    }
  }
});
