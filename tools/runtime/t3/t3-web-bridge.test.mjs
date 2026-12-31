import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { referencePlugin } from './reference-overlay.mjs';
import { t3WebBridge } from './t3-web-bridge.mjs';

const web = path.resolve(import.meta.dirname, '../../../vendor/t3code/apps/web');
test('the stable T3 frontend origin stays in sync with the desktop scheme', () => {
  const desktop = readFileSync(
    path.resolve(import.meta.dirname, '../../../apps/desktop/src/main/ipc/t3-stable-origin.ts'),
    'utf8',
  );
  const hostSource = readFileSync(path.resolve(import.meta.dirname, 'host.mjs'), 'utf8');
  const scheme = desktop.match(/T3_STABLE_SCHEME = '([^']+)'/)?.[1];
  const host = desktop.match(/T3_STABLE_HOST = '([^']+)'/)?.[1];
  assert.equal(scheme, 'memoflow-t3');
  assert.equal(host, 'app');
  assert.match(
    desktop,
    /export const T3_STABLE_ORIGIN = `\$\{T3_STABLE_SCHEME\}:\/\/\$\{T3_STABLE_HOST\}`/,
  );
  // host.mjs cannot import the desktop TS module; it mirrors the constant and
  // passes exactly that origin as the backend's allowed frontend origin.
  assert.match(hostSource, /export const T3_STABLE_ORIGIN = 'memoflow-t3:\/\/app';/);
  assert.match(hostSource, /T3CODE_DEV_ALLOWED_ORIGINS: T3_STABLE_ORIGIN,/);
  assert.equal(`${scheme}://${host}`, 'memoflow-t3://app');
});

test('bridge does not patch unrelated files and rejects incompatible upstream edits', () => {
  const plugin = t3WebBridge(web, () => 'source');
  const id = (file) => path.join(web, 'src', file).replaceAll('\\', '/');
  assert.equal(plugin.load(id('env.ts')), undefined);
  assert.throws(() => plugin.load(id('localApi.ts')), /bridge drift/);
});

test(
  'pinned T3 call sites opt in individually, compose with references, and preserve Web detection',
  { skip: !existsSync(path.join(web, 'src/env.ts')) },
  async () => {
    const references = referencePlugin(web);
    const plugin = t3WebBridge(web, (id) => references.load(id) ?? readFileSync(id, 'utf8'));
    function load(file) {
      const id = path.join(web, 'src', file).replaceAll('\\', '/');
      const result = plugin.load(id);
      const windowsResult = t3WebBridge(web, (target) =>
        (references.load(target) ?? readFileSync(target, 'utf8')).replaceAll('\n', '\r\n'),
      ).load(id.replaceAll('/', '\\'));
      assert.equal(windowsResult, result);
      return result;
    }
    assert.equal(load('env.ts'), undefined);
    for (const file of [
      'localApi.ts',
      'connection/storage.ts',
      'connection/platform.ts',
      'environments/primary/auth.ts',
      'components/CommandPalette.tsx',
      'components/chat/ChatComposer.tsx',
      'components/settings/ProjectSettingsPanel.tsx',
      'components/settings/ThemeImportDialog.tsx',
      'threadNotifications.ts',
      'useNativeFileDrag.ts',
    ])
      assert.match(load(file), /window\.memoFlowT3/);
    assert.match(load('environments/primary/auth.ts'), /memoFlowT3\.refreshSession/);
    assert.match(load('components/chat/ChatComposer.tsx'), /window\.memoFlowReferences/);
  },
);

/** The transformed upstream source exactly as the renderer would receive it. */
function transform(plugin, file) {
  const id = path.join(web, 'src', file).replaceAll('\\', '/');
  const source = plugin.load(id);
  assert.ok(source, 'no transformed output for ' + file);
  return source;
}

/**
 * Extract one top-level `function name(...) { ... }` from the transformed
 * module and strip its TypeScript annotations with esbuild, so the test runs
 * the same text the renderer would.
 */
