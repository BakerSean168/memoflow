/**
 * Android self-update service (#2004).
 *
 * Assembles the host-neutral `MobileUpdatePort` (from `@memoflow/app-vue`) for
 * the bundled Android Capacitor shell:
 *
 * - release discovery → {@link fetchLatestMobileRelease} (shared release policy);
 * - download / verify / install / permission → {@link NativeUpdateBridge}
 *   (system `DownloadManager` + `FileProvider` + install intent).
 *
 * Throttle timestamp and ignored versions persist in `localStorage` so a
 * launch check is not repeated within the window and an ignored version stays
 * dismissed across restarts. On a plain web host the bridge is absent and the
 * port stays inert.
 */
import {
  createMobileUpdateController,
  type MobileUpdateBridge,
  type MobileUpdateChannel,
  type MobileUpdatePort,
} from '@memoflow/app-vue/web-core';
import { getCapacitorGlobal } from '../capacitor';
import { fetchLatestMobileRelease } from './github';
import { resolveNativeUpdateBridgeFromCapacitor, type NativeUpdateBridge } from './native';

function createStorage():
  | {
      getItem(key: string): string | null;
      setItem(key: string, value: string): void;
    }
  | undefined {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      const store = (globalThis as { localStorage?: Storage }).localStorage;
      if (store) return store;
    }
  } catch {
    // Access to storage can throw in a locked-down WebView; run without persistence.
  }
  return undefined;
}

/** Adapt the native download bridge + GitHub discovery to the controller's bridge contract. */
export function createMobileUpdateBridge(
  native: NativeUpdateBridge | undefined,
  deps: { readonly fetchImpl?: typeof fetch } = {},
): MobileUpdateBridge | undefined {
  if (!native) return undefined;
  return {
    getAppVersion: () => native.getAppVersion(),
    // The controller normalizes whatever this returns; the GitHub fetcher has
    // already applied the shared channel/version/asset policy.
    fetchLatestRelease: (channel: MobileUpdateChannel) =>
      fetchLatestMobileRelease(channel, { fetchImpl: deps.fetchImpl }),
    downloadUpdate: (input) => native.downloadUpdate(input),
    cancelDownload: () => native.cancelDownload(),
    deleteArtifact: (artifactId) => native.deleteArtifact(artifactId),
    verifyArtifact: (input) => native.verifyArtifact(input),
    getInstallPermissionState: () => native.getInstallPermissionState(),
    openInstallPermissionSettings: () => native.openInstallPermissionSettings(),
    installArtifact: (input) => native.installArtifact(input),
    addListener: (eventName, listener) => native.addListener(eventName, listener),
  };
}

export interface InstalledMobileUpdateHandle {
  readonly port: MobileUpdatePort;
  /** True when a native plugin backed the port (Android shell). */
  readonly available: boolean;
}

export interface InstallMobileUpdateOptions {
  /** Override the native bridge (tests); otherwise resolved from Capacitor. */
  readonly native?: NativeUpdateBridge;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly throttleMs?: number;
}

/** Build the mobile self-update port. Returns an inert port when the plugin is absent. */
export function createMobileUpdateService(
  options: InstallMobileUpdateOptions = {},
): InstalledMobileUpdateHandle {
  const native = options.native ?? resolveNativeUpdateBridgeFromCapacitor(getCapacitorGlobal());
  const bridge = createMobileUpdateBridge(native, { fetchImpl: options.fetchImpl });
  const port = createMobileUpdateController({
    bridge,
    storage: createStorage(),
    now: options.now,
    throttleMs: options.throttleMs,
  });
  return { port, available: bridge !== undefined };
}
