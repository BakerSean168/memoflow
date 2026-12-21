'use strict';

const { app } = require('electron');

if (process.platform === 'linux' && process.env.MEMOFLOW_E2E_USE_GNOME_KEYRING === '1') {
  // Playwright's Electron loader installs Chromium's test defaults before app ready:
  // password-store=basic and use-mock-keychain. HARD-7101 must exercise the real
  // Linux Secret Service path, so restore only those test-only switches here.
  // MemoFlow production startup and safeStorage fail-closed behavior stay untouched.
  app.commandLine.removeSwitch('password-store');
  app.commandLine.removeSwitch('use-mock-keychain');
  app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
}

// Main-module errors can precede Playwright's console subscription. Observe
// only pre-window failures without changing Electron's exception handling.
if (process.env.MEMOFLOW_SYNC_STARTUP_DIAGNOSTICS === '1') {
  const captureFailure = (error) => {
    globalThis.__memoflowStartupFailure = String(error.stack ?? error).slice(0, 1200);
  };
  process.once('uncaughtExceptionMonitor', captureFailure);
  app.once('browser-window-created', () => {
    process.off('uncaughtExceptionMonitor', captureFailure);
    delete globalThis.__memoflowStartupFailure;
  });
}
