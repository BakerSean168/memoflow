const { _electron } = require(process.cwd() + '/node_modules/playwright');
(async () => {
  let app;
  try {
    app = await _electron.launch({
      args: [process.cwd() + '/apps/desktop/dist-electron/main.cjs', '--no-sandbox'],
      cwd: process.cwd() + '/apps/desktop',
      env: {
        ...process.env,
        DISPLAY: ':0',
        NODE_ENV: 'development',
        VITE_DEV_SERVER_URL: 'http://localhost:20220',
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: '/tmp/memoflow-1165-p4-playwright',
      },
    });
    await new Promise((r) => setTimeout(r, 5000));
    const page = app.windows().find((p) => !p.url().startsWith('devtools:'));
    page.on('console', (m) => console.log('RENDERER', m.text()));
    console.log(app.windows().map((p) => p.url()));
    await page.screenshot({
      path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-profile-access.png',
    });
    await page
      .locator('[data-testid^="desktop-profile-open-"]')
      .first()
      .waitFor({ timeout: 30000 })
      .catch(() => {});
    console.log('GATE', await page.locator('body').innerText());
    if (await page.locator('[data-testid^="desktop-profile-open-"]').count())
      await page.locator('[data-testid^="desktop-profile-open-"]').first().click();
    if (await page.locator('input[type="password"]').count()) {
      await page.locator('input[type="password"]').fill('Nightly-local-123');
      await page.getByTestId('desktop-profile-enter').click();
    }
    await new Promise((r) => setTimeout(r, 5000));
    for (const p of app.windows().filter((p) => !p.url().startsWith('devtools:'))) {
      await p
        .getByTestId('app-shell')
        .waitFor({ timeout: 60000 })
        .catch((e) => console.log('SHELL_WAIT', String(e)));
      console.log('RESULT', p.url(), await p.locator('body').innerText());
      if (await p.getByTestId('app-shell').count()) {
        const saved = await p.evaluate(() =>
          window.electronAPI.invoke('ai:local-agent', {
            action: 'save_connection',
            connection: {
              driver: 'codex',
              name: '1165 fixture',
              executablePath: '/tmp/1165-r11-fixture',
              enabled: true,
              writeScopes: [],
            },
          }),
        );
        console.log('SAVE', JSON.stringify(saved));
        if (saved.ok) {
          console.log(
            'PROBE',
            JSON.stringify(
              await p.evaluate(
                (id) =>
                  window.electronAPI.invoke('ai:local-agent', { action: 'probe_connection', id }),
                saved.data.id,
              ),
            ),
          );
          const conv = await p.evaluate(
            (connectionId) =>
              window.electronAPI.invoke('ai:local-agent', {
                action: 'create_conversation',
                conversation: { connectionId, modelId: 'model', name: '1165 reasoning replay' },
              }),
            saved.data.id,
          );
          console.log('CONV', JSON.stringify(conv));
          if (conv.ok) {
            await p.reload();
            await p.getByTestId('app-shell').waitFor({ timeout: 30000 });
            await p.screenshot({
              path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-before-open.png',
            });
            console.log(
              'OPEN',
              await p.evaluate(async (summary) => {
                let found;
                const seen = new Set();
                function visit(v) {
                  if (!v || typeof v !== 'object' || seen.has(v) || found) return;
                  seen.add(v);
                  if (v.exposed?.selectConversation) {
                    found = v.exposed;
                    return;
                  }
                  for (const k of ['component', 'subTree', 'suspense', 'activeBranch']) visit(v[k]);
                  if (Array.isArray(v.children)) v.children.forEach(visit);
                }
                visit(document.querySelector('#app').__vue_app__._instance);
                document.querySelectorAll('*').forEach((e) => visit(e.__vueParentComponent));
                if (!found) throw Error('AIChatView exposed instance not found');
                await found.selectConversation({ ...summary, runtimeKind: 'local_agent' });
                return String(found.chatConversationId?.value || found.chatConversationId);
              }, conv.data),
            );
            console.log(
              'SEND',
              JSON.stringify(
                await p.evaluate(
                  (conversationId) =>
                    window.electronAPI.invoke('ai:runtime:assistant:start', {
                      streamId: '1165-r2',
                      command: {
                        type: 'message',
                        runtimeKind: 'local_agent',
                        surface: 'desktop',
                        conversationId,
                        modelId: 'model',
                        permissionMode: 'full-access',
                        content: 'Replay fixture',
                      },
                    }),
                  conv.data.id,
                ),
              ),
            );
            await new Promise((r) => setTimeout(r, 5000));
            console.log(
              'REOPEN',
              await p.evaluate(async (summary) => {
                let found;
                const seen = new Set();
                function visit(v) {
                  if (!v || typeof v !== 'object' || seen.has(v) || found) return;
                  seen.add(v);
                  if (v.exposed?.selectConversation) {
                    found = v.exposed;
                    return;
                  }
                  for (const k of ['component', 'subTree', 'suspense', 'activeBranch']) visit(v[k]);
                  if (Array.isArray(v.children)) v.children.forEach(visit);
                }
                visit(document.querySelector('#app').__vue_app__._instance);
                document.querySelectorAll('*').forEach((e) => visit(e.__vueParentComponent));
                if (!found) throw Error('AIChatView exposed instance not found');
                await found.selectConversation({ ...summary, runtimeKind: 'local_agent' });
                return String(found.chatConversationId?.value || found.chatConversationId);
              }, conv.data),
            );
            console.log('AFTER', await p.locator('body').innerText());
            console.log('BUTTONS', await p.locator('button').allTextContents());
            await p.getByTestId('ai-agent-phase').first().click();
            await p.screenshot({
              path:
                process.cwd() + '/docs/internals/1165-evidence/a12/r11-interrupted-expanded.png',
            });
            await p.waitForTimeout(700);
            console.log('EXPANDED', await p.locator('body').innerText());
            console.log('EDITORS', await p.locator('textarea,[contenteditable]').count());
            await p.getByTestId('ai-work-group-toggle').click();
            await p.waitForTimeout(700);
            await p.screenshot({
              path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-tools-expanded.png',
            });
            console.log('TOOLS', await p.locator('body').innerText());
            await p.evaluate(() => {
              window.r5events = [];
              window.electronAPI.on('ai:runtime:assistant:event', (payload) =>
                window.r5events.push({ at: new Date().toISOString(), payload }),
              );
            });
            for (const entry of await p.getByTestId('ai-work-entry').all()) await entry.click();
            await p.waitForTimeout(500);
            await p.screenshot({
              path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-interrupted-details.png',
            });
            console.log('DETAILS', await p.locator('body').innerText());
            await p.getByTestId('ai-chat-model-selector').click();
            console.log('MODELS', await p.locator('body').innerText());
            await p.getByText('Fixture', { exact: true }).last().click();
            console.log('INPUTS', await p.locator('textarea,[contenteditable]').count());
            await p
              .locator('textarea,[contenteditable=true]')
              .first()
              .fill('R4 UI streaming fixture');
            console.log(
              'SEND_BUTTONS',
              await p.locator('button').evaluateAll((es) =>
                es
                  .map((e) => ({
                    text: e.innerText,
                    label: e.getAttribute('aria-label'),
                    test: e.getAttribute('data-testid'),
                    disabled: e.disabled,
                  }))
                  .filter((e) => e.label || e.test),
              ),
            );
            console.log(
              'DIAG',
              await p.evaluate(() => {
                const e = document.querySelector('[data-testid="ai-chat-send-message"]');
                let c = e.__vueParentComponent;
                const out = [];
                while (c) {
                  out.push({
                    name: c.type.__name,
                    props: c.props,
                    keys: Object.keys(c.setupState || {}),
                  });
                  c = c.parent;
                }
                return out.map((x) => ({
                  name: x.name,
                  props: JSON.parse(JSON.stringify(x.props)),
                  keys: x.keys,
                }));
              }),
            );
            await p.screenshot({
              path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-disabled.png',
            });
            await p.getByTestId('ai-chat-send-message').click({ timeout: 3000 });
            for (let i = 0; i < 14; i++) {
              await p.waitForTimeout(350);
              console.log(
                'SAMPLE',
                JSON.stringify({
                  at: new Date().toISOString(),
                  text: await p.locator('body').innerText(),
                }),
              );
              if ([2, 5, 9].includes(i))
                await p.screenshot({
                  path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-frame-' + i + '.png',
                });
            }
            console.log('UIEVENTS', JSON.stringify(await p.evaluate(() => window.r5events)));
            console.log('UIRESULT', await p.locator('body').innerText());
            await p.screenshot({
              path: process.cwd() + '/docs/internals/1165-evidence/a12/r11-ui-send.png',
            });
          }
        }
      }
      await p.screenshot({
        path:
          process.cwd() +
          '/docs/internals/1165-evidence/a12/r11-workspace-retry-' +
          process.env.RETRY +
          '.png',
      });
    }
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    if (app) await app.close();
  }
})();
