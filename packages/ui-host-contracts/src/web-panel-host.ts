/**
 * Host-neutral bridge for link actions rendered inside business UI packages.
 *
 * Task and note surfaces cannot import the desktop shell directly. They emit
 * these window events; the shell host owns the desktop IPC call and the
 * system-browser fallback.
 */
export interface WebPanelSource {
  kind: 'task' | 'note';
  id?: string;
  title?: string;
}

export interface WebPanelOpenDetail {
  url: string;
  source?: WebPanelSource;
}

export const WEB_PANEL_OPEN_EVENT = 'memoflow:web-panel-open';
export const WEB_PANEL_EXTERNAL_EVENT = 'memoflow:web-panel-open-external';

export function requestWebPanelOpen(url: string, source?: WebPanelSource): boolean {
  if (typeof window === 'undefined') return false;
  return window.dispatchEvent(
    new CustomEvent<WebPanelOpenDetail>(WEB_PANEL_OPEN_EVENT, {
      detail: { url, ...(source ? { source } : {}) },
    }),
  );
}

export function requestExternalUrlOpen(url: string): boolean {
  if (typeof window === 'undefined') return false;
  return window.dispatchEvent(
    new CustomEvent<{ url: string }>(WEB_PANEL_EXTERNAL_EVENT, { detail: { url } }),
  );
}
