import { expect, test } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { mkdtemp, rm, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';

const archive = process.env.MEMOFLOW_BODY_PACKAGE_TEST_ARCHIVE;
test('actual BodySense package renders the native body canvas in an opaque Electron iframe', async () => {
  test.setTimeout(180000);
  test.skip(!archive, 'Set MEMOFLOW_BODY_PACKAGE_TEST_ARCHIVE to a trusted local BodySense build.');
  const root = await mkdtemp(join(tmpdir(), 'memoflow-body-package-e2e-'));
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    const stage = join(root, 'stage');
    await mkdir(stage);
    execFileSync('tar', ['-xzf', resolve(archive!), '-C', stage]);
    const raw = await readFile(join(stage, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(raw);
    const [major, minor, patch] = manifest.version.split(/[.-]/).map(Number);
    const liveTheme = major > 0 || minor >= 2;
    const fullQuestionnaire = liveTheme || (minor === 1 && patch >= 8);
    const code = join(root, 'code', manifest.id);
    await mkdir(code, { recursive: true });
    await rename(stage, join(code, manifest.version));
    await writeFile(join(root, 'manifest.json'), raw);
    await build({
      configFile: false,
      publicDir: false,
      resolve: {
        alias: {
          '@memoflow/plugin-contracts': resolve(
            import.meta.dirname,
            '../../../packages/plugin-contracts/src/index.ts',
          ),
        },
      },
      build: {
        lib: {
          entry: resolve(import.meta.dirname, 'support/plugin-body-package-fixture.ts'),
          formats: ['cjs'],
          fileName: () => 'main.cjs',
        },
        outDir: root,
        emptyOutDir: false,
        target: 'node22',
        minify: false,
        rollupOptions: { external: ['electron', /^node:/] },
      },
    });
    app = await electron.launch({
      args: [join(root, 'main.cjs'), '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
      env: { ...process.env, MEMOFLOW_PLUGIN_UI_TEST_ROOT: root },
    });
    const page = await app.firstWindow();
    page.on('pageerror', (error) => console.log('PACKAGE_PAGE_ERROR', error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') console.log('PACKAGE_CONSOLE_ERROR', message.text());
    });
    const frame = page.frameLocator('iframe');
    if (!fullQuestionnaire)
      await expect(frame.getByRole('navigation', { name: '身体工作区导航' })).toBeVisible();
    if (manifest.capabilities.exports.includes('plugin.bodysense.body.ui.profile.get')) {
      const setup = frame.getByRole('dialog', { name: '初始化身体档案' });
      await expect(setup).toBeVisible({ timeout: 15000 });
      if (liveTheme) await expect(frame.locator('html')).toHaveClass(/\bdark\b/);
      if (fullQuestionnaire) {
        await expect(setup.getByRole('progressbar')).toHaveAttribute('aria-valuemax', '16');
        await setup.getByRole('button', { name: '退出初始化' }).click();
        await expect(setup).toBeHidden();
        await frame.getByRole('button', { name: '个人档案' }).click();
        await frame.getByRole('button', { name: '初始化身体档案' }).click();
        await expect(setup).toBeVisible();
        const choose = async (name: string) => {
          await setup.getByRole('button', { name, exact: true }).click();
        };
        await choose('男');
        await setup.getByLabel('出生日期').fill('20000101');
        await choose('继续');
        await setup.getByLabel('身高（cm）').fill('170');
        await choose('继续');
        await setup.getByLabel('体重（kg）').fill('60');
        await choose('继续');
        await choose('都没有不适');
        await choose('继续');
        await choose('无');
        await choose('轻度活动');
        await choose('4 小时以内');
        await choose('半小时内');
        await choose('作息比较规律');
        await choose('继续');
        await choose('有规律地锻炼');
        await choose('跑步 / 快走');
        await choose('每周 1–2 次');
        await choose('规律三餐');
        await choose('都不碰');
        await expect(setup.getByText('上传体检报告或体态照片')).toBeVisible();
        await choose('完成');
      } else {
        await setup.getByLabel('昵称').fill('本地测试');
        await setup.getByLabel('身高', { exact: false }).fill('170');
        await setup.getByLabel('体重', { exact: false }).fill('60');
        await setup.getByRole('button', { name: '保存资料' }).click();
      }
      await expect(setup).toBeHidden({ timeout: 15000 });
      // A newly mounted opaque iframe must read the persisted marker from SQLite.
      await page.reload();
      await expect(frame.getByRole('navigation', { name: '身体工作区导航' })).toBeVisible();
      await expect(frame.getByRole('dialog', { name: '初始化身体档案' })).toHaveCount(0);
    }

    await expect(frame.locator('[data-viewer-state="ready"] canvas')).toBeVisible({
      timeout: 45000,
    });
    await expect(frame.locator('[data-muscles="ready"]')).toBeVisible({ timeout: 45000 });
    expect(
      await frame.locator('html').evaluate(() => {
        try {
          void localStorage;
          return false;
        } catch {
          return true;
        }
      }),
    ).toBe(true);
    await expect(frame.getByText('BodySense 页面加载异常')).toHaveCount(0);
    await page.screenshot({ path: join(process.cwd(), 'test-results', 'body-package-home.png') });
    const canvas = frame.locator('[data-viewer-state="ready"] canvas');
    await canvas.evaluate((element) => element.setAttribute('data-persistent-canvas', 'yes'));
    await expect(frame.locator('.body-plugin-toolbar')).toHaveCount(0);
    await frame.getByRole('button', { name: '个人档案' }).click();
    await expect(frame.getByTestId('person-window')).toBeVisible();
    await expect(frame.locator('[data-window=person][data-active=true]')).toBeVisible();
    if (liveTheme) {
      const root = frame.locator('.bc-workspace');
      const panel = frame.getByTestId('person-window');
      const paper = () =>
        panel.evaluate((el) => getComputedStyle(el).getPropertyValue('--bc-window-paper').trim());
      const darkPaper = await paper();
      await expect(root).toHaveClass(/\bbc-dark\b/);
      const switchTheme = (mode: 'light' | 'dark') =>
        page.evaluate(
          (mode) =>
            (window as unknown as { fixtureSetTheme: (m: string) => void }).fixtureSetTheme(mode),
          mode,
        );
      await switchTheme('light');
      await expect(root).not.toHaveClass(/\bbc-dark\b/);
      await expect(frame.locator('html')).not.toHaveClass(/\bdark\b/);
      await expect.poll(paper).not.toBe(darkPaper);
      await expect(panel).toBeVisible();
      await switchTheme('dark');
      await expect(root).toHaveClass(/\bbc-dark\b/);
      await expect.poll(paper).toBe(darkPaper);
      await expect(canvas).toHaveAttribute('data-persistent-canvas', 'yes');
    }
    if (manifest.capabilities.exports.includes('plugin.bodysense.body.ui.profile.get')) {
      await expect(frame.getByText('170 cm', { exact: true })).toBeVisible();
      await expect(frame.getByText('本地测试', { exact: true })).toBeVisible();
      if (fullQuestionnaire) {
        const identity = frame.getByRole('button', { name: /本地测试/ });
        await expect(identity.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
        await identity.click({ button: 'right' });
        const details = frame.getByTestId('person-identity');
        await expect(details).toBeVisible();
        await expect(details.getByText(new Date().getFullYear() - 2000 + ' 岁')).toBeVisible();
        await expect(details.getByLabel('昵称')).toBeDisabled();
        await details.getByRole('button', { name: '关闭', exact: true }).click();
        await expect(frame.getByRole('button', { name: '初始化身体档案' })).toHaveCount(0);
      }
      await expect(frame.locator('.bc-window-context-sep')).toBeVisible();
      await frame.getByRole('button', { name: /档案分类.*身体记录/ }).click();
      await expect(frame.getByRole('option', { name: /媒体/ })).toBeVisible();
      await expect(frame.getByRole('option', { name: /记忆/ })).toBeVisible();
      await frame.getByRole('option', { name: /器材/ }).click();
      if (manifest.capabilities.exports.includes('plugin.bodysense.body.ui.profile.entries')) {
        await expect(frame.getByText('还没有器材')).toBeVisible();
        await expect(frame.getByText('训练会按你的器材安排')).toBeVisible();
        const add = frame.getByRole('button', { name: '添加器材' });
        await expect(add).toBeEnabled();
        await page.screenshot({
          path: join(process.cwd(), 'test-results', 'body-package-equipment-empty.png'),
        });
        await add.click();
        const dialog = frame.getByRole('dialog', { name: '添加器材' });
        await dialog.getByPlaceholder('例如：弹力带').fill('测试弹力带');
        await dialog.getByPlaceholder('阻力、重量等').fill('轻阻力');
        await dialog.getByRole('button', { name: '添加', exact: true }).click();
        await expect(dialog).toBeHidden({ timeout: 15000 });
        const card = frame.getByTestId('equipment-card');
        await expect(card).toContainText('测试弹力带');
        await expect(card).toContainText('轻阻力');
        const toggle = frame.getByRole('switch', { name: '测试弹力带 可用' });
        await expect(toggle).toBeChecked();
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect(card).toHaveAttribute('data-available', 'false');
        await frame.getByRole('button', { name: /档案分类.*器材/ }).click();
        await frame.getByRole('option', { name: /生活习惯/ }).click();
        if (!fullQuestionnaire) await expect(frame.getByText('还没有生活习惯')).toBeVisible();
        await frame.getByRole('button', { name: '补充生活习惯' }).click();
        const habit = frame.getByRole('dialog', { name: '补充生活习惯' });
        await habit.getByLabel('你的描述').fill('测试：每天散步');
        await habit.getByLabel(/发生时间/).fill('昨天晚上');
        await habit.getByRole('button', { name: '保存', exact: true }).click();
        await expect(habit).toBeHidden({ timeout: 15000 });
        await expect(frame.getByText('测试：每天散步', { exact: true })).toBeVisible();
        if (fullQuestionnaire) {
          await frame.getByRole('button', { name: '查看记录：测试：每天散步' }).click();
          await frame.getByRole('button', { name: '更正记录' }).click();
          const edit = frame.getByRole('dialog', { name: '更正记录' });
          await edit.getByLabel('你的描述').fill('测试：每天慢走');
          await edit.getByRole('button', { name: '保存', exact: true }).click();
          await expect(frame.getByText('测试：每天慢走', { exact: true })).toBeVisible();
          await frame.getByRole('button', { name: '返回记录', exact: true }).click();
        }
        await frame.getByRole('button', { name: /档案分类.*生活习惯/ }).click();
        await frame.getByRole('option', { name: /器材/ }).click();
        await expect(card).toContainText('测试弹力带');
        await expect(toggle).not.toBeChecked();
        await page.screenshot({
          path: join(process.cwd(), 'test-results', 'body-package-equipment-card.png'),
        });
        await frame.getByRole('button', { name: '更多操作：测试弹力带' }).click();
        await frame.getByRole('menuitem', { name: '移除' }).click();
        await expect(frame.getByText('还没有器材')).toBeVisible();
        await expect(frame.getByRole('button', { name: '撤销' })).toBeVisible();
        await frame.getByRole('button', { name: '撤销' }).click();
        await expect(card).toContainText('测试弹力带');
      } else {
        await expect(frame.getByText('暂无器材')).toBeVisible();
      }
      await frame.getByRole('button', { name: /档案分类.*器材/ }).click();
      await frame.getByRole('option', { name: /身体记录/ }).click();
      await expect(frame.getByText('170 cm', { exact: true })).toBeVisible();
      if (fullQuestionnaire) {
        await frame.getByRole('button', { name: /档案分类.*身体记录/ }).click();
        await frame.getByRole('option', { name: /媒体/ }).click();
        await expect(frame.getByText('还没有照片', { exact: true })).toBeVisible();
        const png = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII=',
          'base64',
        );
        await frame
          .locator('input[type=file]')
          .setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: png });
        await expect(frame.getByText('fixture.png', { exact: true })).toBeVisible();
        await frame.getByRole('button', { name: '查看fixture.png' }).click();
        await expect(frame.getByRole('img', { name: 'fixture.png' })).toHaveAttribute(
          'src',
          /^data:image\/png;base64,/,
        );
        await frame.getByRole('button', { name: 'Close', exact: true }).click();
        await frame.getByRole('button', { name: '删除fixture.png' }).click();
        await frame
          .getByRole('dialog', { name: '删除本地文件？' })
          .getByRole('button', { name: '删除', exact: true })
          .click();
        await expect(frame.getByText('还没有照片', { exact: true })).toBeVisible();
        await frame.getByRole('button', { name: /档案分类.*媒体/ }).click();
        await frame.getByRole('option', { name: /报告/ }).click();
        await frame.locator('input[type=file]').setInputFiles({
          name: 'fixture.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF-1.7\n'),
        });
        await expect(frame.getByText('fixture.pdf', { exact: true })).toBeVisible();
        await expect(frame.getByText('未识别', { exact: true })).toBeVisible();
        await frame.getByRole('button', { name: /档案分类.*报告/ }).click();
        await frame.getByRole('option', { name: /记忆/ }).click();
        await frame.getByRole('button', { name: '添加本地记忆' }).click();
        const note = frame.getByRole('dialog', { name: '添加本地记忆' });
        await note.getByLabel('内容').fill('测试本地记忆');
        await note.getByRole('button', { name: '保存', exact: true }).click();
        await expect(frame.getByText('测试本地记忆', { exact: true })).toBeVisible();
        await frame.getByRole('button', { name: /档案分类.*记忆/ }).click();
        await frame.getByRole('option', { name: /身体记录/ }).click();
      }
    }

    await page.screenshot({
      path: join(process.cwd(), 'test-results', 'body-package-person-window.png'),
    });
    await frame.getByRole('button', { name: '训练计划' }).click();
    await expect(frame.getByTestId('training-window')).toBeVisible();
    await frame.getByRole('button', { name: '综合诊断' }).click();
    await expect(frame.getByTestId('diagnosis-window')).toBeVisible();
    await expect(frame.locator('[data-window=diagnosis][data-active=true]')).toBeVisible();
    await expect(frame.getByTestId('person-window')).toBeHidden();
    await frame.getByRole('button', { name: '关闭综合诊断' }).click();
    await expect(frame.getByTestId('diagnosis-window')).toBeHidden();
    await expect(canvas).toHaveAttribute('data-persistent-canvas', 'yes');
    await expect(frame.locator('[data-viewer-state="ready"] canvas')).toBeVisible({
      timeout: 45000,
    });
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
