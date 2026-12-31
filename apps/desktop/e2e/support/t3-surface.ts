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
 *
 * A `page.evaluate` that does not answer within the probe window is not yet
 * proof that the renderer is wedged: a renderer whose timers are suspended
 * still runs tasks but may deliver the reply late. Only a renderer that fails
 * the main-process liveness check or leaves the probe unanswered is reported
 * as `'unresponsive'`; one that answers without the slot is `'missing'`, which
 * is what an unmounted slot looks like and must not be mistaken for a wedge.
 */
async function readSlot(
  app: ElectronApplication,
  page: Page,
  selector: string,
  shellId: number,
): Promise<SlotBox | null | 'unresponsive'> {
  const probe = page.evaluate((value) => {
    const element = document.querySelector(value);
    if (!element || !element.isConnected) return null;
    const rect = element.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    };
  }, selector);
  void probe.catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), PROBE_TIMEOUT_MS);
  });
  try {
    const first = await Promise.race([probe, late]);
    if (first !== 'late') return first;
    // A `page.evaluate` reply from a live renderer is never lost: it is
    // delivered when the renderer next processes IPC. A renderer that is
    // merely throttled (macOS occludes the shell behind the native surface)
    // still answers this second wait; one that never answers has genuinely
    // stopped running, which is what the poll reports as not responding.
    const alive = await app.evaluate(({ BrowserWindow }, webContentsId) => {
      const web = BrowserWindow.getAllWindows()
        .flatMap((win) => [win.webContents, ...win.contentView.children])
        .map((child) =>
          'webContents' in child
            ? (child as Electron.WebContentsView).webContents
            : (child as Electron.WebContents),
        )
        .find((candidate) => candidate.id === webContentsId);
      return !!web && !web.isDestroyed();
    }, shellId);
    if (!alive) return 'unresponsive';
    const second = await Promise.race([probe, late]);
    if (second === 'late') return 'unresponsive';
    return second;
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
type Surface = 'chat' | 'providers' | 'tools';

async function expectNativeSurface(
  app: ElectronApplication,
  page: Page,
  options: {
    slotSurface: Surface;
    matchesPath: (path: string) => boolean;
    workspaceSelector: string;
  },
): Promise<number> {
  const selector = '[data-t3-surface="' + options.slotSurface + '"]';
  const owner = await app.browserWindow(page);
  const shellId = await app.evaluate(({ BrowserWindow }, url) => {
    const match = BrowserWindow.getAllWindows()
      .map((win) => win.webContents)
      .find((web) => web.getURL() === url || web.getURL().startsWith(url + '#'));
    return match?.id ?? -1;
  }, page.url());
  let id = 0;
  await expect
    .poll(
      async () => {
        const box = await readSlot(app, page, selector, shellId);
        if (box === 'unresponsive') return 'shell renderer not responding';
        if (!box) return 'missing slot';
        if (box.width <= 0 || box.height <= 0) return { collapsed: box };
        const state = await app.evaluate(
          async ({ BrowserWindow, WebContentsView }, workspaceSelector): Promise<NativeState> => {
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
            // to tell apart in the Nightly artifacts. A page that never showed
            // because the readiness gate timed out is reported as
            // "hidden views N": the views exist, but none of them was shown.
            const missing = (reason: string): NativeState => ({
              ready: false,
              reason,
              path: '',
              id: 0,
              bounds: null,
            });
            if (visible.length !== 1) {
              const hiddenViews = BrowserWindow.getAllWindows()
                .flatMap((win) => win.contentView.children)
                .filter(
                  (child): child is Electron.WebContentsView =>
                    child instanceof WebContentsView && !child.getVisible(),
                ).length;
              return missing(
                visible.length === 0 && hiddenViews > 0
                  ? 'hidden views ' + hiddenViews
                  : 'visible views ' + visible.length,
              );
            }
            const view = visible[0]!;
            const web = view.webContents;
            const url = URL.parse(web.getURL());
            // The page is served from the stable scheme (#1984); the backend
            // port stays free to move, so only scheme + host are asserted.
            if (url?.protocol !== 'memoflow-t3:' || url.host !== 'app')
              return missing('origin ' + (url?.origin ?? 'none'));
            if (web.isLoadingMainFrame()) return missing('loading ' + url.pathname);
            const ready = await web
              .executeJavaScript(`!!document.querySelector(${JSON.stringify(workspaceSelector)})`)
              .catch(() => false);
            return {
              ready,
              reason: ready ? '' : 'workspace missing at ' + url.pathname,
              path: url.pathname,
              id: web.id,
              bounds: view.getBounds(),
            };
          },
          options.workspaceSelector,
        );
        if (!state.ready) return 'loading (' + state.reason + ')';
        if (!state.bounds) return 'loading (no native bounds)';
        id = state.id;
        if (!options.matchesPath(state.path)) return state.path;
        const zoom = await owner.evaluate((win) => win.webContents.getZoomFactor());
        for (const key of ['x', 'y', 'width', 'height'] as const)
          if (Math.abs(state.bounds[key] - box[key] * zoom) > 2)
            return { slot: box, native: state.bounds };
        return 'ready';
      },
      { timeout: 75_000 },
    )
    .toBe('ready')
    .finally(() => owner.dispose());
  return id;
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
  surface: Surface,
): Promise<number> {
  return expectNativeSurface(app, page, {
    slotSurface: surface,
    matchesPath:
      surface === 'chat'
        ? (path) => path.startsWith('/draft/')
        : (path) => path === '/settings/' + surface,
    workspaceSelector:
      surface === 'chat'
        ? '[data-workspace-area="settings"], [contenteditable="true"]'
        : '[data-workspace-area="settings"]',
  });
}

/**
 * Proves provider or MCP tool settings are mounted in the built-in T3 Code
 * settings. After #1951 these pages have no MemoFlow settings-hub slot and are
 * only reachable inside the native chat view, so the chat slot bounds and the
 * single visible native view are still asserted with the same contract as
 * {@link expectT3Surface}.
 */
export async function expectT3NativeSettings(
  app: ElectronApplication,
  page: Page,
  surface: 'providers' | 'tools',
): Promise<number> {
  return expectNativeSurface(app, page, {
    slotSurface: 'chat',
    matchesPath: (path) => path === '/settings/' + surface,
    workspaceSelector: '[data-workspace-area="settings"]',
  });
}
