import { net, protocol, type Session } from 'electron';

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

/** Path prefixes the T3 client requests directly from the backend, never the scheme. */
const BACKEND_PATH_PREFIXES = ['/api', '/oauth', '/.well-known', '/ws', '/mcp', '/assets'];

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
