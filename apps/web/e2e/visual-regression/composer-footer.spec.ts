import { expect, test, type Page, type Locator } from '@playwright/test';
import { openVisualCase, waitForVisualLayout } from './environment';

async function footerGeometry(button: Locator) {
  return button.evaluate((element) => {
    const footer = element.parentElement!;
    const row = element.getBoundingClientRect();
    const box = footer.getBoundingClientRect();
    const style = getComputedStyle(footer);
    const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
    return {
      x: row.x,
      y: row.y,
      width: row.width,
      height: row.height,
      left,
      right,
      footerY: box.y,
      footerHeight: box.height,
      padding: getComputedStyle(element).paddingLeft,
    };
  });
}

/**
 * #927: the settings surface no longer owns a sidebar footer row, so the settings
 * entry is no longer a full-row control. It opens the settings dialog, whose one
 * header row owns the only close control.
 */
async function expectSettingsClose(close: Locator) {
  await expect(close).toBeVisible();
  const box = (await close.boundingBox())!;
  expect(box.width).toBe(32);
  expect(box.height).toBe(32);
  return box;
}

// #1274 moves account/settings from the conversation footer to the window header.
async function expectAccountFooterRow(page: Page) {
  const actions = page.getByTestId('shell-status-actions');
  const card = actions.getByTestId('shell-account-card');
  const gear = actions.getByTestId('shell-open-settings');
  for (const control of [card, gear]) {
    await expect(control).toBeVisible();
    await expect(control).toHaveAccessibleName(/.+/);
    const box = (await control.boundingBox())!;
    expect(box.width).toBe(32);
    expect(box.height).toBe(32);
  }
  return { card, gear };
}

async function expectRowFeedback(page: Page, button: Locator) {
  await page.mouse.move(0, 0);
  const idle = await button.evaluate((el) => getComputedStyle(el).backgroundColor);
  const box = await footerGeometry(button);
  // Hover the control itself: since #856 the footer row also holds the gear, so
  // the footer's content-right edge is no longer inside the account card.
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2);
  await expect
    .poll(() => button.evaluate((el) => getComputedStyle(el).backgroundColor))
    .not.toBe(idle);
  await button.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(button).toBeFocused();
  expect(await button.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
  expect(await button.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
}

for (const host of ['web', 'desktop'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    for (const width of [440, 840, 1280]) {
      test(`#483 ${host} full footer rows ${width}px ${theme}`, async ({ page }) => {
        await openVisualCase(page, {
          owner: 'pages',
          host,
          theme,
          locale: 'en-US',
          width: 'wide',
          clock: 'running',
          query: `surface=shell-split${width === 840 ? '&accountName=' + 'LongAccountName'.repeat(12) : ''}`,
        });
        await page.setViewportSize({ width, height: 900 });
        await waitForVisualLayout(page);
        const before = await expectAccountFooterRow(page);
        await expectRowFeedback(page, before.card);
        await before.card.click();
        await expect(page.getByTestId('shell-account-card-panel')).toBeVisible();
        const name = page.getByTestId('shell-account-card-name');
        await expect(name).toBeVisible();
        if (width === 840) {
          expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
          expect(await name.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
        }
        await page.keyboard.press('Escape');
        await before.gear.click();
        await expect(page.getByTestId('shell-settings-dialog')).toBeVisible();
        const close = page.getByTestId('settings-close').filter({ visible: true });
        await expectSettingsClose(close);
        await expectRowFeedback(page, close);
        await close.click();
        await expect(page.getByTestId('shell-settings-dialog')).toHaveCount(0);
        await expect(page.getByTestId('task-page-toolbar')).toBeVisible();
      });
    }
  }
}
