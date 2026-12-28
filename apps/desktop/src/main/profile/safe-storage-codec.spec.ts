import { safeStorage } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { windowsUserDpapiProvider } from './wsl-dpapi';
import { decryptSafeStorageString, encryptSafeStorageString } from './safe-storage-codec';

const isAsyncEncryptionAvailable = vi.mocked(safeStorage.isAsyncEncryptionAvailable);
const getSelectedStorageBackend = vi.mocked(safeStorage.getSelectedStorageBackend);
const encryptStringAsync = vi.mocked(safeStorage.encryptStringAsync);
const decryptStringAsync = vi.mocked(safeStorage.decryptStringAsync);

describe('safe-storage-codec', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    isAsyncEncryptionAvailable.mockResolvedValue(true);
    getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    encryptStringAsync.mockImplementation(async (value) =>
      Buffer.from(`v11async:${value}`, 'utf8'),
    );
    decryptStringAsync.mockImplementation(async (value) => ({
      result: value.toString('utf8').replace(/^v11async:/u, ''),
      shouldReEncrypt: false,
    }));
    vi.spyOn(windowsUserDpapiProvider, 'isAvailable').mockReturnValue(false);
  });

  it('decodes legacy untagged ciphertext and forwards the key rotation hint', async () => {
    const legacy = Buffer.from('v11legacy');
    decryptStringAsync.mockResolvedValueOnce({ result: 'secret', shouldReEncrypt: true });
    await expect(decryptSafeStorageString(legacy)).resolves.toEqual({
      value: 'secret',
      shouldReEncrypt: true,
    });
    expect(decryptStringAsync).toHaveBeenCalledWith(legacy);
  });

  it('uses the WSL Windows DPAPI envelope before Linux async fallback', async () => {
    vi.spyOn(windowsUserDpapiProvider, 'isAvailable').mockReturnValue(true);
    vi.spyOn(windowsUserDpapiProvider, 'protect').mockResolvedValue(Buffer.from('dpapi-cipher'));
    vi.spyOn(windowsUserDpapiProvider, 'unprotect').mockResolvedValue(Buffer.from('secret'));

    const encrypted = await encryptSafeStorageString('secret');
    expect(encrypted.toString('utf8')).toBe('MFSS-WIN-DPAPI-V1\0dpapi-cipher');
    await expect(decryptSafeStorageString(encrypted)).resolves.toEqual({
      value: 'secret',
      shouldReEncrypt: false,
    });
    expect(encryptStringAsync).not.toHaveBeenCalled();
  });

  it('tags asynchronous OS-backed envelopes without WSL DPAPI', async () => {
    const encrypted = await encryptSafeStorageString('secret');
    expect(encrypted.toString('utf8')).toBe('MFSS-ASYNC-V1\0v11async:secret');
    await expect(decryptSafeStorageString(encrypted)).resolves.toEqual({
      value: 'secret',
      shouldReEncrypt: false,
    });
  });

  it('refuses to decrypt when async storage is unavailable', async () => {
    isAsyncEncryptionAvailable.mockResolvedValue(false);
    const encrypted = Buffer.from('MFSS-ASYNC-V1\0v11async:secret', 'utf8');
    await expect(decryptSafeStorageString(encrypted)).rejects.toThrow(
      'no secure OS-backed provider',
    );
    expect(decryptStringAsync).not.toHaveBeenCalled();
  });

  it('rejects Linux basic_text instead of silently weakening Profile security', async () => {
    getSelectedStorageBackend.mockReturnValue('basic_text');
    await expect(encryptSafeStorageString('secret')).rejects.toThrow(
      'Electron safeStorage encryption is unavailable',
    );
  });

  it('rejects v10 ciphertext even if a Linux provider reports itself as usable', async () => {
    encryptStringAsync.mockResolvedValue(Buffer.from('v10insecure'));
    await expect(encryptSafeStorageString('secret')).rejects.toThrow('basic_text');
  });
});
