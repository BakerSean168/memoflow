import { registerLocalProfile } from '../support/profile-access';
import { expectT3Surface } from '../support/t3-surface';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { createIsolatedNativeAgentEnvironment } from './isolated-native-env';

test.skip(process.platform !== 'win32', 'Windows native window layout acceptance');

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
        HOME: root,
        USERPROFILE: root,
        APPDATA: root,
        LOCALAPPDATA: root,
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: path.join(root, 'profile'),
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    });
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
    await page.evaluate(() => {
      location.hash = '#/settings?tab=ai';
    });
    for (const width of [840, 1280, 1600]) {
      await app.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows().find((w) => w.contentView.children.length)!;
        win.unmaximize();
        win.setContentSize(width, 900);
      }, width);
      await expectT3Surface(app, page, 'providers');
    }
    await page.getByTestId('settings-tab-ai-tools').click();
    await expectT3Surface(app, page, 'tools');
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
