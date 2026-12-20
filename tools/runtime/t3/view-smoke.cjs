const { app, BrowserWindow, shell } = require('electron');
const { mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const root = mkdtempSync(path.join(tmpdir(), 'memoflow-t3-view-'));
app.setPath('userData', root);
const runtime = path.resolve(__dirname, '../../../dist/t3');
let connection, owner, views;
async function run() {
  await app.whenReady();
  require('esbuild').buildSync({
    entryPoints: [path.resolve(__dirname, '../../../apps/desktop/src/main/ipc/t3-profile-ipc.ts')],
    platform: 'node',
    bundle: true,
    external: ['electron'],
    outfile: path.join(root, 'host.cjs'),
  });
  const { openProfile } = await import(pathToFileURL(path.join(runtime, 'adapter.mjs')).href);
  const env = {
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    XDG_CACHE_HOME: root,
    PATH: runtime,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
  };
  connection = await openProfile({
    profileDir: root,
    executable: path.join(runtime, process.platform === 'win32' ? 'node.exe' : 'node'),
    entry: path.join(runtime, 'server/bin.mjs'),
    signal: new AbortController().signal,
    env,
    shellEnvironmentPrepared: true,
  });
  owner = new BrowserWindow({ show: false, width: 1050, height: 750 });
  const external = [];
  shell.openExternal = async (url) => {
    external.push(url);
  };
  const { createViews } = require(path.join(root, 'host.cjs'));
  views = createViews(owner, connection);
  const bounds = { x: 0, y: 50, width: 900, height: 650 };
  let chat;
  for (const surface of ['chat', 'providers', 'tools']) {
    const route = surface === 'chat' ? '/' : '/settings/' + surface;
    await views.show(surface, bounds, () => true);
    const [view] = owner.contentView.children.filter((child) => child.getVisible());
    if (surface === 'chat') chat = view;
    view.webContents.setBackgroundThrottling(false);
    const web = view.webContents;
    let state;
    for (let i = 0; i < 60; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      state = await web.executeJavaScript(
        `({path:location.pathname,ready:!!document.querySelector('[data-workspace-area],[contenteditable="true"]'),settings:!!document.querySelector('[data-workspace-area="settings"]'),text:document.body.innerText.slice(0,120)})`,
      );
      if (
        state.ready &&
        ((route === '/' && state.path.startsWith('/draft/')) ||
          (state.path === route && state.settings))
      )
        break;
    }
    if (surface === 'chat') {
      // The preloaded view may initially use the narrow sidebar sheet.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await web.executeJavaScript(`(() => {
        const toggle = document.querySelector('[data-sidebar-control] [data-sidebar="trigger"]');
        if (toggle?.ariaPressed === 'false') toggle.click();
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const compact = await web.executeJavaScript(`(() => {
        const toggle = document.querySelector('[data-sidebar-control] [data-sidebar="trigger"]');
        const search = document.querySelector('[data-app-sidebar] input[type="search"]');
        const visible = el => el.getClientRects().length > 0;
        const center = el => el.getBoundingClientRect().top + el.offsetHeight / 2;
        if (!toggle || !search || toggle.ariaPressed !== "true") return false;
        if (Math.abs(center(toggle) - center(search)) > 2) return false;
        if ([...document.querySelectorAll('[data-app-sidebar] a[href="/"]')].some(visible)) return false;
        const footer = document.querySelectorAll('[data-app-sidebar] [data-slot="sidebar-footer"] button[data-size="icon"]');
        if ([...footer].filter(visible).length !== 4) return false;
        const glyph = document.querySelector('[data-app-sidebar] [data-slot="combobox-trigger"] > .lucide-list-filter');
        if (!glyph || !visible(glyph) || [...glyph.querySelectorAll('path')].filter(visible).length !== 3) return false;
        toggle.click();
        return true;
      })()`);
      if (!compact) throw new Error('Unexpected chat sidebar layout');
      await new Promise((resolve) => setTimeout(resolve, 500));
      const collapsed = await web.executeJavaScript(`(() => {
        const toggle = document.querySelector('[data-sidebar-control] [data-sidebar="trigger"]');
        const create = document.querySelector('[data-mf-new-thread]');
        if (!create?.offsetWidth || create.disabled || toggle.ariaPressed !== 'false') return false;
        const rect = create.getBoundingClientRect();
        if (rect.left < toggle.getBoundingClientRect().right || rect.left > 100) return false;
        return true;
      })()`);
      if (!collapsed) throw new Error('Missing collapsed chat controls');
    }
    console.log(route, state);
    if (surface === 'providers') {
      await web.executeJavaScript(
        `(() => {
        const tab = window.open('', '_blank');
        tab.opener = null;
        const link = tab.document.createElement('a');
        link.rel='noreferrer';
        link.href='https://example.invalid/auth';
        tab.document.body.append(link);
        link.click();
      })()`,
        true,
      );
      for (let i = 0; i < 30 && !external.length; i++)
        await new Promise((resolve) => setTimeout(resolve, 100));
      if (external.length !== 1 || external[0] !== 'https://example.invalid/auth')
        throw new Error('External navigation failed');
    }
    if (
      surface !== 'chat' &&
      (await web.executeJavaScript(
        'document.querySelector("[data-workspace-area=settings-nav]")?.getClientRects().length > 0',
      ))
    )
      throw new Error('Duplicate navigation');
    if (
      !state.ready ||
      (surface === 'chat' && !state.path.startsWith('/draft/')) ||
      (route !== '/' && (!state.settings || state.path !== route))
    )
      throw new Error('Unexpected T3 surface');
  }
  views.hide();
  await views.show('chat', bounds, () => true);
  const web = chat.webContents;
  const draft = web.getURL();
  await web.executeJavaScript("history.pushState(null, '', '/settings/providers')");
  for (let i = 0; i < 60 && web.getURL() !== draft; i++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  if (web.getURL() !== draft) throw new Error('Settings did not return to the same draft');
  if (!chat.getVisible() || chat.getBounds().y !== 50) throw new Error('Chat was not restored');
}
run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    views?.destroy();
    owner?.destroy();
    await connection?.close();
    app.exit(process.exitCode || 0);
  });
app.on('quit', () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* Chromium may still hold files until process exit. */
  }
});
