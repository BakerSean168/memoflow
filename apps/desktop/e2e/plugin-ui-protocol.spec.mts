import { expect, test } from '@playwright/test';
import { _electron as electron } from 'playwright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';

test('sandboxed plugin UI loads ES modules and styles without losing isolation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'memoflow-plugin-ui-e2e-'));
  let app: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    // Compile the actual protocol implementation into an isolated Electron app.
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
          entry: resolve(import.meta.dirname, 'support/plugin-ui-protocol-fixture.ts'),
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
      args: [join(root, 'main.cjs'), '--disable-gpu'],
      env: { ...process.env, MEMOFLOW_PLUGIN_UI_TEST_ROOT: root },
    });
    const page = await app.firstWindow();
    const content = page.frameLocator('iframe').locator('#root');
    await expect(content).toHaveText('Plugin ready');
    await expect(content).toHaveCSS('color', 'rgb(10, 20, 30)');
    await expect(page.locator('#status')).toHaveText(
      JSON.stringify({
        type: 'plugin-ui-smoke',
        isolated: true,
        origin: 'null',
        catalog: 'atlas',
        mesh: 'glTF',
        privateBlocked: true,
      }),
    );
  } finally {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  }
});
