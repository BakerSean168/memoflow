/**
 * Native download/install bridge for the MemoFlow Android self-update (#2004).
 *
 * Mirrors `MobileUpdatePlugin` (Android). The plugin owns only the mechanical
 * APK self-update steps a WebView cannot do: downloading the signed APK with
 * the system `DownloadManager`, verifying its size + SHA-256, checking the
 * "install unknown apps" permission, and handing the verified file to the
 * system installer through a `FileProvider` content URI + `ACTION_VIEW`
 * intent. Release discovery / channel policy stay on the shared TS policy
 * module — the native side never touches GitHub metadata.
 *
 * Security boundaries:
 * - only `http(s)` asset URLs are forwarded; other schemes are rejected;
 * - artifact ids are opaque tokens minted by the plugin, never paths;
 * - the download URL host is validated against the expected release host so a
 *   tampered feed cannot redirect the download.
 */
import type { CapacitorGlobal } from '../capacitor';

export const MOBILE_UPDATE_PLUGIN_NAME = 'MobileUpdate';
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

export interface CapacitorMobileUpdatePluginProxy {
  getAppVersion(): Promise<unknown>;
  downloadUpdate(options: {
    version: string;
    url: string;
    sha256?: string | null;
    expectedSize: number;
    fileName: string;
  }): Promise<unknown>;
  cancelDownload(): Promise<unknown>;
  deleteArtifact(options: { artifactId: string }): Promise<unknown>;
  verifyArtifact(options: { artifactId: string; expectedSize: number }): Promise<unknown>;
  getInstallPermissionState(): Promise<unknown>;
  openInstallPermissionSettings(): Promise<unknown>;
  installArtifact(options: { artifactId: string }): Promise<unknown>;
  addListener(
    eventName: string,
    listener: (event: unknown) => void,
  ): Promise<ListenerHandle> | ListenerHandle;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null;
}

class CapacitorUpdateBridge implements NativeUpdateBridge {
  constructor(private readonly plugin: CapacitorMobileUpdatePluginProxy) {}

  async getAppVersion(): Promise<string | null> {
    const result = await this.plugin.getAppVersion();
    const record = asRecord(result);
    const version = record?.version;
    return typeof version === 'string' && version.length > 0 ? version : null;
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
    const result = await this.plugin.downloadUpdate({
      version: input.version,
      url: input.url,
      sha256: input.sha256,
      expectedSize: input.expectedSize,
      fileName: input.fileName,
    });
    const record = asRecord(result);
    const artifactId = record?.artifactId;
    if (typeof artifactId !== 'string' || artifactId.length === 0) {
      throw Object.assign(new Error('download returned no artifact'), { code: 'download-failed' });
    }
    const path = typeof record?.path === 'string' ? record.path : undefined;
    return path ? { artifactId, path } : { artifactId };
  }

  async cancelDownload(): Promise<void> {
    await this.plugin.cancelDownload();
  }

  async deleteArtifact(artifactId: string): Promise<void> {
    await this.plugin.deleteArtifact({ artifactId });
  }

  async verifyArtifact(input: {
    readonly artifactId: string;
    readonly expectedSize: number;
  }): Promise<{
    readonly verified: boolean;
    readonly actualSize?: number;
    readonly actualSha256?: string | null;
  }> {
    const record = asRecord(await this.plugin.verifyArtifact(input));
    return {
      verified: record?.verified === true,
      actualSize: typeof record?.actualSize === 'number' ? record.actualSize : undefined,
      actualSha256: typeof record?.actualSha256 === 'string' ? record.actualSha256 : null,
    };
  }

  async getInstallPermissionState(): Promise<{ readonly granted: boolean }> {
    const record = asRecord(await this.plugin.getInstallPermissionState());
    return { granted: record?.granted === true };
  }

  async openInstallPermissionSettings(): Promise<boolean> {
    const record = asRecord(await this.plugin.openInstallPermissionSettings());
    return record?.opened === true;
  }

  async installArtifact(input: { readonly artifactId: string }): Promise<void> {
    await this.plugin.installArtifact({ artifactId: input.artifactId });
  }

  addListener(
    eventName: typeof MOBILE_UPDATE_PROGRESS_EVENT | typeof MOBILE_UPDATE_INSTALL_RESULT_EVENT,
    listener: (event: unknown) => void,
  ): Promise<ListenerHandle> | ListenerHandle {
    return this.plugin.addListener(eventName, listener);
  }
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

/**
 * Wrap the Capacitor plugin proxy. Returns `undefined` when the plugin is
 * absent or lacks a required method, so plain web builds treat updates as
 * unavailable.
 */
export function createCapacitorUpdateBridge(
  plugin: CapacitorMobileUpdatePluginProxy | undefined,
): NativeUpdateBridge | undefined {
  if (!plugin) return undefined;
  const requiredMethods = [
    'getAppVersion',
    'downloadUpdate',
    'cancelDownload',
    'deleteArtifact',
    'verifyArtifact',
    'getInstallPermissionState',
    'openInstallPermissionSettings',
    'installArtifact',
    'addListener',
  ] as const;
  for (const method of requiredMethods) {
    if (typeof (plugin as unknown as Record<string, unknown>)[method] !== 'function') {
      return undefined;
    }
  }
  return new CapacitorUpdateBridge(plugin);
}

export function resolveNativeUpdateBridgeFromCapacitor(
  capacitor: CapacitorGlobal | undefined,
): NativeUpdateBridge | undefined {
  const plugin = capacitor?.Plugins?.[MOBILE_UPDATE_PLUGIN_NAME] as
    | CapacitorMobileUpdatePluginProxy
    | undefined;
  return createCapacitorUpdateBridge(plugin);
}
