/**
 * Supplemental AI workspace performance acceptance.
 *
 * Required Web Flow owns AI business behavior. This nightly lane verifies the
 * current workspace owner under a fresh account so persisted shell routes from
 * shared users cannot redirect '/' away from AI.
 */

import { expect, test, type Page } from '@playwright/test';
import { registerAndLogin } from '../helpers/auth-api';
import { TIMEOUT_CONFIG, WEB_CONFIG } from '../config';

type LargestContentfulPaintLike = PerformanceEntry & {
  renderTime?: number;
  loadTime?: number;
};

type PerformanceWithMemory = Performance & {
  memory?: { usedJSHeapSize: number };
};

function createAiPerformanceEmail(): string {
  return `e2e-ai-performance-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.com`;
}

async function bootstrapFreshAiWorkspace(page: Page, unavailable = false): Promise<void> {
  await registerAndLogin(page, {
    email: createAiPerformanceEmail(),
    password: 'Test123456!',
    landingPath: '/',
  });

  await expect(page).toHaveURL(/\/$/, { timeout: TIMEOUT_CONFIG.NAVIGATION });
  await page.getByTestId('app-shell').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  if (unavailable) {
    await expect(webAiUnavailable(page)).toBeVisible();
    return;
  }
  await page.getByTestId('ai-chat-view').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  await page.getByTestId('ai-chat-composer').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
}

async function reloadAiWorkspace(page: Page): Promise<void> {
  await page.goto(WEB_CONFIG.getFullUrl('/'), {
    waitUntil: 'domcontentloaded',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  await page.getByTestId('ai-chat-view').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  await page.getByTestId('ai-chat-composer').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
}

async function openMentionMenu(page: Page): Promise<void> {
  await page.getByTestId('ai-chat-composer').fill('@');
  await expect(page.getByTestId('ai-composer-mention-menu')).toBeVisible({
    timeout: TIMEOUT_CONFIG.ELEMENT_WAIT,
  });
}

function webAiUnavailable(page: Page) {
  return page.getByRole('status').filter({ hasText: 'Web AI 不可用，请使用桌面端 BYOA。' });
}

test.describe('AI workspace performance', () => {
  test.beforeEach(async ({ page }, testInfo) => {
    await bootstrapFreshAiWorkspace(page, testInfo.title.includes('Web AI unavailable'));
  });

  test('[P0] renders Web AI unavailable after navigation', async ({ page }) => {
    await page.goto(WEB_CONFIG.getFullUrl('/'), {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });
    await expect(webAiUnavailable(page)).toBeVisible();
    await expect(page.getByTestId('ai-chat-view')).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
  });

  test('[P0] reaches First Contentful Paint within 1 second', async ({ page }) => {
    await page.goto(WEB_CONFIG.getFullUrl('/'), {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });

    const fcp = await page.evaluate(() => {
      return new Promise<number>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          observer.disconnect();
          reject(new Error('First Contentful Paint was not observed within 5 seconds'));
        }, 5000);
        const observer = new PerformanceObserver((list) => {
          const entry = list.getEntries().find((item) => item.name === 'first-contentful-paint');
          if (entry) {
            observer.disconnect();
            window.clearTimeout(timer);
            resolve(entry.startTime);
          }
        });
        observer.observe({ type: 'paint', buffered: true });
      });
    });

    expect(fcp).toBeGreaterThan(0);
    expect(fcp).toBeLessThanOrEqual(1000);
  });

  test('[P0] reaches Largest Contentful Paint within 2 seconds', async ({ page }) => {
    await page.goto(WEB_CONFIG.getFullUrl('/'), {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });

    const lcp = await page.evaluate(() => {
      return new Promise<number>((resolve) => {
        let value = 0;
        const observer = new PerformanceObserver((list) => {
          const entries = list.getEntries();
          const entry = entries[entries.length - 1] as LargestContentfulPaintLike | undefined;
          value = entry?.renderTime || entry?.loadTime || 0;
        });
        observer.observe({ type: 'largest-contentful-paint', buffered: true });
        window.setTimeout(() => {
          observer.disconnect();
          resolve(value);
        }, 3000);
      });
    });

    expect(lcp, 'Largest Contentful Paint must be observed').toBeGreaterThan(0);
    expect(lcp).toBeLessThanOrEqual(2000);
  });

  test('[P1] Web AI unavailable exposes no @ reference menu', async ({ page }) => {
    await expect(webAiUnavailable(page)).toBeVisible();
    await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
    await expect(page.getByTestId('ai-composer-mention-menu')).toHaveCount(0);
  });

  test('[P1] preserves one AI workspace while resizing', async ({ page }) => {
    const shell = page.getByTestId('app-shell');
    const workspace = page.getByTestId('ai-chat-view');
    await workspace.evaluate((element) => element.setAttribute('data-instance-probe', 'ai'));

    for (const viewport of [
      // #951: narrow geometry hands the workspace to focus, which hides the AI
      // column and intentionally owns no composer host or input.
      { width: 768, height: 1024, shellState: 'focus' },
      { width: 1024, height: 768, shellState: 'focus' },
      { width: 1440, height: 900, shellState: 'split' },
    ] as const) {
      await page.setViewportSize(viewport);
      await expect(shell).toHaveAttribute('data-shell-state', viewport.shellState);
      // The probe dies with the element, so this proves the workspace instance
      // survived the resize instead of being remounted.
      await expect(workspace).toHaveAttribute('data-instance-probe', 'ai');
      if (viewport.shellState === 'focus') {
        await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
      } else {
        await expect(page.getByTestId('ai-chat-composer')).toBeVisible();
      }
    }
  });

  test('[P2] repeated reference interactions do not grow heap by 10MB', async ({ page }) => {
    const readHeap = () =>
      page.evaluate(() => (performance as PerformanceWithMemory).memory?.usedJSHeapSize ?? 0);
    const initialMemory = await readHeap();

    for (let index = 0; index < 5; index += 1) {
      await page.getByTestId('ai-chat-composer').fill('');
      await openMentionMenu(page);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('ai-composer-mention-menu')).toBeHidden({
        timeout: TIMEOUT_CONFIG.ELEMENT_WAIT,
      });
    }

    const finalMemory = await readHeap();
    expect(initialMemory, 'Chromium heap measurement must be available').toBeGreaterThan(0);
    expect(finalMemory, 'Chromium heap measurement must be available').toBeGreaterThan(0);
    expect((finalMemory - initialMemory) / (1024 * 1024)).toBeLessThan(10);
  });

  test('[P2] remains usable under 4x CPU throttling', async ({ page, context }) => {
    const client = await context.newCDPSession(page);
    await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });

    try {
      await reloadAiWorkspace(page);
      await expect(page.getByTestId('ai-footer-composer')).toBeVisible({
        timeout: TIMEOUT_CONFIG.NAVIGATION,
      });
    } finally {
      await client.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
  });
});
