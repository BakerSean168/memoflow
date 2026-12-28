/**
 * Web entry dispatcher.
 *
 * Keep the initial entry tiny so `/auth` can boot without downloading the
 * full authenticated application shell.
 */

import { applyDocumentIcons, logo128, logoIco } from '@memoflow/assets';

import './styles/index.css';

// Polyfill crypto.randomUUID for non-secure contexts
if (typeof crypto !== 'undefined' && !crypto.randomUUID) {
  crypto.randomUUID = () => {
    return '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c: string) =>
      (
        Number(c) ^
        (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))
      ).toString(16),
    ) as `${string}-${string}-${string}-${string}-${string}`;
  };
}

function isAuthRoute(pathname: string): boolean {
  return pathname === '/auth' || pathname.startsWith('/auth/');
}

async function startMockWorkerIfEnabled() {
  if (import.meta.env.DEV && import.meta.env.VITE_ENABLE_MOCK_API === 'true') {
    const { worker } = await import('./mocks/browser');
    await worker.start({ onUnhandledRequest: 'bypass' });
  }
}

async function startApp() {
  // A stale local shortcut must never bootstrap the cloud SPA.
  if (location.pathname === '/local' || location.pathname.startsWith('/local/')) {
    const root = document.getElementById('app');
    if (root) root.textContent = '本机演示不可用。请从本机启动入口核对地址后重试。';
    return;
  }

  applyDocumentIcons({
    faviconHref: logoIco,
    appleTouchIconHref: logo128,
  });

  void startMockWorkerIfEnabled().catch((error) => {
    if (import.meta.env.DEV) {
      console.error('[web] mock worker startup failed', error);
    }
  });

  if (isAuthRoute(window.location.pathname)) {
    const { bootstrapAuthApp } = await import('./bootstrap/auth');
    await bootstrapAuthApp();
    return;
  }

  const { bootstrapMainApp } = await import('./bootstrap/app');
  await bootstrapMainApp();
}

void startApp();
