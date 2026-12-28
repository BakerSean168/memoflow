import { createLogger } from '@memoflow/utils/logger';

/** Which renderer owns a WebContents, for main-process health logs. */
export type RendererHealthRole = 'shell' | 't3-view';

export interface RendererHealthContext {
  role: RendererHealthRole;
  /** Shell window that owns this renderer, when it is a shell renderer. */
  windowType?: 'main' | 'profile-access';
  /** Native T3 surface hosted by this renderer, when it is a T3 view. */
  surface?: 'chat' | 'providers' | 'tools';
}

interface DiagnosticWebContents {
  readonly id: number;
  getURL?: () => string;
  getOSProcessId?: () => number;
  on(
    event: 'render-process-gone',
    listener: (event: unknown, details: Electron.RenderProcessGoneDetails) => void,
  ): unknown;
  on(event: 'unresponsive' | 'responsive', listener: () => void): unknown;
}

function safeUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.origin === 'null' ? url.pathname : `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function rendererLocation(web: DiagnosticWebContents, context: RendererHealthContext) {
  const location: Record<string, unknown> = {
    renderer: context.role,
    ...(context.windowType ? { windowType: context.windowType } : {}),
    ...(context.surface ? { surface: context.surface } : {}),
    webContentsId: web.id,
  };
  if (typeof web.getOSProcessId === 'function') {
    try {
      const pid = web.getOSProcessId();
      if (Number.isInteger(pid) && pid > 0) location.osProcessId = pid;
    } catch {
      /* Renderer exited before it could report its process id. */
    }
  }
  if (typeof web.getURL === 'function') {
    try {
      const url = safeUrl(web.getURL());
      if (url) location.url = url;
    } catch {
      /* A destroyed WebContents may reject URL reads. */
    }
  }
  return location;
}

/**
 * Records renderer health in the main-process log with enough context to tell
 * the shell renderer apart from each native T3 view.
 *
 * On macOS the packaged failure signature leaves the shell renderer unable to
 * answer DOM probes; without the `renderer` role and surface in the log, a
 * crash or wedge in one renderer looks like silence from the whole app.
 */
export function attachRendererHealthDiagnostics(
  web: Electron.WebContents,
  context: RendererHealthContext,
): void {
  const target = web as unknown as DiagnosticWebContents;
  const logger = createLogger('RendererHealth');
  target.on('render-process-gone', (_event, details) => {
    logger.error('Renderer process exited unexpectedly', undefined, {
      ...rendererLocation(target, context),
      reason: details?.reason,
      exitCode: details?.exitCode,
    });
  });
  target.on('unresponsive', () => {
    logger.warn('Renderer process unresponsive', rendererLocation(target, context));
  });
  target.on('responsive', () => {
    logger.info('Renderer process responsive again', rendererLocation(target, context));
  });
}
