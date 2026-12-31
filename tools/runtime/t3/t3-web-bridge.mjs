import { readFileSync } from 'node:fs';
import path from 'node:path';

// env.ts uses the mere presence of desktopBridge to enable the entire desktop runtime.
// Keep Web mode and opt in only at these pinned call sites. Remote browsers retain Web defaults.
export function t3WebBridge(web, readSource = (id) => readFileSync(id, 'utf8')) {
  const files = new Map();
  function edit(file, ...changes) {
    const id = path.join(web, 'src', file).replaceAll('\\', '/');
    files.set(id, changes);
  }
  const bridge = '(window.memoFlowT3 ?? window.desktopBridge)';
  edit(
    'localApi.ts',
    [
      'if (!window.desktopBridge) return null;',
      'if (window.memoFlowT3) return window.memoFlowT3.pickFolder(options); if (!window.desktopBridge) return null;',
    ],
    [
      'if (window.desktopBridge) {\n          const opened = await window.desktopBridge.openExternal(url);',
      'if (' + bridge + ') {\n          const opened = await ' + bridge + '.openExternal(url);',
    ],
    [
      'return readBrowserClientSettings();',
      'return (await window.memoFlowT3?.getClientSettings()) ?? readBrowserClientSettings();',
    ],
    [
      'writeBrowserClientSettings(settings);',
      'await window.memoFlowT3?.setClientSettings(settings); writeBrowserClientSettings(settings);',
    ],
  );
  edit(
    'connection/storage.ts',
    [
      'const bridge = window.desktopBridge;',
      'const bridge = window.memoFlowT3?.catalog ?? window.desktopBridge;',
    ],
    [
      'catch: (cause) => catalogError("load", cause),\n      }),\n      write:',
      'catch: (cause) => catalogError("load", cause),\n      }).pipe(Effect.flatMap(raw => raw === null && window.memoFlowT3 ? readDatabaseValue(database, CATALOG_STORE_NAME, CATALOG_KEY).pipe(Effect.map(value => typeof value === "string" ? value : null)) : Effect.succeed(raw))),\n      write:',
    ],
  );
  // Primary environment target (target.ts:88) reads the bootstrap list. The
  // page origin is memoflow-t3://app, which is not an http origin, so without
  // this the target falls back to the window origin and every backend call
  // goes to the scheme instead of the real loopback address.
  edit('environments/primary/target.ts', [
    'const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps() ?? [];',
    'const bootstraps = ' + bridge + '?.getLocalEnvironmentBootstraps?.() ?? [];',
  ]);
  // The primary credential helper uses the same call shape, but it is the only
  // occurrence left in auth.ts (the refreshSession hook below already owns the
  // bootstrap line), so both anchors would be ambiguous there. auth.ts keeps the
  // upstream read; in the stable-origin page desktopBridge is absent and the
  // session is established by the refreshSession hook instead.
  edit('environments/primary/auth.ts', [
    'const bootstrapCredential = urlCredential ?? getDesktopBootstrapCredential();',
    `if (!urlCredential && window.memoFlowT3 && await window.memoFlowT3.refreshSession()) {
    await waitForAuthenticatedSessionAfterBootstrap();
    return { status: "authenticated" };
  }
  const bootstrapCredential = urlCredential ?? getDesktopBootstrapCredential();`,
  ]);
  // Environment topology (desktopLocal.ts:87). Passing null as the primary
  // bootstrap to readPrimaryEnvironmentTarget bypasses the default read inside
  // target.ts, so the bridge has to answer here as well as there.
  edit('connection/desktopLocal.ts', [
    '} = createDesktopBootstrapsReader(() => window.desktopBridge);',
    '} = createDesktopBootstrapsReader(() => ' + bridge + ');',
  ]);
  // Primary bearer token (desktopAuth.ts:7). MemoFlow mints the token in the
  // main process and exposes it through memoFlowT3 instead of desktopBridge.
  edit('environments/primary/desktopAuth.ts', [
    'const bridge = window.desktopBridge;',
    'const bridge = ' + bridge + ';',
  ]);
  edit('components/CommandPalette.tsx', [
    'window.desktopBridge !== undefined;',
    bridge + ' !== undefined;',
  ]);
  edit(
    'components/chat/ChatComposer.tsx',
    ['window.desktopBridge?.pickFolder', bridge + '?.pickFolder'],
    [
      'isDesktopRenderer: window.desktopBridge !== undefined,',
      'isDesktopRenderer: ' + bridge + ' !== undefined,',
    ],
  );
  edit('components/settings/ProjectSettingsPanel.tsx', [
    'window.desktopBridge?.pickProjectFavicon',
    bridge + '?.pickProjectFavicon',
  ]);
  edit('components/settings/ThemeImportDialog.tsx', [
    'const bridge = window.desktopBridge;',
    'const bridge = ' + bridge + ';',
  ]);
  edit('connection/platform.ts', [
    'window.desktopBridge?.onSystemResume',
    bridge + '?.onSystemResume',
  ]);
  edit('threadNotifications.ts', [
    'const bridge = window.desktopBridge;',
    'const bridge = ' + bridge + ';',
  ]);
  edit(
    'useNativeFileDrag.ts',
    ['window.desktopBridge?.startFileDrag ===', bridge + '?.startFileDrag ==='],
    ['await window.desktopBridge?.startFileDrag', 'await ' + bridge + '?.startFileDrag'],
    [
      'import { hostEnvironmentIdAtom }',
      'import { primaryEnvironmentIdAtom, hostEnvironmentIdAtom }',
    ],
    [
      'useAtomValue(hostEnvironmentIdAtom)',
      'useAtomValue(window.memoFlowT3 ? primaryEnvironmentIdAtom : hostEnvironmentIdAtom)',
    ],
  );
  return {
    name: 'memoflow-t3-web-bridge',
    enforce: 'pre',
    // Patch in `load` rather than `transform`: upstream `@generaltranslation/compiler`
    // rewrites multi-line `msg(...)` blocks in `transform` before our anchors run.
    load(id) {
      const cleanId = id.replaceAll('\\', '/');
      const changes = files.get(cleanId);
      if (!changes) return;
      let source = readSource(cleanId).replaceAll('\r\n', '\n');
      for (const [from, to] of changes) {
        if (source.split(from).length !== 2) throw new Error('T3 bridge drift: ' + id + ' ' + from);
        source = source.replace(from, () => to);
      }
      return source;
    },
  };
}
