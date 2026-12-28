// Linux-only, opt-in process-tree measurements. No persistent browser context.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron, chromium } from 'playwright';

const hz = Number(execFileSync('getconf', ['CLK_TCK']));
const observed = new Set();
function processes() {
  const rows = new Map();
  for (const name of readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    try {
      const stat = readFileSync('/proc/' + name + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] !== 'Z')
        rows.set(+name, { parent: +fields[1], ticks: +fields[11] + +fields[12] });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return rows;
}

function sample(roots) {
  const rows = processes();
  const pids = new Set(roots);
  for (const pid of pids) {
    for (const [id, { parent }] of rows) if (parent === pid) pids.add(id);
  }
  let pssKiB = 0;
  const ticks = new Map();
  for (const pid of pids) {
    observed.add(pid);
    ticks.set(pid, rows.get(pid).ticks);
    const smaps = readFileSync('/proc/' + pid + '/smaps_rollup', 'utf8');
    pssKiB += Number(/^Pss:\s+(\d+)/m.exec(smaps)[1]);
  }
  return { pssKiB, ticks };
}

async function idle(label, roots, readyMs, app) {
  await delay(2000);
  const metrics = app
    ? await app.evaluate(({ app, webContents }) => ({
        metrics: app.getAppMetrics().map(({ pid, type }) => [pid, type]),
        views: webContents.getAllWebContents().map((w) => w.getOSProcessId()),
      }))
    : {};
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const start = sample(roots);
      await delay(5000);
      const end = sample(roots);
      const pids = [...end.ticks.keys()];
      if (pids.length !== start.ticks.size || pids.some((pid) => !start.ticks.has(pid))) continue;
      const cpuMs =
        (pids.reduce((sum, pid) => sum + end.ticks.get(pid) - start.ticks.get(pid), 0) * 1000) / hz;
      console.log(
        JSON.stringify({
          label,
          readyMs,
          pssKiB: [start.pssKiB, end.pssKiB],
          cpuMs,
          pids,
          ...metrics,
        }),
      );
      return;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    }
  }
  throw new Error('No stable PID window for ' + label);
}

async function checkExit() {
  await delay(1000);
  const rows = processes();
  assert.deepEqual(
    [...observed].filter((pid) => rows.has(pid)),
    [],
  );
  observed.clear();
}

export async function measure({ fixture, launch, root }) {
  const { DISPLAY, EVAL_DESKTOP, EVAL_ELECTRON, EVAL_CHROMIUM } = process.env;
  assert.ok(EVAL_DESKTOP && EVAL_ELECTRON && DISPLAY);
  const env = () => {
    const home = mkdtempSync(join(root, 'client-'));
    return {
      DISPLAY,
      HOME: home,
      PATH: '/usr/bin:/bin',
      TMPDIR: home,
      XDG_CONFIG_HOME: home,
      XDG_CACHE_HOME: home,
      XDG_DATA_HOME: home,
      XDG_STATE_HOME: home,
      MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: home,
      MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
    };
  };
  const elapsed = (start) => Math.round(performance.now() - start);
  async function service(profile) {
    const owner = await launch(profile);
    const { writer, reader } = await owner.unlock();
    const id = await owner.call('create', writer);
    assert.equal((await owner.call('read', reader)).id, id);
    async function finish() {
      const state = await owner.call('read', reader);
      assert.deepEqual(state, {
        total: 1,
        id,
        name: 'Local probe',
        jobs: [{ status: 'succeeded' }],
        attempts: [{ outcome: 'succeeded' }],
        calls: [{ plan: id }],
      });
      await owner.stop();
    }
    return { owner, reader, id, finish };
  }
  async function desktop(combined) {
    const profile = await fixture();
    const start = performance.now();
    const app = await _electron.launch({
      executablePath: EVAL_ELECTRON,
      args: [
        EVAL_DESKTOP,
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--lang=zh-CN',
      ],
      env: env(),
      timeout: 30000,
    });
    try {
      const gate = await app.firstWindow();
      await gate.getByTestId('desktop-profile-access').waitFor({ timeout: 15000 });
      const pid = app.process().pid;
      if (combined) {
        const { owner, reader, id, finish } = await service(profile);
        const result = await app.evaluate(
          async (_, { origin, profile, reader }) => {
            const r = await fetch(origin + '/read', {
              method: 'POST',
              headers: {
                Origin: origin,
                Authorization: 'Bearer ' + reader,
                'X-Profile': profile,
                'X-Version': '1',
              },
            });
            return r.json();
          },
          { origin: owner.origin, profile: owner.profile, reader },
        );
        assert.equal(result.id, id);
        await idle('gate+service', [pid, owner.child.pid], elapsed(start), app);
        await finish();
      } else {
        await idle('gate', [pid], elapsed(start), app);
        const begin = performance.now();
        const input = (name) => gate.getByTestId('desktop-profile-' + name);
        await input('create-local').click();
        await input('go-register').click();
        await input('register-mode-local').click();
        await input('register-name').fill('Local probe');
        const password = crypto.randomUUID();
        await input('register-password').fill(password);
        await input('register-confirm').fill(password);
        const window = app.waitForEvent('window', { timeout: 20000 });
        await input('register-submit').click();
        const page = await window;
        await page.getByTestId('app-shell').waitFor({ timeout: 20000 });
        await idle('workspace-after-gate', [pid], elapsed(begin), app);
      }
    } finally {
      await app.close();
    }
    await checkExit();
  }
  await desktop(false);
  await desktop(true);
  const profile = await fixture();
  const start = performance.now();
  const { owner, reader, id, finish } = await service(profile);
  await idle('service', [owner.child.pid], elapsed(start));
  if (EVAL_CHROMIUM) {
    const browserServer = await chromium.launchServer({
      executablePath: EVAL_CHROMIUM,
      headless: false,
      env: env(),
      args: ['--disable-gpu'],
    });
    try {
      const browser = await chromium.connect(browserServer.wsEndpoint());
      const context = await browser.newContext();
      const existing = await context.newPage();
      await existing.goto('about:blank');
      const pid = browserServer.process().pid;
      await idle('warm-browser', [pid], null);
      const begin = performance.now();
      const page = await context.newPage();
      await page.goto(owner.origin);
      const result = await page.evaluate(
        async ({ profile, reader }) => {
          const r = await fetch('/read', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + reader,
              'X-Profile': profile,
              'X-Version': '1',
            },
          });
          const plan = await r.json();
          document.querySelector('output').textContent = plan.name;
          return plan.id;
        },
        { profile: owner.profile, reader },
      );
      assert.equal(result, id);
      await idle('browser+service', [pid, owner.child.pid], elapsed(begin));
      await browser.close();
    } finally {
      await browserServer.close();
    }
  }
  await finish();
  await checkExit();
  console.log('PASS: no sampled processes left running');
}
