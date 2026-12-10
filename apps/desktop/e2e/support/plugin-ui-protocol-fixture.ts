import { app, BrowserWindow } from 'electron';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PLUGIN_UI_SCHEME, PluginManifestSchema } from '@memoflow/plugin-contracts';
import {
  createElectronPluginUiHost,
  registerPluginUiSchemePrivileges,
} from '../../src/main/plugins/plugin-ui-electron';
import { createPluginUiResourceHandler } from '../../src/main/plugins/plugin-ui-protocol';
import type { PluginInstallation } from '../../src/main/plugins/plugin-registry';

// This fixture runs the real Electron protocol and resource handler, without a
// live MemoFlow profile, plugin process, database, or network service.
const root = process.env.MEMOFLOW_PLUGIN_UI_TEST_ROOT;
if (!root) throw new Error('Missing isolated plugin UI test root');
const userData = join(root, 'user-data');
mkdirSync(userData, { recursive: true });
app.setPath('userData', userData);
registerPluginUiSchemePrivileges();

const pluginId = 'fixture.body';
const version = '1.0.0';
const codeRoot = join(root, 'code');
const codeDirectory = join(codeRoot, pluginId, version);
const files = {
  'ui/index.html': `<!doctype html><html><head>
    <link rel="stylesheet" crossorigin href="./style.css">
    <link rel="modulepreload" crossorigin href="./chunk.js">
    <script type="module" crossorigin src="./main.js"></script>
    </head><body><div id="root"></div></body></html>`,
  'ui/style.css': '#root { color: rgb(10, 20, 30); }',
  'ui/chunk.js': 'export const greeting = "Plugin";',
  'ui/lazy.js': 'export const suffix = "ready";',
  'ui/main.js': `import { greeting } from './chunk.js';
    const { suffix } = await import('./lazy.js');
    document.getElementById('root').textContent = greeting + ' ' + suffix;
    let isolated = false;
    try { void parent.document.body; } catch { isolated = true; }
    const catalog = await (await fetch('./assets/catalog.json')).json();
    const mesh = await (await fetch('./assets/mesh.glb')).text();
    await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]));
    let privateBlocked = false;
    try { await fetch('../context/schema.json'); } catch { privateBlocked = true; }
    parent.postMessage({ type: 'plugin-ui-smoke', isolated, origin: self.origin, catalog: catalog.name, mesh, privateBlocked }, '*');`,
  'ui/assets/catalog.json': '{"name":"atlas"}',
  'ui/assets/mesh.glb': 'glTF',
  'context/schema.json': '{}',
};
for (const [relative, content] of Object.entries(files)) {
  const path = join(codeDirectory, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const manifest = PluginManifestSchema.parse({
  manifestVersion: 1,
  id: pluginId,
  version,
  publisher: { id: 'fixture' },
  engines: { memoflowPluginApi: '^1.0.0' },
  platforms: ['desktop'],
  artifacts: Object.keys(files),
  ui: { entry: 'ui/index.html', bridge: 1 },
  capabilities: { imports: [], exports: [] },
  context: { datasets: [] },
  contributes: {},
});
const installation: PluginInstallation = {
  manifest,
  repository: 'fixture/body',
  codeDirectory,
  state: 'enabled',
  generation: 1,
};
const registry = { installations: new Map([[pluginId, installation]]) };

void app.whenReady().then(async () => {
  const partition = 'plugin-ui-regression';
  const host = createElectronPluginUiHost(partition);
  host.protocol.handle(PLUGIN_UI_SCHEME, createPluginUiResourceHandler({ registry, codeRoot }));
  const window = new BrowserWindow({
    show: false,
    webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const url = `${PLUGIN_UI_SCHEME}://${pluginId}/${version}/ui/index.html`;
  await window.loadURL(
    `data:text/html,${encodeURIComponent(`<!doctype html><html><body>
      <output id="status"></output><script>
      window.addEventListener('message', event => {
        if (event.source !== document.querySelector('iframe').contentWindow ||
            event.data?.type !== 'plugin-ui-smoke') return;
        document.querySelector('#status').textContent = JSON.stringify(event.data);
      });
      </script><iframe sandbox="allow-scripts" src="${url}"></iframe></body></html>`)}`,
  );
});
app.on('window-all-closed', () => app.quit());
