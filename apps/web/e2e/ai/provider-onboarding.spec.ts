import { expect, test } from '../helpers/fixtures';
import { registerAndLogin } from '../helpers/auth-api';
import { TIMEOUT_CONFIG } from '../config';

const password = 'Test123456!';

test('[P0] Web AI deep links open ordinary settings without provider controls', async ({
  page,
}) => {
  for (const tab of ['ai', 'ai-tools', 'ai-mcp', 'ai-permissions', 'ai-activity']) {
    await page.goto('/settings?tab=' + tab, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('user-settings-view')).toBeVisible({
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });
    await expect(page.getByTestId('appearance-theme-row')).toBeVisible();
    await expect(page.getByTestId(/^settings-tab-ai($|-)/)).toHaveCount(0);
    await expect(page.getByTestId('ai-settings-panel')).toHaveCount(0);
    await expect(page.getByTestId('ai-provider-add')).toHaveCount(0);
  }
});

test('[P0] authenticated Web clients cannot list or mutate retired Agent Registry routes', async ({
  page,
}) => {
  await registerAndLogin(page, { email: `e2e-registry-${Date.now()}@test.com`, password });
  const endpoint = '/api/v1/ai/agent-instances';
  const list = await page.request.get(endpoint, { maxRedirects: 0 });
  expect(list.status()).toBe(404);
  const update = await page.request.post(endpoint, {
    maxRedirects: 0,
    data: {
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 0,
      patch: { name: 'Retired registry' },
    },
  });
  expect(update.status()).toBe(404);
});
