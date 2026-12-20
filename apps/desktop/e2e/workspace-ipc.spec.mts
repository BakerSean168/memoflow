import { enterLocalWorkspace, LOCAL_PASSWORD } from './support/profile-access';
import { expectT3Surface } from './support/t3-surface';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { _electron as electron } from 'playwright';
import type { GoalMutationReceipt } from '@memoflow/goal-contracts';
import { AIChannels, GoalChannels } from '@memoflow/desktop-contracts';
import { createIsolatedNativeAgentEnvironment } from './packaged-runtime/isolated-native-env';
import { verifyInstalledNativeBinary } from './support/installed-native-provenance';

type WorkspaceQaWindow = {
  electronAPI: {
    invoke(
      channel: string,
      ...args: unknown[]
    ): Promise<{
      ok: boolean;
      data?: unknown;
      error?: { code: string };
    }>;
  };
};

test('native T3 workspace isolates views, drafts and Goal ownership across Profile switches', async () => {
  test.skip(process.platform !== 'win32', 'Real Windows Electron Workspace IPC acceptance');
  test.setTimeout(240_000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-workspace-ipc-qa-'));
  const sanitized = createIsolatedNativeAgentEnvironment(root);
  const installedExecutable = process.env.MEMOFLOW_PACKAGED_EXECUTABLE;
  let app: Awaited<ReturnType<typeof electron.launch>> | null = null;
  try {
    app = await electron.launch({
      ...(installedExecutable ? { executablePath: installedExecutable } : {}),
      args: [
        '--disable-gpu',
        '--disable-dev-shm-usage',
        ...(installedExecutable ? [] : [path.resolve('dist-electron/main.cjs')]),
      ],
      cwd: process.cwd(),
      env: {
        ...sanitized,
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        NODE_ENV: 'test',
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: path.join(root, 'user-data'),
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    });
    const main = await enterLocalWorkspace(app);
    await expect(main.getByTestId('app-shell')).toBeVisible({ timeout: 30000 });
    const chat = await expectT3Surface(app, main, 'chat');
    if (installedExecutable) {
      const receipt = await verifyInstalledNativeBinary(
        app,
        installedExecutable,
        process.env.MEMOFLOW_QA_EXPECTED_EXE_SHA256!,
        process.env.MEMOFLOW_QA_EXPECTED_VERSION!,
      );
      await test.info().attach('installed-workspace-provenance', {
        body: Buffer.from(
          JSON.stringify({
            packaged: receipt.packaged,
            version: receipt.version,
            executableSha256: receipt.executableSha256,
            paidRequests: 0,
          }),
        ),
        contentType: 'application/json',
      });
    }
    for (const channel of [
      AIChannels.RUNTIME_WORKSPACE_START,
      AIChannels.CONVERSATION_CREATE,
      AIChannels.RUNTIME_WORKFLOW_START,
    ]) {
      await expect(
        main.evaluate(
          (name) => (window as unknown as WorkspaceQaWindow).electronAPI.invoke(name, {}),
          channel,
        ),
      ).rejects.toThrow('is not allowed');
    }
    const draft = 'Private draft for profile A';
    const readDraft = (id: number) =>
      app!.evaluate(
        ({ webContents }, viewId) =>
          webContents
            .fromId(viewId)!
            .executeJavaScript(`document.querySelector('[contenteditable="true"]').textContent`),
        id,
      );
    await app.evaluate(
      ({ webContents }, { id, text }) =>
        webContents.fromId(id)!.executeJavaScript(
          `document.querySelector('[contenteditable="true"]').focus();
        document.execCommand('insertText',false,${JSON.stringify(text)})`,
        ),
      { id: chat, text: draft },
    );
    await expect.poll(() => readDraft(chat)).toContain(draft);
    // Business writes belong to the Goal owner and need no signed-in AI provider.
    const goalName = 'QA Workspace Goal without a signed-in Native Provider';
    const goalCreate = await main.evaluate(
      ({ channel, name }) =>
        (window as unknown as WorkspaceQaWindow).electronAPI.invoke(channel, { name }),
      { channel: GoalChannels.CREATE, name: goalName },
    );
    expect(goalCreate).toMatchObject({ ok: true });
    const goalReceipt = goalCreate.data as GoalMutationReceipt;
    expect(goalReceipt.goalId, 'real owner-created Goal id must exist').toBeTruthy();
    expect(goalReceipt.goalVersion).toBeGreaterThan(0);
    expect(goalReceipt.readModel).toMatchObject({ id: goalReceipt.goalId, name: goalName });
    const goalRead = await main.evaluate(
      ({ channel, goalId }) =>
        (window as unknown as WorkspaceQaWindow).electronAPI.invoke(channel, goalId),
      { channel: GoalChannels.GET, goalId: goalReceipt.goalId },
    );
    expect(goalRead).toMatchObject({
      ok: true,
      data: { id: goalReceipt.goalId, name: goalName },
    });

    // The same Electron instance switches to a new isolated Guest, without copying any app data.
    await main.getByTestId('shell-account-card').click();
    await main.getByTestId('shell-switch-account').click();
    const secondGatePromise = app.waitForEvent('window');
    await main.getByTestId('shell-add-account').click();
    const secondGate = await secondGatePromise;
    await expect(secondGate.getByTestId('desktop-profile-login-state')).toBeVisible();
    await secondGate.getByTestId('desktop-profile-go-register').click();
    await secondGate.getByTestId('desktop-profile-register-mode-local').click();
    await secondGate.getByTestId('desktop-profile-register-name').fill('QA Workspace other owner');
    await secondGate.getByTestId('desktop-profile-register-password').fill(LOCAL_PASSWORD);
    await secondGate.getByTestId('desktop-profile-register-confirm').fill(LOCAL_PASSWORD);
    const secondMainPromise = app.waitForEvent('window', {
      predicate: async (window) => {
        try {
          await window.getByTestId('app-shell').waitFor({ state: 'visible', timeout: 45_000 });
          return true;
        } catch {
          return false;
        }
      },
      timeout: 60_000,
    });
    await secondGate.getByTestId('desktop-profile-register-submit').click();
    const secondMain = await secondMainPromise;
    await expect(secondMain.getByTestId('app-shell')).toBeVisible({
      timeout: 18000,
    });
    const secondChat = await expectT3Surface(app, secondMain, 'chat');
    expect(secondChat).not.toBe(chat);
    await expect
      .poll(() => app!.evaluate(({ webContents }, id) => !webContents.fromId(id), chat))
      .toBe(true);
    expect(await readDraft(secondChat)).not.toContain(draft);
    const foreignGoal = await secondMain.evaluate(
      ({ channel, goalId }) =>
        (window as unknown as WorkspaceQaWindow).electronAPI.invoke(channel, goalId),
      { channel: GoalChannels.GET, goalId: goalReceipt.goalId },
    );
    expect(foreignGoal.ok).toBe(false);
    expect(JSON.stringify(foreignGoal)).not.toContain(goalName);
  } finally {
    if (app) await app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
