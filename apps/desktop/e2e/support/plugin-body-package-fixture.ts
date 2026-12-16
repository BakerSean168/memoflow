import { app, BrowserWindow } from 'electron';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createSidecarToolProvider } from '../../src/main/plugins/plugin-sidecar-adapter';
import { PluginToolRegistry } from '../../src/main/plugins/plugin-tool-registry';
import { PLUGIN_UI_SCHEME, PluginManifestSchema } from '@memoflow/plugin-contracts';
import {
  createElectronPluginUiHost,
  registerPluginUiSchemePrivileges,
} from '../../src/main/plugins/plugin-ui-electron';
import { createPluginUiResourceHandler } from '../../src/main/plugins/plugin-ui-protocol';
import type { PluginInstallation } from '../../src/main/plugins/plugin-registry';

// Exercise a real packaged plugin, not a substitute renderer. The test host
// uses an isolated real packaged kernel and a disposable profile, never a live profile.
const root = process.env.MEMOFLOW_PLUGIN_UI_TEST_ROOT!;
const codeRoot = join(root, 'code');
const manifest = PluginManifestSchema.parse(
  JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')),
);
const codeDirectory = join(codeRoot, manifest.id, manifest.version);
mkdirSync(join(root, 'user-data'), { recursive: true });
app.setPath('userData', join(root, 'user-data'));
registerPluginUiSchemePrivileges();
const installation: PluginInstallation = {
  manifest,
  repository: 'fixture/body',
  codeDirectory,
  state: 'enabled',
  generation: 1,
};
const registry = { installations: new Map([[manifest.id, installation]]) };
void app.whenReady().then(async () => {
  const provider = createSidecarToolProvider({
    currentGeneration: () => installation.generation,
    pluginDataRoot: join(root, 'isolated-profile'),
  });
  const tools = new PluginToolRegistry();
  tools.register(
    manifest,
    installation.generation,
    () => installation.generation,
    await provider.toolsFor(installation),
  );
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    void provider.dispose().finally(() => app.quit());
  });

  const partition = 'plugin-body-package-regression';
  const host = createElectronPluginUiHost(partition);
  host.protocol.handle(PLUGIN_UI_SCHEME, createPluginUiResourceHandler({ registry, codeRoot }));
  const win = new BrowserWindow({
    width: 900,
    height: 800,
    show: false,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.log('PLUGIN_CONSOLE', message);
  });
  const url = `${PLUGIN_UI_SCHEME}://${manifest.id}/${manifest.version}/${manifest.ui?.entry ?? 'ui/index.html'}?session=session-1234567890`;
  const receipt = {
    protocolVersion: 1,
    plugin: { id: manifest.id, version: manifest.version },
    theme: {
      mode: 'dark',
      accent: 'teal',
      color: {
        background: '#111',
        surface: '#222',
        foreground: '#fff',
        muted: '#999',
        border: '#444',
        accent: '#0a7',
        danger: '#c00',
      },
      radius: { sm: '2px', md: '4px', lg: '8px' },
      typography: { fontFamily: 'sans-serif', fontSizeBase: '16px' },
    },
  };
  const html = `<!doctype html><html><head><style>body,html{margin:0;width:100%;height:100%;overflow:hidden}iframe{width:100%;height:100%;border:0}</style></head><body><script>
    window.fixtureSetTheme = mode => {
      document.querySelector('iframe').contentWindow.postMessage({
        event:'themeChanged',session:'session-1234567890',theme:{...${JSON.stringify(receipt.theme)},mode}
      },'*');
    };
    window.addEventListener('message', async event => {
      const frame = document.querySelector('iframe');
      if (event.source !== frame.contentWindow || event.data?.protocol !== 1) return;
      const data = event.data; let result;
      if (data.method === 'initialize') result = ${JSON.stringify(receipt)};
      else if (data.method === 'hostContext') result = {
        plugin: ${JSON.stringify({ id: manifest.id, version: manifest.version })},
        capabilities: ${JSON.stringify(manifest.capabilities.imports)},
        datasets: [], selection:{revision:0,entities:[]},
        ...(data.params?.includeProfileIdentity === true ? {profileIdentity:{displayName:'本地测试',avatar:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZsAAAAASUVORK5CYII='}} : {})
      };
      else if (data.method === 'callTool') {
        const capability = data.params?.capability;
        try {
          const response = await fetch('/fixture-tool', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({capability,input:data.params?.input ?? {}})});
          if (!response.ok) throw Error('fixture tool unavailable');
          result = {result: await response.json()};
        } catch {
          frame.contentWindow.postMessage({protocol:1,id:data.id,ok:false,error:{code:'BRIDGE_TARGET_REJECTED',message:'Fixture tool unavailable'}},'*');return;
        }
      } else return;
      frame.contentWindow.postMessage({protocol:1,id:data.id,ok:true,result},'*');
    });</script><iframe sandbox="allow-scripts" src="${url}"></iframe></body></html>`;
  // Match the trustworthy loopback development renderer origin. A data: parent
  // would disable secure-context APIs such as crypto.randomUUID in the child.
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/fixture-tool') {
      try {
        let raw = '';
        for await (const part of request) {
          raw += part;
          if (raw.length > 6 * 1024 * 1024) throw Error('Too large');
        }
        const { capability, input } = JSON.parse(raw);
        if (!manifest.capabilities.exports.includes(capability)) throw Error('Undeclared tool');
        const result = await tools.invokeOwned(manifest.id, capability, input);
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(result));
      } catch (error) {
        console.error('FIXTURE_TOOL_ERROR', String(error));
        response.writeHead(400);
        response.end();
      }
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  app.on('before-quit', () => server.close());
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture listen failed');
  await win.loadURL(`http://127.0.0.1:${address.port}/`);
});
app.on('window-all-closed', () => app.quit());
