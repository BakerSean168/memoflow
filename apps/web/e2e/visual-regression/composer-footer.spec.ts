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

/**
 * #856: the sidebar footer is two controls — the account card (left) and a
 * standalone gear (right). Together they must fill the same 44px content row
 * the single account button used to own.
 */
async function expectAccountFooterRow(page: Page) {
  const footer = page.getByTestId('shell-account-footer').filter({ visible: true });
  const card = footer.getByTestId('shell-account-card');
  const gear = footer.getByTestId('shell-open-settings');
  await expect(card).toBeVisible();
  await expect(gear).toBeVisible();
  const box = await footer.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      y: rect.y,
      height: rect.height,
      left: rect.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      right: rect.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
    };
  });
  expect(box.height).toBe(44);
  const cardBox = (await card.boundingBox())!;
  const gearBox = (await gear.boundingBox())!;
  expect(cardBox.height).toBe(32);
  expect(gearBox.height).toBe(32);
  expect(gearBox.width).toBe(32);
  expect(Math.abs(cardBox.x - box.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(gearBox.x + gearBox.width - box.right)).toBeLessThanOrEqual(1);
  // The top border consumes 1px of the footer's centered content box.
  expect(Math.abs(cardBox.y + cardBox.height / 2 - (box.y + 22.5))).toBeLessThanOrEqual(1);
  expect(Math.abs(gearBox.y + gearBox.height / 2 - (box.y + 22.5))).toBeLessThanOrEqual(1);
  return {
    card,
    gear,
    x: cardBox.x,
    y: cardBox.y,
    width: cardBox.width,
    height: cardBox.height,
    right: cardBox.x + cardBox.width,
    padding: await card.evaluate((element) => getComputedStyle(element).paddingLeft),
  };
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
        await page.getByTestId('shell-sidebar-toggle').click();
        await waitForVisualLayout(page);
        const before = await expectAccountFooterRow(page);
        if (width === 840) {
          const name = before.card.getByTestId('shell-account-name');
          expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
          expect(await name.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
        }
        await expectRowFeedback(page, before.card);
        await page.mouse.click(before.right - 2, before.y + before.height / 2);
        await expect(page.getByTestId('shell-account-card-panel')).toBeVisible();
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

for (const host of ['web', 'desktop'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    for (const [scene, width] of [
      ['shell-split', 1280],
      ['shell-split', 440],
    ] as const) {
      test(`#483 ${host} floating bordered composer ${scene} ${width}px ${theme}`, async ({
        page,
      }, testInfo) => {
        await openVisualCase(page, {
          owner: 'pages',
          host,
          theme,
          locale: 'en-US',
          width: 'wide',
          clock: 'running',
          query: `surface=${scene}`,
        });
        await page.setViewportSize({ width, height: 900 });
        if (width === 440) await page.getByTestId('shell-right-panel-toggle').click();
        const surface = page.getByTestId('ai-composer-surface');
        const input = page.getByTestId('ai-chat-composer');
        await expect(surface).toBeVisible();
        await waitForVisualLayout(page);
        // The chat view autofocuses its input; move focus outside before measuring idle.
        await page.getByTestId('shell-sidebar-toggle').focus();
        const paint = () =>
          surface.evaluate(async (el) => {
            await Promise.all(el.getAnimations().map((animation) => animation.finished));
            const style = getComputedStyle(el);
            // P1 paints the fixed outline on ::after; the host owns only the shadow.
            const outline = getComputedStyle(el, '::after');
            return {
              shadow: style.boxShadow,
              borders: [
                outline.borderTopWidth,
                outline.borderRightWidth,
                outline.borderBottomWidth,
                outline.borderLeftWidth,
              ],
              color: outline.borderTopColor,
            };
          });
        const box = await surface.evaluate((el) => {
          const { left, right, bottom } = el.getBoundingClientRect();
          return { left, right, bottom };
        });
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(width);
        expect(box.bottom).toBeLessThanOrEqual(900);
        const idle = await paint();
        await page.screenshot({ path: testInfo.outputPath('composer-idle.png') });
        if (width === 1280 && host === 'web') {
          await page.screenshot({ path: `/tmp/composer-contrast-${theme}.png` });
        }
        // #1129 B4: both themes lift the composer above the chat timeline.
        expect(idle.shadow).toBe(
          theme === 'dark'
            ? 'rgba(0, 0, 0, 0.9) 0px 18px 40px -28px'
            : 'rgba(0, 0, 0, 0.06) 0px 1px 2px 0px, rgba(0, 0, 0, 0.55) 0px 18px 40px -28px',
        );
        expect(idle.borders).toEqual(['1px', '1px', '1px', '1px']);
        const surfaceBg = await surface.evaluate((el) => getComputedStyle(el).backgroundColor);
        const chatBg = await page
          .getByTestId('ai-message-panel')
          .evaluate((el) => getComputedStyle(el).backgroundColor);
        expect(surfaceBg).toBe(theme === 'dark' ? 'rgb(41, 41, 41)' : 'rgb(255, 255, 255)');
        expect(chatBg).toBe(theme === 'dark' ? 'rgb(11, 11, 11)' : 'rgb(237, 237, 237)');
        expect(surfaceBg).not.toBe(chatBg);
        expect(
          await page
            .getByTestId('ai-footer-composer')
            .evaluate((el) => getComputedStyle(el).backgroundImage),
        ).toBe('none');
        const initialHeight = await input.evaluate((el) => el.getBoundingClientRect().height);
        await input.focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Shift+Tab');
        await expect(input).toBeFocused();
        const focused = await paint();
        expect(focused).toEqual(idle);
        expect(await input.evaluate((el) => el.getBoundingClientRect().height)).toBe(initialHeight);
        await input.fill('First line\nSecond line\nThird line\nFourth line');
        expect(await input.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(
          initialHeight,
        );
        await surface.dispatchEvent('dragenter');
        expect((await paint()).color).not.toBe(focused.color);
        await surface.dispatchEvent('dragleave');
        expect((await paint()).color).toBe(focused.color);
        await input.fill('@');
        const menu = page.getByTestId('ai-composer-mention-menu');
        await expect(menu).toBeVisible();
        expect(await menu.evaluate((el) => getComputedStyle(el).boxShadow)).not.toBe('none');
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();
        await expect(input).toBeFocused();
        const fileChooser = page.waitForEvent('filechooser');
        await page.getByTestId('ai-chat-upload-file').click();
        await (await fileChooser).setFiles([]);
      });
    }
  }
}
