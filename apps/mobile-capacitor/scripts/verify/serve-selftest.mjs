#!/usr/bin/env node
/**
 * Tiny static server for the #1688 self-test page verification and device verification.
 *
 *   node ./scripts/verify/serve-selftest.mjs <dir> [port] [--host <bind>] [--redirect-root] [--prefix <path>]
 *
 * Serves `<dir>` (default port 5174) with correct MIME types for `.js`/`.mjs`/`.wasm`.
 * `--redirect-root` makes `/` redirect to `/#/mobile-selftest` (the route the regular web app
 * uses) instead of serving `index.html` directly; used to check the HashRouter entry.
 * `--prefix /p/` serves `<dir>` under that path prefix instead of the site root (bundled mode
 * of the self-test APK: Capacitor serves the bundled `webDir` at `http://localhost/`, and
 * `CAPACITOR_SELFTEST_STATIC_URL=http://<lan-ip>:<port>/` points the WebView there).
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
const valueFlags = new Set(['--host', '--prefix']);
const positional = argv.filter(
  (arg, index) => !arg.startsWith('--') && !valueFlags.has(argv[index - 1] ?? ''),
);
function flagValue(name, fallback) {
  const index = argv.indexOf(name);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
}
const host = flagValue('--host', '127.0.0.1');
const dir = path.resolve(positional[0] ?? '.');
const port = Number(positional[1] ?? 5174);
const redirectRoot = flags.has('--redirect-root');
const prefix = flagValue('--prefix', '/');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.map': 'application/json',
  '.json': 'application/json',
};

const server = createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url ?? '/').split('?')[0]);
  if (prefix !== '/') {
    if (!urlPath.startsWith(prefix)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    urlPath = '/' + urlPath.slice(prefix.length);
  }
  if (redirectRoot && (urlPath === '/' || urlPath === '/index.html')) {
    res.writeHead(302, { location: '/#/mobile-selftest', 'cache-control': 'no-store' });
    res.end();
    return;
  }
  let filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
  if (!filePath.startsWith(dir)) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  if (existsSync(filePath) && statSync(filePath).isDirectory())
    filePath = path.join(filePath, 'index.html');
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  createReadStream(filePath).pipe(res);
});
server.listen(port, host, () => {
  console.log(
    `[serve-selftest] http://${host}:${port}/ -> ${dir}${redirectRoot ? ' (root redirects to /#/mobile-selftest)' : ''}`,
  );
});
