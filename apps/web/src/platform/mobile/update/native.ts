/**
 * Native download/install bridge for the MemoFlow Android self-update (#2004).
 *
 * The bundled Android shell no longer ships a bespoke Capacitor plugin: the
 * mechanical APK self-update steps (download, cancel, unknown-apps permission,
 * hand-off to the system installer) are delegated to the open-source
 * `cordova-plugin-apkupdater` plugin, which exposes the `window.ApkUpdater`
 * Cordova global. This module adapts that global to the same host-neutral
 * `NativeUpdateBridge` contract the controller consumed before, so the UI
 * state machine, throttling and text stay untouched.
 *
 * Release discovery / channel policy stay on the shared TS policy module — the
 * native side never touches GitHub metadata.
 *
 * SHA-256 trade-off: the plugin cannot verify a release SHA-256 digest (it only
 * reports the downloaded file's MD5 `checksum` and byte `size`, and the APK
 * lives in the app's private files dir that the WebView cannot read). This
 * bridge therefore verifies the downloaded artifact by **byte size** only via
 * `verifyArtifact`; the release SHA-256 is not enforced natively. This is
 * recorded in the PR description as a deliberate trade-off of the swap.
 *
 * Security boundaries:
 * - only `http(s)` GitHub release-download asset URLs are forwarded;
 * - artifact ids are opaque tokens minted here, never paths.
 */
import type { CapacitorGlobal } from '../capacitor';

export const MOBILE_UPDATE_PLUGIN_NAME = 'ApkUpdater';
export const MOBILE_UPDATE_PROGRESS_EVENT = 'downloadProgress';
export const MOBILE_UPDATE_INSTALL_RESULT_EVENT = 'installResult';

export interface NativeUpdateBridge {
  getAppVersion(): Promise<string | null>;
  downloadUpdate(input: {
    readonly version: string;
    readonly url: string;
    readonly sha256: string | null;
    readonly expectedSize: number;
    readonly fileName: string;
  }): Promise<{ readonly artifactId: string; readonly path?: string }>;
  cancelDownload(): Promise<void>;
  deleteArtifact(artifactId: string): Promise<void>;
  verifyArtifact(input: { readonly artifactId: string; readonly expectedSize: number }): Promise<{
    readonly verified: boolean;
    readonly actualSize?: number;
    readonly actualSha256?: string | null;
  }>;
  getInstallPermissionState(): Promise<{ readonly granted: boolean }>;
  openInstallPermissionSettings(): Promise<boolean>;
  installArtifact(input: { readonly artifactId: string }): Promise<void>;
  addListener(
    eventName: typeof MOBILE_UPDATE_PROGRESS_EVENT | typeof MOBILE_UPDATE_INSTALL_RESULT_EVENT,
    listener: (event: unknown) => void,
  ): Promise<{ remove(): Promise<void> | void }> | { remove(): Promise<void> | void };
}

interface ListenerHandle {
  remove(): Promise<void> | void;
}

/** A downloaded-update descriptor as returned by `ApkUpdater.download()`. */
interface ApkUpdaterUpdate {
  readonly name?: unknown;
  readonly path?: unknown;
  readonly size?: unknown;
  readonly checksum?: unknown;
}

interface ApkUpdaterProgress {
  readonly progress?: unknown;
  readonly bytes?: unknown;
  readonly bytesWritten?: unknown;
}

/**
 * The subset of the `window.ApkUpdater` Cordova global this bridge uses. Root /
 * device-owner silent-install entry points (`rootInstall`, `ownerInstall`,
 * `requestRootAccess`, `isDevice*`) are intentionally NOT surfaced to the UI.
 */
export interface ApkUpdaterGlobal {
  getInstalledVersion(): Promise<unknown>;
  download(
    updateUrl: string,
    config?: { onDownloadProgress?: (progress: ApkUpdaterProgress) => void },
    success?: unknown,
    failure?: unknown,
  ): Promise<unknown>;
  stop(): Promise<unknown>;
  getDownloadedUpdate(): Promise<unknown>;
  reset(): Promise<unknown>;
  canRequestPackageInstalls(): Promise<unknown>;
  openInstallSetting(): Promise<unknown>;
  install(): Promise<unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

class ApkUpdaterBridge implements NativeUpdateBridge {
  /** Opaque artifact token → the downloaded file descriptor from the plugin. */
  private readonly artifacts = new Map<string, { readonly size: number; readonly path?: string }>();
  private readonly progressListeners = new Set<(event: unknown) => void>();
  private readonly installResultListeners = new Set<(event: unknown) => void>();
  private sequence = 0;

