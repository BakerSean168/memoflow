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

function createWorkspacePerformanceEmail(): string {
  return `e2e-ai-performance-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.com`;
}

async function bootstrapFreshWorkspace(page: Page): Promise<void> {
  await registerAndLogin(page, {
    email: createWorkspacePerformanceEmail(),
    password: 'Test123456!',
    landingPath: '/',
  });

  await expect(page).toHaveURL(/\/$/, { timeout: TIMEOUT_CONFIG.NAVIGATION });
  await page.getByTestId('app-shell').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  await expect(businessPane(page)).toBeVisible();
}

async function reloadWorkspace(page: Page): Promise<void> {
  await page.goto(WEB_CONFIG.getFullUrl('/'), {
    waitUntil: 'domcontentloaded',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  // DOMContentLoaded precedes the async Web bootstrap. Under CPU throttling,
  // allow the normal navigation budget for the application shell to mount.
  await page.getByTestId('app-shell').waitFor({
    state: 'visible',
    timeout: TIMEOUT_CONFIG.NAVIGATION,
  });
  await expect(businessPane(page)).toBeVisible();
  await expect(page.getByTestId('shell-ai-column')).toHaveCount(0);
  await expect(page.getByTestId('ai-chat-view')).toHaveCount(0);
  await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
}

function businessPane(page: Page) {
  return page.getByTestId('shell-business-pane-host');
}

test.describe('Web business workspace performance', () => {
  test.beforeEach(async ({ page }) => {
    await bootstrapFreshWorkspace(page);
  });

  test('[P0] renders business workspace after navigation', async ({ page }) => {
    await page.goto(WEB_CONFIG.getFullUrl('/'), {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });
    await expect(businessPane(page)).toBeVisible();
    await expect(page.getByTestId('shell-ai-column')).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-view')).toHaveCount(0);
    await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
  });

  test('[P0] reaches First Contentful Paint within 1 second', async ({ page }) => {
    await page.goto(WEB_CONFIG.getFullUrl('/'), {
      waitUntil: 'domcontentloaded',
      timeout: TIMEOUT_CONFIG.NAVIGATION,
    });

    await expect(businessPane(page)).toBeVisible();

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

    await expect(businessPane(page)).toBeVisible();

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

  test('[P1] business workspace exposes no @ reference menu', async ({ page }) => {
    await expect(businessPane(page)).toBeVisible();
    await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
    await expect(page.getByTestId('ai-composer-mention-menu')).toHaveCount(0);
  });

  test('[P1] preserves one business pane while resizing', async ({ page }) => {
    const pane = businessPane(page);
    await pane.evaluate((element) => element.setAttribute('data-instance-probe', 'business'));

    for (const viewport of [
      { width: 768, height: 1024 },
      { width: 1024, height: 768 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(viewport);
      await expect(pane).toHaveCount(1);
      await expect(pane).toBeVisible();
      await expect(pane).toHaveAttribute('data-instance-probe', 'business');
      await expect(page.getByTestId('shell-ai-column')).toHaveCount(0);
      await expect(page.getByTestId('ai-chat-view')).toHaveCount(0);
      await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
    }
  });

  test('[P2] repeated workspace resizes do not grow heap by 10MB', async ({ page }) => {
    const readHeap = () =>
      page.evaluate(() => (performance as PerformanceWithMemory).memory?.usedJSHeapSize ?? 0);
    const initialMemory = await readHeap();

    for (let index = 0; index < 5; index += 1) {
      await page.setViewportSize({ width: index % 2 === 0 ? 768 : 1440, height: 900 });
      await expect(businessPane(page)).toBeVisible();
      await expect(page.getByTestId('ai-chat-composer')).toHaveCount(0);
    }

    const finalMemory = await readHeap();
    expect(initialMemory, 'Chromium heap measurement must be available').toBeGreaterThan(0);
    expect(finalMemory, 'Chromium heap measurement must be available').toBeGreaterThan(0);
    expect((finalMemory - initialMemory) / (1024 * 1024)).toBeLessThan(10);
  });

  test('[P2] renders business workspace under 4x CPU throttling', async ({ page, context }) => {
    const client = await context.newCDPSession(page);
    await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });

    try {
      await reloadWorkspace(page);
    } finally {
      await client.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
  });
});
