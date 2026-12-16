import { promises as fs } from 'node:fs';
import { dirname, extname, resolve, sep } from 'node:path';
import {
  PLUGIN_UI_ENTRY,
  PLUGIN_UI_SCHEME,
  pluginUiEntryPath,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';

export interface PluginUiResourceRequest {
  readonly url: string;
  readonly method: string;
}

export interface PluginUiResourceResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | null;
}

export interface PluginUiResourceHandlerDeps {
  readonly registry: Pick<PluginRegistry, 'installations'>;
  readonly codeRoot: string;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

/**
 * A sandboxed document cannot be trusted to ask for anything but its own static
 * assets: no external network, no inline script, no frames, no forms. Permissions are
 * denied by default and the document may not navigate the host. The source is
 * the concrete scheme origin because `sandbox` gives the frame an opaque origin,
 * where CSP `'self'` would not match.
 */
const pluginUiCsp = (
  pluginId: string,
  version: string,
  manifest: PluginManifest,
  uiEntry: string,
) => {
  const origin = `${PLUGIN_UI_SCHEME}://${pluginId}`;
  const uiPrefix = manifestUiDirectory(uiEntry);
  const localAssets = `${origin}/${encodeURIComponent(version)}/${uiPrefix}`;
  // Compressed GLB meshes use a local WebAssembly decoder. No JS eval is enabled.
  const hasMeshAssets = manifest.artifacts.some((artifact) => {
    const path = pluginUiEntryPath(artifact);
    return path.startsWith(uiPrefix) && path.endsWith('.glb');
  });
  return [
    "default-src 'none'",
    `script-src ${origin}${hasMeshAssets ? " 'wasm-unsafe-eval'" : ''}`,
    `style-src ${origin} 'unsafe-inline'`,
    `img-src ${origin} data:`,
    `font-src ${origin} data:`,
    `media-src ${origin}`,
    `connect-src ${localAssets}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
};

const PLUGIN_UI_PERMISSIONS_POLICY = [
  'accelerometer=()',
  'camera=()',
  'clipboard-read=()',
  'clipboard-write=()',
  'display-capture=()',
  'fullscreen=()',
  'geolocation=()',
  'hid=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'serial=()',
  'usb=()',
].join(', ');

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': "default-src 'none'; script-src 'none'; frame-src 'none'",
  'permissions-policy': PLUGIN_UI_PERMISSIONS_POLICY,
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

const within = (root: string, target: string) => {
  const base = resolve(root);
  const path = resolve(target);
  return path === base || path.startsWith(base + sep);
};

const failure = (
  status: number,
  code: string,
  headers: Record<string, string> = {},
): PluginUiResourceResponse => ({
  status,
  headers: {
    ...BASE_HEADERS,
    'content-type': 'text/plain; charset=utf-8',
    ...headers,
    'x-memoflow-plugin-error': code,
  },
  body: null,
});

interface ParsedPluginUiUrl {
  readonly pluginId: string;
  readonly version: string;
  readonly segments: readonly string[];
}

/** Parses `memoflow-plugin://<pluginId>/<version>/<path>` without trusting any segment. */
export function parsePluginUiUrl(url: string): ParsedPluginUiUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${PLUGIN_UI_SCHEME}:`) return null;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.port) return null;
  const raw = parsed.pathname.split('/').filter((segment) => segment.length > 0);
  if (raw.length === 0 || raw.length > 32) return null;
  const segments: string[] = [];
  for (const segment of raw) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0') ||
      decoded.length > 200
    )
      return null;
    segments.push(decoded);
  }
  const [version, ...rest] = segments;
  if (!version) return null;
  return { pluginId: parsed.hostname, version, segments: rest };
}

/** `memoflow-plugin://<id>/<version>/<entry>` for the iframe src. */
export function pluginUiResourceUrl(
  pluginId: string,
  version: string,
  entry: string = PLUGIN_UI_ENTRY,
): string {
  const path = pluginUiEntryPath(entry)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${PLUGIN_UI_SCHEME}://${pluginId}/${encodeURIComponent(version)}/${path}`;
}

function verifiedInstallation(
  deps: PluginUiResourceHandlerDeps,
  pluginId: string,
  version: string,
): { installation: PluginInstallation } | { failure: PluginUiResourceResponse } {
  const installation = deps.registry.installations.get(pluginId);
  if (!installation || installation.manifest.id !== pluginId)
    return { failure: failure(404, 'NOT_INSTALLED') };
  if (installation.manifest.version !== version)
    return { failure: failure(404, 'VERSION_MISMATCH') };
  if (installation.state !== 'enabled' && installation.state !== 'enabling')
    return { failure: failure(403, 'PLUGIN_NOT_ENABLED') };
  // The installer publishes exactly <codeRoot>/<id>/<version>; anything else is
  // a poisoned installation row and must never be served.
  if (resolve(installation.codeDirectory) !== resolve(deps.codeRoot, pluginId, version))
    return { failure: failure(403, 'INVALID_INSTALLATION') };
  return { installation };
}

function manifestUiDirectory(entry: string): string {
  const path = pluginUiEntryPath(entry);
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
}

function manifestUiEntry(manifest: PluginManifest): string | undefined {
  return manifest.ui ? pluginUiEntryPath(manifest.ui.entry) : undefined;
}

/**
 * Read-only static server for verified plugin code. Serves no plugin execution,
 * no directory listings, no symlink escapes and no unverified versions.
 */
export function createPluginUiResourceHandler(deps: PluginUiResourceHandlerDeps) {
  return async function handle(
    request: PluginUiResourceRequest,
  ): Promise<PluginUiResourceResponse> {
    if (request.method !== 'GET') return failure(405, 'METHOD_NOT_ALLOWED');
    const parsed = parsePluginUiUrl(request.url);
    if (!parsed) return failure(400, 'INVALID_REQUEST');
    const verified = verifiedInstallation(deps, parsed.pluginId, parsed.version);
    if ('failure' in verified) return verified.failure;
    const { installation } = verified;
    const uiEntry = manifestUiEntry(installation.manifest);
    if (!uiEntry) return failure(404, 'UI_UNAVAILABLE');
    let codeRoot: string;
    let codeDirectory: string;
    try {
      codeRoot = await fs.realpath(deps.codeRoot);
      codeDirectory = await fs.realpath(installation.codeDirectory);
    } catch {
      return failure(404, 'NOT_INSTALLED');
    }
    if (!within(codeRoot, codeDirectory)) return failure(404, 'NOT_INSTALLED');
    const relative = parsed.segments.length ? parsed.segments.join('/') : uiEntry;
    let target: string;
    try {
      target = await fs.realpath(resolve(codeDirectory, relative));
    } catch {
      return failure(404, 'NOT_FOUND');
    }
    if (!within(codeDirectory, target)) return failure(404, 'NOT_FOUND');
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(target);
    } catch {
      return failure(404, 'NOT_FOUND');
    }
    if (!stat.isFile()) return failure(404, 'NOT_FOUND');
    let body: Buffer;
    try {
      body = await fs.readFile(target);
    } catch {
      return failure(500, 'INTERNAL');
    }
    // ES modules, modulepreloads, and fonts in an opaque-origin iframe
    // are CORS requests even when they belong to the same plugin. Expose only
    // declared static UI artifacts, never private profile/plugin data or failures.
    const uiRoot = resolve(codeDirectory, dirname(uiEntry));
    const isUiArtifact =
      within(uiRoot, target) &&
      installation.manifest.artifacts.some((artifact) => pluginUiEntryPath(artifact) === relative);
    return {
      status: 200,
      headers: {
        ...BASE_HEADERS,
        ...(isUiArtifact ? { 'access-control-allow-origin': 'null' } : {}),
        'content-security-policy': pluginUiCsp(
          parsed.pluginId,
          parsed.version,
          installation.manifest,
          uiEntry,
        ),
        'content-type': MIME_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
        'content-length': String(body.byteLength),
      },
      body,
    };
  };
}