function functionSource(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  let depth = 0;
  let opened = false;
  let end = -1;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (char === '{') {
      opened = true;
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(opened && end >= 0, 'unterminated function ' + name);
  const result = transformSync(source.slice(start, end + 1), {
    loader: 'ts',
    format: 'esm',
    target: 'es2022',
    legalComments: 'none',
  });
  return result.code;
}

function runBody(body, window, extras = {}) {
  const names = ['window', ...Object.keys(extras)];
  return new Function(...names, body)(window, ...Object.values(extras));
}

test(
  'primary bootstrap, topology and bearer call sites use memoFlowT3 when desktopBridge is absent',
  { skip: !existsSync(path.join(web, 'src/env.ts')) },
  async () => {
    const references = referencePlugin(web);
    const plugin = t3WebBridge(web, (id) => references.load(id) ?? readFileSync(id, 'utf8'));

    const memoFlowT3 = {
      getLocalEnvironmentBootstraps: () => [
        {
          id: 'primary',
          label: 'Local',
          httpBaseUrl: 'http://127.0.0.1:4002',
          wsBaseUrl: 'ws://127.0.0.1:4002',
        },
      ],
      getLocalEnvironmentBearerToken: async () => 'minted-token',
      refreshSession: async () => true,
    };
    // The page is served from memoflow-t3://app; no desktopBridge global exists.
    const page = {
      desktopBridge: undefined,
      memoFlowT3,
      location: {
        href: 'memoflow-t3://app/',
        origin: 'memoflow-t3://app',
        protocol: 'memoflow-t3:',
      },
      PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary',
    };
    const browser = {
      desktopBridge: undefined,
      memoFlowT3: undefined,
      location: {
        href: 'https://app.t3.codes/',
        origin: 'https://app.t3.codes',
        protocol: 'https:',
      },
      PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary',
    };

    // target.ts:88 — the primary bootstrap list comes from memoFlowT3.
    const targetBody =
      functionSource(
        transform(plugin, 'environments/primary/target.ts'),
        'getDesktopLocalEnvironmentBootstrap',
      ) + '\nreturn getDesktopLocalEnvironmentBootstrap();';
    assert.match(targetBody, /window\.memoFlowT3 \?\? window\.desktopBridge/);
    const bootstrap = runBody(targetBody, page, {
      PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary',
    });
    assert.deepEqual(bootstrap, {
      id: 'primary',
      label: 'Local',
      httpBaseUrl: 'http://127.0.0.1:4002',
      wsBaseUrl: 'ws://127.0.0.1:4002',
    });
    assert.equal(runBody(targetBody, browser, { PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary' }), null);
    // With no bridge at all (plain browser), the page origin is used unchanged.
    assert.match(
      transform(plugin, 'environments/primary/target.ts'),
      /normalizeBaseUrl\(\s*desktopBootstrap\.httpBaseUrl/,
    );

    // desktopLocal.ts:87 — the topology reader resolves the primary bootstrap
    // from the same global. createDesktopBootstrapsReader only receives the
    // resolver, so the reader itself is given the transformed resolver and the
    // bridge is checked against the preload's memoFlowT3 shape.
    const desktopLocal = transform(plugin, 'connection/desktopLocal.ts');
    const resolver = desktopLocal.match(/createDesktopBootstrapsReader\(([^\n]+)\);/)?.[1];
    assert.equal(resolver, '() => (window.memoFlowT3 ?? window.desktopBridge)');
    const resolveBridge = runBody('return (' + resolver + ')();', page);
    assert.equal(resolveBridge, page.memoFlowT3);
    const browserResolve = runBody('return (' + resolver + ')();', browser);
    assert.equal(browserResolve, undefined);
    const read = runBody(
      functionSource(desktopLocal, 'createDesktopBootstrapsReader') +
        '\nreturn createDesktopBootstrapsReader(resolveBridge).readResult();',
      page,
      {
        PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary',
        resolveBridge: () => resolveBridge,
      },
    );
    assert.equal(read._tag, 'Success');
    assert.deepEqual(read.primary, {
      id: 'primary',
      label: 'Local',
      httpBaseUrl: 'http://127.0.0.1:4002',
      wsBaseUrl: 'ws://127.0.0.1:4002',
    });
    assert.deepEqual(read.secondaries, []);
    // A browser has neither bridge: the reader reports an empty topology.
    const browserRead = runBody(
      functionSource(desktopLocal, 'createDesktopBootstrapsReader') +
        '\nreturn createDesktopBootstrapsReader(resolveBridge).readResult();',
      browser,
      {
        PRIMARY_LOCAL_ENVIRONMENT_ID: 'primary',
        resolveBridge: () => browserResolve,
      },
    );
    assert.deepEqual(browserRead, {
      _tag: 'Success',
      primary: null,
      secondaries: [],
    });

    // desktopAuth.ts:7 — the bearer promise is minted through memoFlowT3.
    const desktopAuth = transform(plugin, 'environments/primary/desktopAuth.ts');
    assert.match(desktopAuth, /const bridge = \(window\.memoFlowT3 \?\? window\.desktopBridge\);/);
    // The whole module body, evaluated against the stand-in page: the token
    // comes from memoFlowT3, and a page with neither bridge resolves to null.
    const evaluate = (window) =>
      new Function(
        'window',
        transformSync(desktopAuth, { loader: 'ts', format: 'esm', target: 'es2022' }).code.replace(
          /\bexport\b/g,
          '',
        ) + '\nreturn readDesktopPrimaryBearerToken();',
      )(window);
    const [token, none] = await Promise.all([evaluate(page), evaluate(browser)]);
    assert.equal(token, 'minted-token');
    assert.equal(none, null);
  },
);
