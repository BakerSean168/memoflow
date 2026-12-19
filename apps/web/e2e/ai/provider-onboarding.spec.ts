import { expect, test } from '../helpers/fixtures';
import { registerAndLogin } from '../helpers/auth-api';
import { TIMEOUT_CONFIG } from '../config';

const password = 'Test123456!';

test('[P0] Web AI deep links open ordinary settings without provider controls', async ({
  page,
}) => {
  for (const tab of ['ai', 'ai-tools', 'ai-permissions']) {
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

test('[P0] Agent Registry rejects Web execution, retired drivers and cross-owner mutation', async ({
  page,
}) => {
  await registerAndLogin(page, { email: `e2e-registry-a-${Date.now()}@test.com`, password });
  await page.goto('/settings?tab=ai', { waitUntil: 'domcontentloaded' });
  const first = await page.evaluate(async () => {
    const command = async (body: unknown) => {
      const response = await fetch('/api/v1/ai/agent-instances', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return response.status;
    };
    const instance = {
      instanceId: 'mastra-owner-test',
      driver: 'mastra',
      name: 'Owner test',
      accentColor: '#6469da',
      enabled: true,
    };
    return {
      native: await command({
        action: 'create',
        instance: { ...instance, instanceId: 'codex-work', driver: 'codex' },
      }),
      create: await command({ action: 'create', instance }),
      stale: await command({
        action: 'update',
        instanceId: 'codex',
        expectedRevision: 0,
        patch: { name: 'Stale' },
      }),
    };
  });
  // Web cannot mutate native instances; retired Mastra input fails schema validation.
  expect(first).toEqual({ native: 403, create: 422, stale: 403 });
  await registerAndLogin(page, { email: `e2e-registry-b-${Date.now()}@test.com`, password });
  await page.goto('/settings?tab=ai', { waitUntil: 'domcontentloaded' });
  const second = await page.evaluate(async () => {
    const list = await fetch('/api/v1/ai/agent-instances', { credentials: 'include' });
    const remove = await fetch('/api/v1/ai/agent-instances', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'remove',
        instanceId: 'mastra-owner-test',
        expectedRevision: 1,
      }),
    });
    return { snapshot: await list.json(), remove: remove.status };
  });
  // Web rejects writes before owner lookup, including deletion of an unknown instance.
  // The retired Mastra instance above was never created (422).
  expect(second.remove).toBe(403);
  expect(JSON.stringify(second.snapshot)).not.toContain('mastra-owner-test');
});
