import { EventEmitter } from 'node:events';
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import { clipBounds, registerT3ProfileIpc } from './t3-profile-ipc';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  WebContentsView: class {
    setVisible = vi.fn();
    setBounds = vi.fn();
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      session: {},
      isDestroyed: () => false,
      close: vi.fn(),
      loadURL: vi.fn(),
      insertCSS: vi.fn(),
    });
  },
}));
function fixture() {
  const mainFrame = {};
  const sender = Object.assign(new EventEmitter(), {
    mainFrame,
    getZoomFactor: () => 1,
    send: vi.fn(),
  });
  const owner = Object.assign(new EventEmitter(), {
    webContents: sender,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 900, height: 600 }),
  });
  const controller = new AbortController();
  const connection = {
    httpBaseUrl: 'http://127.0.0.1:4001',
    signal: controller.signal,
    closed: Promise.resolve(),
    close: vi.fn(),
    authenticate: vi.fn(async () => {}),
  };
  const profiles = {
    getActiveProfileId: () => 'p_A',
    getProfileGeneration: vi.fn(() => 1),
    openT3Session: vi.fn(async () => connection),
  };
  vi.mocked(ipcMain.handle).mockClear();
  registerT3ProfileIpc(profiles, () => owner as unknown as BrowserWindow);
  const [channel, handle] = vi.mocked(ipcMain.handle).mock.calls[0]!;
  expect(channel).toBe(AIChannels.T3_VIEW);
  const layout = {
    profileId: 'p_A',
    surface: 'chat',
    bounds: { x: 10, y: 50, width: 620, height: 600 },
  };
  const send = (overrides = {}, senderFrame = mainFrame) =>
    handle({ sender, senderFrame } as unknown as IpcMainInvokeEvent, { ...layout, ...overrides });
  return {
    send,
    controller,
    connection,
    profiles,
    pages: owner.contentView.addChildView.mock.calls,
  };
}
describe('T3 native view', () => {
  it('clips zoomed content to the window', () => {
    expect(
      clipBounds({ x: 10, y: 20, width: 400, height: 300 }, 1.5, {
        x: 0,
        y: 0,
        width: 500,
        height: 400,
      }),
    ).toEqual({ x: 15, y: 30, width: 485, height: 370 });
  });
  it('rejects a foreign frame, wrong profile or arbitrary URL before startup', async () => {
    const { send, profiles } = fixture();
    for (const reply of [
      await send({}, {}),
      await send({ profileId: 'p_B' }),
      await send({ surface: 'https://example.org' }),
      await send({ url: 'file:///x' }),
    ])
      expect(reply.ok).toBe(false);
    expect(profiles.openT3Session).not.toHaveBeenCalled();
  });
  it('retains chat across focus and settings, closes pages on lock', async () => {
    const { send, controller, connection, pages } = fixture();
    expect((await send()).ok).toBe(true);
    const chat = pages[0]![0];
    await send({ bounds: null });
    expect(chat.setVisible).toHaveBeenLastCalledWith(false);
    await send({ surface: 'providers' });
    expect(pages[1]![0].webContents.loadURL).toHaveBeenCalledWith(
      connection.httpBaseUrl + '/settings/providers',
    );
    await send({ surface: 'tools' });
    await send({ surface: 'providers', bounds: null });
    expect(pages[2]![0].setVisible).toHaveBeenLastCalledWith(true);
    await send();
    expect(chat.webContents.loadURL).toHaveBeenCalledTimes(1);
    expect(connection.authenticate).toHaveBeenCalledTimes(1);
    controller.abort();
    for (const [page] of pages) expect(page.webContents.close).toHaveBeenCalledOnce();
  });
  it('drops a launch after switching accounts', async () => {
    const { send, profiles, pages } = fixture();
    const result = send();
    profiles.getProfileGeneration.mockReturnValue(2);
    expect((await result).ok).toBe(false);
    expect(pages).toHaveLength(0);
  });
});
