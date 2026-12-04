import { expect, test, type Page } from '../helpers/fixtures';
import { registerAndLogin } from '../helpers/auth-api';
import { TIMEOUT_CONFIG } from '../config';

const baseUrl = process.env.E2E_AI_PROVIDER_BASE_URL!;
const keyV1 = process.env.E2E_AI_PROVIDER_KEY_V1!;
const password = 'Test123456!';
async function providerCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const response = await fetch('/api/v1/ai/providers', { credentials: 'include' });
    if (!response.ok) throw new Error(`provider list failed: ${response.status}`);
    const body = await response.json();
    return body.data?.data?.length ?? -1;
  });
}
test('[P0] Web AI settings explain unavailability instead of offering Provider onboarding', async ({
  page,
}) => {
  await page.goto('/settings?tab=ai', { waitUntil: 'domcontentloaded' });
  const unavailable = page.getByRole('status').filter({
    hasText: 'Web AI 不可用，请使用桌面端 BYOA。',
  });
  await expect(unavailable).toBeVisible({ timeout: TIMEOUT_CONFIG.NAVIGATION });
  await expect(page.getByTestId('ai-settings-panel')).toHaveCount(0);
  await expect(page.getByTestId('ai-provider-add')).toHaveCount(0);
  await expect(page.getByTestId('ai-agent-wizard')).toHaveCount(0);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(unavailable).toBeVisible();
  await expect(page.getByTestId('ai-provider-add')).toHaveCount(0);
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

test('[opt-in] direct compatible Endpoint credential and live catalogue', async ({ page }) => {
  const endpoint = process.env.E2E_MODEL_SERVICE_BASE_URL?.trim();
  const key = process.env.E2E_MODEL_SERVICE_API_KEY?.trim();
  test.skip(
    !endpoint || !key,
    'Provide an explicit Endpoint and Key to opt in to a real provider test.',
  );
  await registerAndLogin(page, { email: `e2e-compatible-${Date.now()}@test.com`, password });
  await page.goto('/settings?tab=ai', { waitUntil: 'domcontentloaded' });
  await page.getByTestId('ai-endpoint').fill(endpoint!);
  await page.getByTestId('ai-api-key').fill(key!);
  await page.getByTestId('ai-connection-verify').click();
  await expect(page.getByTestId('ai-default-model')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('ai-api-key')).toHaveValue('');
  expect(await providerCount(page)).toBe(0);
  await page.getByTestId('ai-mastra-connection-save').click();
  await expect(page.getByTestId('ai-mastra-status')).toContainText(/configured|已配置/i);
  expect(await providerCount(page)).toBe(1);
});