  constructor(private readonly plugin: ApkUpdaterGlobal) {}

  async getAppVersion(): Promise<string | null> {
    const app = asRecord(await this.plugin.getInstalledVersion());
    const version = asRecord(app?.version);
    const name = version?.name;
    return typeof name === 'string' && name.length > 0 ? name : null;
  }

  async downloadUpdate(input: {
    readonly version: string;
    readonly url: string;
    readonly sha256: string | null;
    readonly expectedSize: number;
    readonly fileName: string;
  }): Promise<{ readonly artifactId: string; readonly path?: string }> {
    if (!isAllowedUpdateUrl(input.url)) {
      throw Object.assign(new Error('update url is not a GitHub release asset'), {
        code: 'download-failed',
      });
    }
    let raw: unknown;
    try {
      raw = await this.plugin.download(input.url, {
        onDownloadProgress: (progress) => this.emitProgress(progress),
      });
    } catch (error) {
      throw normalizePluginError(error, 'download-failed');
    }
    const update = asRecord(raw) as ApkUpdaterUpdate | null;
    const size = typeof update?.size === 'number' && update.size >= 0 ? update.size : 0;
    const path =
      typeof update?.path === 'string' && update.path.length > 0 ? update.path : undefined;
    this.sequence += 1;
    const artifactId = `apkupdater:${input.version}:${this.sequence}`;
    this.artifacts.set(artifactId, { size, path });
    return path ? { artifactId, path } : { artifactId };
  }

  private emitProgress(progress: ApkUpdaterProgress): void {
    const written = progress.bytesWritten;
    const total = progress.bytes;
    const event = {
      bytesDownloaded:
        typeof written === 'number'
          ? written
          : typeof progress.progress === 'number'
            ? progress.progress
            : 0,
      totalBytes: typeof total === 'number' ? total : 0,
    };
    for (const listener of [...this.progressListeners]) {
      try {
        listener(event);
      } catch {
        // Listener failures stay local to that listener.
      }
    }
  }

  async cancelDownload(): Promise<void> {
    // The plugin throws if no download is running; treat that as a no-op.
    try {
      await this.plugin.stop();
    } catch {
      // Nothing in flight — cancellation still clears local state upstream.
    }
  }

  async deleteArtifact(artifactId: string): Promise<void> {
    const known = this.artifacts.delete(artifactId);
    // The plugin keeps a single downloaded update; drop it from device storage
    // too so a cancelled/abandoned download cannot be installed by mistake.
    if (known) {
      try {
        await this.plugin.reset();
      } catch {
        // Best-effort cleanup of the plugin's update directory.
      }
    }
  }

  async verifyArtifact(input: {
    readonly artifactId: string;
    readonly expectedSize: number;
  }): Promise<{
    readonly verified: boolean;
    readonly actualSize?: number;
    readonly actualSha256?: string | null;
  }> {
    const artifact = this.artifacts.get(input.artifactId);
    if (!artifact) return { verified: false };
    const actualSize = artifact.size;
    const verified = input.expectedSize <= 0 || actualSize === input.expectedSize;
    // SHA-256 is unavailable from the plugin; actualSha256 is always null.
    return { verified, actualSize, actualSha256: null };
  }

  async getInstallPermissionState(): Promise<{ readonly granted: boolean }> {
    const granted = await this.plugin.canRequestPackageInstalls();
    // The plugin's www wrapper maps the native 1/0 to a boolean, but be lenient
    // about either shape.
    return { granted: granted === true || granted === 1 };
  }

  async openInstallPermissionSettings(): Promise<boolean> {
    const opened = await this.plugin.openInstallSetting();
    return opened === true || opened === 1;
  }

  async installArtifact(input: { readonly artifactId: string }): Promise<void> {
    if (!this.artifacts.has(input.artifactId)) {
      throw Object.assign(new Error('no downloaded package to install'), {
        code: 'install-unavailable',
      });
    }
    try {
      await this.plugin.install();
    } catch (error) {
      throw normalizePluginError(error, 'install-unavailable');
    }
  }

