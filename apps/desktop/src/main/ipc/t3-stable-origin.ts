import { net, protocol, safeStorage, type Session } from 'electron';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { publishAtomicFile } from '../profile/profile-durable-file';

/**
 * Stable frontend origin for the built-in T3 page (#1984).
 *
 * The embedded T3 client stores its DPoP signing keys (and other client state)
 * in IndexedDB, which is scoped to the page origin. Loading the page from
 * `http://127.0.0.1:<dynamic-port>` therefore loses that identity whenever the
 * backend picks a new port: the remote environment's stored credential can no
 * longer be re-signed and its renewal fails with `invalid_credential`.
 *
 * Upstream T3 serves its desktop client from a fixed `t3code://app/` scheme.
 * MemoFlow uses its own stable scheme here so the page origin never changes
 * while the backend port stays free to move. Only the static document and its
 * assets are served through this scheme; the T3 client talks to the real
 * backend (bearer-authenticated, cross-origin) using the desktop bootstrap the
 * preload exposes, so the session cookie and trusted-origin rules are untouched.
 */
export const T3_STABLE_SCHEME = 'memoflow-t3';
export const T3_STABLE_HOST = 'app';
export const T3_STABLE_ORIGIN = `${T3_STABLE_SCHEME}://${T3_STABLE_HOST}`;
export const T3_STABLE_URL = `${T3_STABLE_ORIGIN}/`;

/**
 * Path prefixes the T3 client requests directly from the backend, never the scheme.
 * `/assets` is deliberately absent: that is the built frontend's own Vite output
 * (entry JS, dynamic chunks, CSS, fonts) and must be served by the scheme; the
 * backend's asset routes live under `/api/assets`.
 */
const BACKEND_PATH_PREFIXES = ['/api', '/oauth', '/.well-known', '/ws', '/mcp'];

/** True for a URL served by the stable scheme (document + app routes). */
export function isStableOriginUrl(url: string): boolean {
  const target = URL.parse(url);
  return target?.protocol === `${T3_STABLE_SCHEME}:` && target.host === T3_STABLE_HOST;
}

/**
 * Must run before `app.ready`: a standard, secure, fetch-capable scheme so the
 * SPA resolves relative URLs, uses IndexedDB, and loads ES modules.
 */
export function registerT3StableSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: T3_STABLE_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);
}

