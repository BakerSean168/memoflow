import { expect, type Page } from '@playwright/test';
import type { ElectronApplication } from 'playwright';

const PROBE_TIMEOUT_MS = 5_000;

type SlotBox = { x: number; y: number; width: number; height: number };

/** What the native side of the surface looks like on one sample. */
type NativeState = {
  ready: boolean;
  /** Why the surface is not ready; reported verbatim in the poll failure. */
  reason: string;
  path: string;
  id: number;
  bounds: SlotBox | null;
};

/**
 * Read the surface slot straight from the live DOM of the shell renderer.
 *
 * Everything Playwright's own element waits are built on — `locator.boundingBox`,
 * `toBeVisible`, screenshots, the failure-time ARIA snapshot — resolves through
 * `requestAnimationFrame` polling in the page. Chromium stops producing frames
 * for a page that is occluded, and on macOS the native surface that covers the
 * shell is exactly that, so those helpers can wait out their full action timeout
 * without ever sampling the DOM. Sampling here runs immediately, and a stalled
 * renderer is reported as evidence instead of a bare "waiting for locator".
 */
async function readSlot(page: Page, selector: string): Promise<SlotBox | null | 'stalled'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<'stalled'>((resolve) => {
    timer = setTimeout(() => resolve('stalled'), PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      page.evaluate((value) => {
        const element = document.querySelector(value);
        if (!element || !element.isConnected) return null;
        const rect = element.getBoundingClientRect();
        return {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        };
      }, selector),
      stalled,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Proves the native T3 surface for `surface` is on screen: its slot exists with
 * a non-zero box in the shell, exactly one native view is visible over the
 * window, that view shows the matching settings/chat route with its workspace
 * mounted, and the native bounds track the slot box.
 */
export async function expectT3Surface(
  app: ElectronApplication,
  page: Page,
  surface: 'chat' | 'providers' | 'tools',
) {
  const selector = '[data-t3-surface="' + surface + '"]';
  const owner = await app.browserWindow(page);
  let id = 0;
  await expect
    .poll(
      async () => {
        const box = await readSlot(page, selector);
        if (box === 'stalled') return 'shell renderer not responding';
        if (!box) return 'missing slot';
        if (box.width <= 0 || box.height <= 0) return { collapsed: box };
        const state = await app.evaluate(
          async ({ BrowserWindow, WebContentsView }): Promise<NativeState> => {
            const visible = BrowserWindow.getAllWindows()
              .flatMap((win) => win.contentView.children)
              .filter(
                (child): child is Electron.WebContentsView =>
                  child instanceof WebContentsView && child.getVisible(),
              );
            // Report *why* the surface is not ready. A bare "loading" hid the
            // difference between "no native view ever appeared", "the view is
            // still loading its document" and "the document dropped the
            // workspace", which is what made #1929 and the #1931 regression hard
            // to tell apart in the Nightly artifacts.
            const missing = (reason: string): NativeState => ({
              ready: false,
              reason,
              path: '',
              id: 0,
              bounds: null,
            });
            if (visible.length !== 1) return missing('visible views ' + visible.length);
            const view = visible[0]!;
            const web = view.webContents;
            const url = URL.parse(web.getURL());
            if (url?.hostname !== '127.0.0.1') return missing('origin ' + (url?.origin ?? 'none'));
            if (web.isLoadingMainFrame()) return missing('loading ' + url.pathname);
            const ready = await web
              .executeJavaScript(
                `!!document.querySelector('[data-workspace-area="settings"], [contenteditable="true"]')`,
              )
              .catch(() => false);
            return {
              ready,
              reason: ready ? '' : 'workspace missing at ' + url.pathname,
              path: url.pathname,
              id: web.id,
              bounds: view.getBounds(),
            };
          },
        );
        if (!state.ready) return 'loading (' + state.reason + ')';
        if (!state.bounds) return 'loading (no native bounds)';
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
            return { slot: box, native: state.bounds };
        return 'ready';
      },
      { timeout: 75_000 },
    )
    .toBe('ready');
  return id;
}