  addListener(
    eventName: typeof MOBILE_UPDATE_PROGRESS_EVENT | typeof MOBILE_UPDATE_INSTALL_RESULT_EVENT,
    listener: (event: unknown) => void,
  ): Promise<ListenerHandle> | ListenerHandle {
    const set =
      eventName === MOBILE_UPDATE_INSTALL_RESULT_EVENT
        ? this.installResultListeners
        : this.progressListeners;
    set.add(listener);
    return {
      remove: () => {
        set.delete(listener);
      },
    };
  }
}

/**
 * Map a plugin rejection (an `{ message, stack }` object thrown by Cordova
 * `exec`) onto the controller's classified failure shape. The controller keeps
 * the localized message for the `code` and never surfaces the raw native text.
 */
function normalizePluginError(error: unknown, fallbackCode: string): Error & { code: string } {
  const record = asRecord(error);
  const code = typeof record?.code === 'string' ? record.code : fallbackCode;
  return Object.assign(new Error(fallbackCode), { code });
}

/**
 * Only permit GitHub release-download hosts. The shared policy resolves asset
 * URLs from the GitHub API; a compromised feed must not make the plugin fetch an
 * arbitrary host. Accept `github.com`, `objects.githubusercontent.com` and the
 * `*.githubusercontent.com` release CDN.
 */
export function isAllowedUpdateUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'github.com' ||
    host.endsWith('.github.com') ||
    host === 'githubusercontent.com' ||
    host.endsWith('.githubusercontent.com')
  );
}

const REQUIRED_METHODS = [
  'getInstalledVersion',
  'download',
  'stop',
  'reset',
  'canRequestPackageInstalls',
  'openInstallSetting',
  'install',
] as const;

/**
 * Wrap the `window.ApkUpdater` Cordova global. Returns `undefined` when the
 * plugin is absent or lacks a required method, so plain web builds treat
 * updates as unavailable.
 */
export function createApkUpdaterBridge(
  plugin: ApkUpdaterGlobal | undefined,
): NativeUpdateBridge | undefined {
  if (!plugin) return undefined;
  for (const method of REQUIRED_METHODS) {
    if (typeof (plugin as unknown as Record<string, unknown>)[method] !== 'function') {
      return undefined;
    }
  }
  return new ApkUpdaterBridge(plugin);
}

/**
 * Resolve the plugin from the Cordova `window.ApkUpdater` global that
 * `cordova-plugin-apkupdater` clobbers. Capacitor injects Cordova plugin
 * clobbers onto `window` alongside `window.Capacitor`; the extra
 * `CapacitorGlobal` parameter keeps the call-site signature identical to the
 * previous Capacitor-plugin resolver.
 */
export function resolveNativeUpdateBridge(
  _capacitor: CapacitorGlobal | undefined,
  apkUpdater: ApkUpdaterGlobal | undefined = getApkUpdaterGlobal(),
): NativeUpdateBridge | undefined {
  return createApkUpdaterBridge(apkUpdater);
}

type CapacitorPlugins = Record<string, unknown> | undefined;

/**
 * Read the Cordova `window.ApkUpdater` global. The plugin's `plugin.xml`
 * `clobbers` it to `window.ApkUpdater`; some Capacitor versions also surface
 * Cordova plugins under `Capacitor.Plugins.ApkUpdater`, so fall back to that.
 */
export function getApkUpdaterGlobal(): ApkUpdaterGlobal | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  const fromWindow = (globalThis as { ApkUpdater?: ApkUpdaterGlobal }).ApkUpdater;
  if (fromWindow && typeof fromWindow.download === 'function') return fromWindow;
  const capacitor = (globalThis as { Capacitor?: CapacitorGlobal }).Capacitor;
  const plugins = capacitor?.Plugins as CapacitorPlugins;
  const fromPlugins = plugins?.[MOBILE_UPDATE_PLUGIN_NAME] as ApkUpdaterGlobal | undefined;
  if (fromPlugins && typeof fromPlugins.download === 'function') return fromPlugins;
  return undefined;
}
