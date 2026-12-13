/**
 * Desktop Platform — Electron-specific Feature Initialization
 *
 * Hooks into Electron IPC events for tray, shortcuts, online/offline,
 * window state management, and PowerSync data-change broadcasts.
 * Called once during app startup.
 */
import type { App } from 'vue';
import { RendererEventChannels } from '@memoflow/desktop-contracts';

import { createAccountIpcClient } from '@memoflow/account-client';
import { createResultIpcClient } from '@memoflow/ipc-client';
import { useAccountStore } from '@memoflow/account-ui';
import { useGoalStore } from '@memoflow/goal-ui';
// Residual 941: host bridge via getElectronBridge sole helper.
import { getElectronBridge } from './electron-bridge';
import { getDesktopServerStateRuntime, mapTablesToInvalidationIntents } from './server-state';

const api = getElectronBridge();

export function initElectronFeatures(app: App): void {
  void app;

  if (!api) return;

  setupShortcuts();
  setupOnlineStatus();
  setupDbChangeListener();
}

function setupShortcuts(): void {
  api?.on(RendererEventChannels.SHORTCUT_TRIGGERED, (...args: unknown[]) => {
    const shortcut = args[1] as string | undefined;
    if (shortcut) {
      console.log('[Electron] Shortcut triggered:', shortcut);
    }
  });
}

function setupOnlineStatus(): void {
  window.addEventListener('online', () => {
    console.log('[Electron] Network: online');
  });
  window.addEventListener('offline', () => {
    console.log('[Electron] Network: offline');
  });
}

// ──────────────────────────────────────────────
// PowerSync db:changed → Pinia store invalidation
// ──────────────────────────────────────────────

/**
 * Maps PowerSync table names to the domain module whose Pinia store
 * should be invalidated when the table changes.
 */
const TABLE_TO_MODULE: Record<string, string> = {
  accounts: 'account',
  // Goal
  goals: 'goal',
  key_results: 'goal',
  goal_records: 'goal',
  goal_reviews: 'goal',
  key_result_weight_snapshots: 'goal',
  // Notification
  notification_interactions: 'notification',
  notification_preferences: 'notification',
  // Setting
  user_preference_records: 'setting',
};

// A local account change can be a cloud pull with no editor open. Refresh
// through the existing IPC read; a switch or newer write invalidates the reply.
let accountRefresh = 0;
async function refreshAccount(): Promise<void> {
  const store = useAccountStore();
  store.setInitialized(false);
  const previous = store.currentAccount;
  const revision = ++accountRefresh;
  if (!api || !previous) return;
  const account = createAccountIpcClient(createResultIpcClient({ bridge: api }));
  const result = await account.getMyProfile();
  if (
    revision === accountRefresh &&
    store.currentAccount === previous &&
    result.ok &&
    result.data.account.id === previous.id
  ) {
    store.setCurrentAccount(result.data.account);
  }
}

/**
 * Module name → Pinia store invalidation function (non-pilot modules keep the legacy path).
 *
 * go through the server-state dispatcher instead; the pilot stores keep no
 * `setInitialized(false)` flag.
 * 非 pilot 模块继续走旧 Pinia invalidator；pilot 表走 dispatcher。
 */
const MODULE_INVALIDATORS: Record<string, () => void> = {
  account: () => {
    void refreshAccount().catch(() => console.warn('[Electron] Account refresh failed'));
  },
  goal: () => useGoalStore().setInitialized(false),
};

/**
 * Listens for `db:changed` events from the main process (PowerSync onChange).
 * Pilot tables are mapped to invalidation intents and dispatched (Step 3); other modules
 * keep flowing through the legacy Pinia invalidators. Also emits the `db:tables-changed`
 * CustomEvent so active components can react immediately if desired.
 */
function setupDbChangeListener(): void {
  api?.on(RendererEventChannels.DB_CHANGED, (...args: unknown[]) => {
    const payload = args[0] as { tables: string[] } | undefined;
    if (!payload?.tables?.length) return;

    const identityScope = useAccountStore().getCurrentAccountId ?? '';
    const runtime = getDesktopServerStateRuntime();

    // The table mapper owns all projection dependencies, including overlapping tables.
    if (runtime && identityScope) {
      for (const intent of mapTablesToInvalidationIntents(payload.tables, identityScope)) {
        void runtime.dispatcher.invalidate(intent);
      }
    }

    // Non-pilot modules keep the legacy Pinia invalidator.
    const modules = new Set<string>();
    for (const table of payload.tables) {
      const mod = TABLE_TO_MODULE[table];
      if (mod) modules.add(mod);
    }

    for (const mod of modules) {
      MODULE_INVALIDATORS[mod]?.();
    }

    if (modules.size > 0) {
      console.log('[Electron] db:changed → invalidated:', [...modules].join(', '));
    }

    // Emit a DOM event for components that want immediate reactivity
    window.dispatchEvent(
      new CustomEvent('db:tables-changed', {
        detail: { tables: payload.tables, modules: [...modules] },
      }),
    );
  });
}