/** Map a stable-scheme URL to the equivalent backend URL it proxies. */
export function backendUrlForStableUrl(url: string, httpBaseUrl: string): string | null {
  const target = URL.parse(url);
  if (!target || target.protocol !== `${T3_STABLE_SCHEME}:` || target.host !== T3_STABLE_HOST)
    return null;
  const pathname = target.pathname === '' ? '/' : target.pathname;
  // Backend API/WS paths are reached directly by the client; the scheme only
  // serves the document and static assets. Reject them so a proxied request can
  // never smuggle an authenticated call through the unauthenticated scheme.
  if (BACKEND_PATH_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/')))
    return null;
  return httpBaseUrl + pathname + target.search;
}

export interface T3StableOriginHost {
  /** Current backend loopback origin for the Profile that owns this session. */
  httpBaseUrl(): string;
}

/**
 * Bind the stable scheme on one Profile partition. The handler proxies GET/HEAD
 * to the backend's static routes (with SPA fallback) so the page and its assets
 * load from a fixed origin. It never forwards credentials or API traffic.
 */
export function bindT3StableOrigin(session: Session, host: T3StableOriginHost): () => void {
  const target = session.protocol;
  const handler = async (request: Request): Promise<Response> => {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return new Response(null, { status: 405 });
    const backend = backendUrlForStableUrl(request.url, host.httpBaseUrl());
    if (!backend) return new Response(null, { status: 404 });
    try {
      const response = await net.fetch(backend, {
        method: request.method,
        headers: { accept: request.headers.get('accept') ?? '*/*' },
        // Static assets are public; never attach the partition's cookies.
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      });
      const headers = new Headers(response.headers);
      // The scheme serves the SPA shell; drop the backend's anti-framing headers
      // so the document renders inside the native view.
      headers.delete('content-security-policy');
      headers.delete('x-frame-options');
      return new Response(request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  };
  try {
    target.unhandle(T3_STABLE_SCHEME);
  } catch {
    // Nothing was bound yet.
  }
  target.handle(T3_STABLE_SCHEME, handler);
  return () => {
    try {
      target.unhandle(T3_STABLE_SCHEME);
    } catch {
      // Already unbound.
    }
  };
}

/**
 * One-time notice returned with the T3 view result when the Profile predates
 * the stable frontend origin (#1984). The page now runs on `memoflow-t3://app`,
 * so a DPoP private key that lived in the old loopback origin's IndexedDB
 * (non-extractable, so it cannot be moved) is replaced by a new one at the new
 * origin: the encrypted catalog (`t3-catalog.enc`) is unchanged and the local
 * backend is unaffected, but every remote environment has to be paired once
 * more.
 */
export interface T3StableViewNotice {
  code: 'T3_ORIGIN_REPAIRED';
}

/** Marker recorded per T3 partition with the frontend origin that owns its client state. */
export interface T3OriginMarker {
  origin: string;
}

const ORIGIN_MARKER_FILE = 't3-frontend-origin.json';
const CATALOG_FILE = 't3-catalog.enc';
const MAX_CATALOG_BYTES = 4 * 1024 * 1024 * 2;

function markerFile(root: string) {
  return path.join(root, ORIGIN_MARKER_FILE);
}

/**
 * True when the partition already holds Chromium state from an older build.
 * Those builds served the page from the loopback HTTP origin, so a missing
 * marker on a populated partition is exactly the pre-stable-origin Profile.
 */
async function hasPartitionState(root: string): Promise<boolean> {
  const files = await readdir(root).catch(() => [] as string[]);
  if (files.some((name) => /^leveldb$/i.test(name) || /^cookies/i.test(name))) return true;
  if (!files.some((name) => /^indexeddb$/i.test(name))) return false;
  const entries = await readdir(path.join(root, 'IndexedDB')).catch(() => [] as string[]);
  return entries.length > 0;
}

/** The encrypted catalog is origin-independent; only a readable one means a profile worth keeping. */
async function hasStoredCatalog(root: string): Promise<boolean> {
  try {
    const data = await readFile(path.join(root, CATALOG_FILE));
    if (data.byteLength === 0 || data.byteLength > MAX_CATALOG_BYTES) return false;
    await safeStorage.decryptStringAsync(data);
    return true;
  } catch {
    return false;
  }
}

/** Partitions already diagnosed in this process; a page recreated inside a view keeps the pending notice. */
const diagnosed = new Set<string>();

export interface T3OriginRepair {
  /** Present only on the first view of a partition upgraded from the old HTTP origin. */
  notice?: T3StableViewNotice;
  /** Write the marker for this partition's current origin (idempotent). */
  commit(): Promise<void>;
}

function writeOriginMarker(root: string) {
  return publishAtomicFile({
    filename: markerFile(root),
    data: JSON.stringify({ origin: T3_STABLE_ORIGIN } satisfies T3OriginMarker) + '\n',
    directoryMode: 0o700,
    fileMode: 0o600,
  }).catch(() => undefined);
}

/**
 * Detect and repair the frontend-origin record for one T3 partition (#1984).
 *
 * The catalog is origin-independent, so it survives the move; only the DPoP
 * key in IndexedDB is lost. An existing catalog is therefore never deleted or
 * rewritten here, and the notice tells the page to guide a fresh pairing
 * instead of silently failing. Returns `null` until the partition's storage
 * path is known.
 */
export async function reviewT3Origin(
  storagePath: string | undefined,
): Promise<T3OriginRepair | null> {
  if (!storagePath) return null;
  const commit = async () => {
    await writeOriginMarker(storagePath);
  };
  try {
    const marker = JSON.parse(
      await readFile(markerFile(storagePath), 'utf8'),
    ) as Partial<T3OriginMarker>;
    if (marker.origin === T3_STABLE_ORIGIN) return { commit };
  } catch {
    // No marker yet (or unreadable): inspect what the partition holds.
  }
  const migrated = await hasPartitionState(storagePath);
  if (!migrated) return { commit };
  const catalog = await hasStoredCatalog(storagePath);
  if (!catalog) return { commit };
  // The first page created on a pre-stable-origin partition now diagnoses the
  // upgrade; it may be recreated within the same view, so the notice stays
  // until a successful reply consumes it.
  if (diagnosed.has(storagePath)) return { commit };
  diagnosed.add(storagePath);
  return { notice: { code: 'T3_ORIGIN_REPAIRED' }, commit };
}
