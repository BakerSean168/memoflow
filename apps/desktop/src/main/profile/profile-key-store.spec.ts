import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeStorage } from 'electron';
import { WindowsUserDpapiProvider } from './wsl-dpapi';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronProfileKeyStore } from './profile-key-store';

describe('ElectronProfileKeyStore', () => {
  const isAsyncEncryptionAvailable = vi.mocked(safeStorage.isAsyncEncryptionAvailable);
  const getSelectedStorageBackend = vi.mocked(safeStorage.getSelectedStorageBackend);
  let rootDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(WindowsUserDpapiProvider.prototype, 'isAvailable').mockReturnValue(false);
    isAsyncEncryptionAvailable.mockResolvedValue(true);
    getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    rootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'profile-key-store-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(rootDir, { recursive: true, force: true });
  });

  it('creates and reopens a stable 32-byte key through async safeStorage', async () => {
    const store = new ElectronProfileKeyStore(rootDir);
    await store.ensure('profile-1');
    const first = await store.unlock('profile-1');
    const second = await store.unlock('profile-1');
    expect(first).toHaveLength(32);
    expect(second).toEqual(first);
  });

  it('does not persist a key when async encryption is unavailable', async () => {
    isAsyncEncryptionAvailable.mockResolvedValue(false);
    const store = new ElectronProfileKeyStore(rootDir);
    await expect(store.ensure('profile-1')).rejects.toThrow('本机安全存储不可用');
    expect(await store.has('profile-1')).toBe(false);
    expect(safeStorage.encryptStringAsync).not.toHaveBeenCalled();
  });
});
