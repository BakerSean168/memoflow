import { pathToFileURL } from 'node:url';
import { registerLocalProfile, unlockLocalProfile } from '../support/profile-access';
import { verifyInstalledNativeBinary } from '../support/installed-native-provenance';
import { expectT3Surface } from '../support/t3-surface';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { createIsolatedNativeAgentEnvironment } from './isolated-native-env';

test.skip(process.platform !== 'win32', 'Windows native window layout acceptance');

async function verifyUpdaterCandidate(app: ElectronApplication) {
  const { MEMOFLOW_QA_EXPECTED_EXE_SHA256: hash, MEMOFLOW_QA_EXPECTED_VERSION: version } =
    process.env;
  if (hash || version) {
    await verifyInstalledNativeBinary(
      app,
      process.env.MEMOFLOW_PACKAGED_EXECUTABLE!,
      hash!,
      version!,
    );
  }
}

test('T3 chat and settings follow the desktop layout and preserve the draft', async () => {
  test.setTimeout(240_000);
  const local = process.env.MEMOFLOW_T3_LOCAL_E2E === '1';
  const executablePath = local ? undefined : process.env.MEMOFLOW_PACKAGED_EXECUTABLE;
  if (!local) expect(executablePath).toBeTruthy();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-t3-window-'));
  let app: ElectronApplication | undefined;
  try {
    app = await electron.launch({
      executablePath,
      args: [
        '--disable-gpu',
        '--lang=zh-CN',
        ...(local ? [path.resolve('dist-electron/main.cjs')] : []),
      ],
      env: {
        ...createIsolatedNativeAgentEnvironment(root),
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: path.join(root, 'profile'),
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    });
    await verifyUpdaterCandidate(app);
    const page = await registerLocalProfile(app, await app.firstWindow({ timeout: 45000 }));
    const chat = await expectT3Surface(app, page, 'chat');
    await app.evaluate(
      ({ webContents }, id) =>
        webContents
          .fromId(id)!
          .executeJavaScript(
            `document.querySelector('[contenteditable="true"]').focus(); document.execCommand('insertText',false,'MemoFlow draft')`,
          ),
      chat,
    );
    await page.evaluate(() => {
      location.hash = '#/goals';
    });
    const shell = page.getByTestId('app-shell');
    const focus = page.getByTestId('business-panel-focus-toggle');
    const toggle = page.getByTestId('shell-right-panel-toggle');
    await expect(shell).toHaveAttribute('data-shell-state', 'split');
    const divider = page.getByTestId('business-panel-resizer');
    const before = await divider.getAttribute('aria-valuenow');
    await divider.hover();
    await page.mouse.down();
    const rect = (await divider.boundingBox())!;
    await page.mouse.move(rect.x - 48, rect.y + rect.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect(divider).not.toHaveAttribute('aria-valuenow', before!);
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    await focus.click();
    await expect(shell).toHaveAttribute('data-shell-state', 'focus');
    await expect
      .poll(() =>
        app!.evaluate(({ BrowserWindow, WebContentsView }) =>
          BrowserWindow.getAllWindows().some((win) =>
            win.contentView.children.some(
              (child) => child instanceof WebContentsView && child.getVisible(),
            ),
          ),
        ),
      )
      .toBe(false);
    await toggle.click();
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    await toggle.click();
    await focus.click();
    await expect(shell).toHaveAttribute('data-shell-state', 'split');
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    const owner = await app.browserWindow(page);
    // Keep the CSS viewport above the forced business-only breakpoint at 125%.
    await owner.evaluate((win) => {
      win.unmaximize();
      win.setContentSize(1500, 900);
    });
    for (const zoom of [1.25, 1]) {
      await owner.evaluate((win, factor) => win.webContents.setZoomFactor(factor), zoom);
      expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    }
    // T3 owns its settings pages (#1901/#1913): an in-app navigation from the
    // native chat view must stay native instead of bouncing back to the MemoFlow
    // settings shell, and the view itself must be preserved rather than reloaded.
    const t3ViewState = () =>
      app!.evaluate(async ({ BrowserWindow, WebContentsView }, id) => {
        const view = BrowserWindow.getAllWindows()
          .flatMap((win) => win.contentView.children)
          .find(
            (child): child is Electron.WebContentsView =>
              child instanceof WebContentsView && child.webContents.id === id,
          );
        if (!view) return null;
        const web = view.webContents;
        const pathname = URL.parse(web.getURL())?.pathname ?? '';
        const settings = await web
          .executeJavaScript(`!!document.querySelector('[data-workspace-area="settings"]')`)
          .catch(() => false);
        return { shown: view.getVisible(), pathname, settings };
      }, chat);
    await app.evaluate(
      ({ webContents }, id) =>
        webContents
          .fromId(id)!
          .executeJavaScript("history.pushState(null, '', '/settings/providers')", true),
      chat,
    );
    await expect
      .poll(
        async () => {
          const state = await t3ViewState();
          if (!state) return 'chat view missing';
          if (!state.shown) return 'chat view hidden';
          if (state.pathname !== '/settings/providers') return state.pathname;
          return state.settings ? 'native settings' : 'settings not mounted';
        },
        { timeout: 30_000 },
      )
      .toBe('native settings');
    // The upstream page is native, so MemoFlow must not pull up its own settings shell.
    await expect(page.getByTestId('shell-settings-dialog')).toHaveCount(0);
    await app.evaluate(
      ({ webContents }, id) => webContents.fromId(id)!.executeJavaScript('history.back()', true),
      chat,
    );
    await expect
      .poll(
        async () => {
          const state = await t3ViewState();
          if (!state?.shown) return 'chat view missing';
          return state.pathname.startsWith('/draft/') ? 'chat' : state.pathname;
        },
        { timeout: 30_000 },
      )
      .toBe('chat');
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    // T3 owns MCP tool settings too, and reaching them natively must not pull up
    // MemoFlow's own settings shell either (#1951).
    await app.evaluate(
      ({ webContents }, id) =>
        webContents
          .fromId(id)!
          .executeJavaScript("history.pushState(null, '', '/settings/tools')", true),
      chat,
    );
    await expect
      .poll(
        async () => {
          const state = await t3ViewState();
          if (!state) return 'chat view missing';
          if (!state.shown) return 'chat view hidden';
          if (state.pathname !== '/settings/tools') return state.pathname;
          return state.settings ? 'native tools settings' : 'tools settings not mounted';
        },
        { timeout: 30_000 },
      )
      .toBe('native tools settings');
    await expect(page.getByTestId('shell-settings-dialog')).toHaveCount(0);
    await app.evaluate(
      ({ webContents }, id) => webContents.fromId(id)!.executeJavaScript('history.back()', true),
      chat,
    );
    await expect
      .poll(
        async () => {
          const state = await t3ViewState();
          if (!state?.shown) return 'chat view missing';
          return state.pathname.startsWith('/draft/') ? 'chat' : state.pathname;
        },
        { timeout: 30_000 },
      )
      .toBe('chat');
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    // MemoFlow's own settings entry still opens its ordinary settings dialog, but
    // it no longer hosts the retired AI group at any window width.
    await page.evaluate(() => {
      location.hash = '#/settings?tab=appearance';
    });
    await expect(page.getByTestId('shell-settings-dialog')).toBeVisible();
    for (const width of [840, 1280, 1600]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.contentView.children.length)!;
        win.unmaximize();
        win.setContentSize(width, 900);
      }, width);
      await expect(page.getByTestId('user-settings-view')).toBeVisible();
      await expect(page.getByTestId('appearance-theme-row')).toBeVisible();
      await expect(page.getByTestId('settings-tab-ai')).toHaveCount(0);
      await expect(page.getByTestId('settings-tab-ai-tools')).toHaveCount(0);
    }
    await page.getByTestId('settings-close').click();
    expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
    expect(
      await app.evaluate(
        ({ webContents }, id) =>
          webContents
            .fromId(id)!
            .executeJavaScript(`document.querySelector('[contenteditable="true"]').textContent`),
        chat,
      ),
    ).toContain('MemoFlow draft');
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('T3 MCP approvals and question reach the isolated ACP agent', async () => {
  test.skip(process.env.MEMOFLOW_T3_SMOKE !== '1');
  test.setTimeout(180000);
  const executablePath = process.env.MEMOFLOW_PACKAGED_EXECUTABLE!;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-t3-interaction-'));
  const profile = path.join(root, 'profile');
  const result = path.join(root, 'result');
  const launch = () =>
    electron.launch({
      executablePath,
      args: ['--disable-gpu', '--lang=zh-CN'],
      env: {
        ...createIsolatedNativeAgentEnvironment(root),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: profile,
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    });
  let app: ElectronApplication | undefined;
  try {
    app = await launch();
    await verifyUpdaterCandidate(app);
    const page = await registerLocalProfile(app, await app.firstWindow());
    await expectT3Surface(app, page, 'chat');
    await app.close();
    app = undefined;
    // Seed only the disposable Profile while its server is stopped.
    const db = fs
      .readdirSync(profile, { recursive: true, encoding: 'utf8' })
      .filter((p) => p.endsWith(path.join('t3code', 'userdata', 'statev2.sqlite')));
    expect(db).toHaveLength(1);
    const settings = path.join(profile, path.dirname(db[0]!), 'settings.json');
    const instanceId = 'acpRegistry_memoflow';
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
            environment: Object.entries({
              MEMOFLOW_PROBE_RESULT: result,
              MEMOFLOW_PROBE_UI: '1',
              T3_ACP_EMIT_V2_FIDELITY: '1',
            }).map(([name, value]) => ({ name, value, sensitive: false })),
            config: {
              source: 'local',
              commandPath: path.join(path.dirname(executablePath), 'resources/t3/node.exe'),
              commandArgs: [
                '--import',
                pathToFileURL(path.resolve('../../tools/runtime/t3/business-probe.mjs')).href,
                path.resolve('../../vendor/t3code/apps/server/scripts/acp-mock-agent.ts'),
              ],
            },
          },
        },
      }),
    );
    app = await launch();
    await verifyUpdaterCandidate(app);
    const next = await unlockLocalProfile(app, await app.firstWindow());
    const id = await expectT3Surface(app, next, 'chat');
    const evaluate = (script: string) =>
      app!.evaluate(
        ({ webContents }, { id, script }) =>
          webContents.fromId(id)!.executeJavaScript(script, true),
        { id, script },
      );
    const state = () => evaluate('document.body.innerText');
    const click = async (label: string) => {
      // Single-choice buttons include a numeric keyboard shortcut on their second line.
      const script = `(() => {
        const label = ${JSON.stringify(label)};
        const button = [...document.querySelectorAll('button')].find(b =>
          b.offsetWidth && !b.disabled &&
          (b.ariaLabel === label || b.innerText.trim().split(String.fromCharCode(10))[0] === label));
        if (!button) return false;
        button.click();
        return true;
      })()`;
      await expect.poll(() => evaluate(script), { message: 'Click T3 ' + label }).toBe(true);
    };
    // UI chrome follows the shell-synced zh-CN locale, so buttons are matched by
    // their translated labels. The approval card itself is addressed by its
    // rendering contract — the pending card is a `role="group"` carrying
    // `data-v2-item-type="approval_request"` (TimelinePendingApprovalRow.tsx) —
    // and by the provider-authored prompt (`MemoFlow · <operation>`, built by
    // business-layer.mjs), never by the translated card header.
    const clickInPendingApproval = async (prompt: string, decision: string) => {
      const script = `(() => {
        const prompt = ${JSON.stringify(prompt)};
        const decision = ${JSON.stringify(decision)};
        const pending = [...document.querySelectorAll('[data-v2-item-type="approval_request"][role="group"]')]
          .filter(c => c.getClientRects().length > 0);
        // One prompt at a time: a second card with the same operation would make
        // the match ambiguous, and the probe issues them strictly in order.
        const card = pending.length === 1 && pending[0].innerText.includes(prompt) ? pending[0] : null;
        if (!card) return false;
        const button = [...card.querySelectorAll('button')].find(b =>
          b.offsetWidth && !b.disabled &&
          (b.ariaLabel === decision || b.innerText.trim().split(String.fromCharCode(10))[0] === decision));
        if (!button) return false;
        button.click();
        return true;
      })()`;
      await expect
        .poll(() => evaluate(script), { message: 'Respond to approval: ' + prompt })
        .toBe(true);
    };
    // The shell syncs zh-CN to T3. The ACP probe supplies its own English content.
    await expect.poll(state).toContain('需审批');
    await evaluate(
      `document.querySelector('[contenteditable="true"]').focus();document.execCommand("insertText",false,"MemoFlow smoke")`,
    );
    await click('发送消息');
    // Three provider permission prompts, in call order: goal_create (declined),
    // goal_create (approved) and goal_update (approved). The card prompt names
    // the operation the host asked to approve, and that string is the same in
    // every locale.
    for (const [prompt, decision] of [
      ['MemoFlow · goal.create', '拒绝'],
      ['MemoFlow · goal.create', '批准'],
      ['MemoFlow · goal.update', '批准'],
    ] as const) {
      await clickInPendingApproval(prompt, decision);
    }
    // Each answer must settle its card: once all three are answered no pending
    // approval card (the `role="group"` container) may remain visible. The
    // declined goal_create's behavioural proof stays with the probe, which
    // asserts that call returned isError and that it saw exactly three prompts
    // before writing `passed` to the result file below. The settled row and the
    // "Declined" text are translated with the shell locale, so this reads only
    // the structural pending-card contract.
    const pendingApprovalCards = () =>
      evaluate(
        `[...document.querySelectorAll('[data-v2-item-type="approval_request"][role="group"]')]
          .filter(c => c.getClientRects().length > 0).length`,
      );
    await expect
      .poll(pendingApprovalCards, { timeout: 35000, message: 'Approval cards settle' })
      .toBe(0);
    await expect.poll(state).toContain('Which goal did you edit?');
    await click('Edited');
    await expect
      .poll(() => (fs.existsSync(result) ? fs.readFileSync(result, 'utf8') : 'waiting'), {
        timeout: 15000,
      })
      .toBe('passed');
    await expect.poll(state).toContain('authoritative answer');
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
