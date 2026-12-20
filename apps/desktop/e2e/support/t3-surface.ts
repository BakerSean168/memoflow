import { expect, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';

export async function expectT3Surface(
  app: ElectronApplication,
  page: Page,
  surface: 'chat' | 'providers' | 'tools',
) {
  const slot = page.locator('[data-t3-surface="' + surface + '"]');
  await expect(slot).toBeVisible();
  const owner = await app.browserWindow(page);
  let id = 0;
  await expect
    .poll(
      async () => {
        const box = await slot.boundingBox();
        if (!box) return 'missing slot';
        const state = await app.evaluate(async ({ BrowserWindow, WebContentsView }) => {
          const visible = BrowserWindow.getAllWindows()
            .flatMap((win) => win.contentView.children)
            .filter(
              (child): child is Electron.WebContentsView =>
                child instanceof WebContentsView && child.getVisible(),
            );
          if (visible.length !== 1) return null;
          const view = visible[0]!;
          const web = view.webContents;
          const url = URL.parse(web.getURL());
          if (url?.hostname !== '127.0.0.1' || web.isLoadingMainFrame()) return null;
          const ready = await web
            .executeJavaScript(
              `!!document.querySelector('[data-workspace-area="settings"], [contenteditable="true"]')`,
            )
            .catch(() => false);
          return { ready, path: url.pathname, id: web.id, bounds: view.getBounds() };
        });
        if (!state?.ready) return (await slot.textContent())?.trim() || 'loading';
        id = state.id;
        if (
          surface === 'chat'
            ? !state.path.startsWith('/draft/')
            : state.path !== '/settings/' + surface
        )
          return state.path;
        const zoom = await owner.evaluate((win) => win.webContents.getZoomFactor());
        for (const key of ['x', 'y', 'width', 'height'] as const)
          if (Math.abs(state.bounds[key] - box[key] * zoom) > 2)
            return { box, actual: state.bounds };
        return 'ready';
      },
      { timeout: 75000 },
    )
    .toBe('ready');
  return id;
}
