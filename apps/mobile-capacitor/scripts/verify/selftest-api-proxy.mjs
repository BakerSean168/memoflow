#!/usr/bin/env node
/**
 * Self-test-only HTTP proxy for the bundled Android login-evidence lane (#1688).
 *
 * Listens on the app's configured backend origin (default 127.0.0.1:3000) and
 * forwards everything to the throwaway e2e backend (default 127.0.0.1:3002),
 * EXCEPT that it answers CORS preflight (OPTIONS) itself with a minimal,
 * explicit allowlist. The emulator's WebView (Chromium 83) rejects the standard
 * backend preflight response for an unexplained reason; the throwaway lane only
 * needs to prove the app's own flows, never a production CORS policy.
 *
 * It also logs every request (method, path, Origin, preflight request headers)
 * so a failed self-test leaves useful evidence in api-proxy.log.
 *
 *   node ./apps/mobile-capacitor/scripts/verify/selftest-api-proxy.mjs [port] [upstreamPort]
 */
import { createServer } from 'node:http';

const argv = process.argv.slice(2);
const port = Number(argv[0] ?? 3000);
const upstreamPort = Number(argv[1] ?? 3002);
const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

const ALLOWED_HEADERS =
  'content-type,accept,accept-language,authorization,x-memoflow-expected-identity,' +
  'x-skip-auth,cache-control,x-request-id,mcp-protocol-version,mcp-method,mcp-name,' +
  'traceparent,tracestate';

function log(message) {
  console.log(`[api-proxy] ${message}`);
}

function normalizeHeaderValue(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map((part) => String(part)).join(',');
  return String(value);
}

const server = createServer(async (request, response) => {
  const url = String(request.url ?? '/');
  const method = String(request.method ?? 'GET').toUpperCase();
  const headers = request.headers ?? {};
  const origin = normalizeHeaderValue(headers.origin);
  const requestedMethod = normalizeHeaderValue(headers['access-control-request-method']);
  const requestedHeaders = normalizeHeaderValue(headers['access-control-request-headers']);
  const contentTypes = normalizeHeaderValue(headers['content-type']);

  if (method === 'OPTIONS') {
    log(
      `OPTIONS ${url} origin="${origin}" reqMethod="${requestedMethod}" reqHeaders="${requestedHeaders}" ct="${contentTypes}"`,
    );
    const allowHeaders = (requestedHeaders ? requestedHeaders + ',' : '') + ALLOWED_HEADERS;
    response.writeHead(204, {
      'Access-Control-Allow-Origin': origin || 'http://localhost',
      Vary: 'Origin',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': allowHeaders,
      'Access-Control-Max-Age': '600',
      'Access-Control-Expose-Headers': 'X-Request-Id',
      'Content-Length': '0',
    });
    response.end();
    return;
  }

  log(
    `${method} ${url} origin="${origin}" ct="${contentTypes}" auth="${normalizeHeaderValue(headers.authorization).slice(0, 12)}"`,
  );

  try {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : null;

    const upHeaders = {};
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (
        [
          'host',
          'content-length',
          'connection',
          'keep-alive',
          'accept-encoding',
          'transfer-encoding',
        ].includes(lower)
      ) {
        continue;
      }
      upHeaders[key] = normalizeHeaderValue(headers[key]);
    }

    const upResponse = await fetch(`${upstreamOrigin}${url}`, {
      method,
      headers: upHeaders,
      body: body !== null && method !== 'GET' && method !== 'HEAD' ? body : undefined,
    });

    const responseHeaders = {};
    upResponse.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      // Drop upstream CORS/CSP/transport headers: the WebView rejects a response
      // carrying TWO Access-Control-Allow-Origin values (upstream's `*` plus our
      // echoed origin), which surfaces as `TypeError: Failed to fetch`. We set a
      // single, explicit allow-origin below.
      if (
        lower.startsWith('access-control-') ||
        [
          'content-encoding',
          'content-length',
          'transfer-encoding',
          'connection',
          'keep-alive',
          'vary',
          'content-security-policy',
          'content-security-policy-report-only',
        ].includes(lower)
      ) {
        return;
      }
      responseHeaders[key] = value;
    });
    responseHeaders['Access-Control-Allow-Origin'] = origin || 'http://localhost';
    responseHeaders['Access-Control-Allow-Credentials'] = 'true';
    responseHeaders['Access-Control-Expose-Headers'] = 'X-Request-Id';
    responseHeaders['Vary'] = 'Origin';

    const responseBody = await upResponse.bytes();
    log(`-> ${upResponse.status} ${url} bytes=${responseBody?.length ?? 0}`);
    response.writeHead(upResponse.status, responseHeaders);
    response.end(responseBody);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`-> ERROR ${method} ${url}: ${message}`);
    response.writeHead(502, {
      'content-type': 'application/json',
      'Access-Control-Allow-Origin': origin || 'http://localhost',
    });
    response.end(JSON.stringify({ ok: false, error: { code: 'UPSTREAM_UNAVAILABLE', message } }));
  }
});

server.listen(port, '127.0.0.1', () => {
  log(`listening on http://127.0.0.1:${port} -> ${upstreamOrigin}`);
});
