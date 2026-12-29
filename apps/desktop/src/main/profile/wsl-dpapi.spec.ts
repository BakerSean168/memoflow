import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { findWindowsPowerShellPath, isWslRuntime, WindowsUserDpapiProvider } from './wsl-dpapi';

describe('WSL Windows DPAPI bridge', () => {
  it('detects Microsoft WSL kernels without relying on PATH', () => {
    expect(
      isWslRuntime({
        platform: 'linux',
        osRelease: '6.6.87.2-microsoft-standard-WSL2',
        wslInterop: '',
      }),
    ).toBe(true);
    expect(isWslRuntime({ platform: 'linux', osRelease: '6.8.0-generic', wslInterop: '' })).toBe(
      false,
    );
  });

  function lookupOptions(input: {
    mounts?: string;
    directories?: Record<string, string[]>;
    existing: string[];
  }) {
    const directories = input.directories ?? {};
    return {
      readFileSync: () => input.mounts ?? '',
      readdirSync: (directory: string) => directories[directory] ?? [],
      existsSync: (candidate: string) => input.existing.includes(candidate),
    };
  }

  it('prefers a standard PowerShell 7+ install over Windows PowerShell 5.1', () => {
    const root = '/mnt/d';
    const pwsh = `${root}/Program Files/PowerShell/7/pwsh.exe`;
    const legacy = `${root}/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`;
    const found = findWindowsPowerShellPath(
      lookupOptions({
        mounts: `drvfs ${root} 9p rw,aname=drvfs;path=D:\\;uid=1000`,
        directories: {
          [`${root}/Program Files/PowerShell`]: ['7'],
          [`${root}/Program Files (x86)/PowerShell`]: [],
          [`${root}/Users`]: [],
        },
        existing: [pwsh, legacy],
      }),
    );
    expect(found).toBe(pwsh);
  });

  it('finds the Scoop stable shim entry without hardcoding a drive letter', () => {
    const root = '/mnt/e';
    const scoop = `${root}/Users/bob/scoop/shims/pwsh.exe`;
    const found = findWindowsPowerShellPath(
      lookupOptions({
        mounts: `drvfs ${root} 9p rw,aname=drvfs;path=E:\\;uid=1000`,
        directories: {
          [`${root}/Program Files/PowerShell`]: [],
          [`${root}/Program Files (x86)/PowerShell`]: [],
          [`${root}/Users`]: ['bob'],
        },
        existing: [scoop],
      }),
    );
    expect(found).toBe(scoop);
  });

  it('falls back to Windows PowerShell 5.1 when pwsh is missing', () => {
    const root = '/mnt/d';
    const legacy = `${root}/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`;
    const found = findWindowsPowerShellPath(
      lookupOptions({
        mounts: `drvfs ${root} 9p rw,aname=drvfs;path=D:\\;uid=1000`,
        directories: {
          [`${root}/Program Files/PowerShell`]: [],
          [`${root}/Program Files (x86)/PowerShell`]: [],
          [`${root}/Users`]: [],
        },
        existing: [legacy],
      }),
    );
    expect(found).toBe(legacy);
  });

  it('returns null when neither PowerShell edition is available', () => {
    const root = '/mnt/d';
    const found = findWindowsPowerShellPath(
      lookupOptions({
        mounts: `drvfs ${root} 9p rw,aname=drvfs;path=D:\\;uid=1000`,
        directories: {
          [`${root}/Program Files/PowerShell`]: [],
          [`${root}/Program Files (x86)/PowerShell`]: [],
          [`${root}/Users`]: [],
        },
        existing: [],
      }),
    );
    expect(found).toBeNull();
  });

  it('does not advertise DPAPI outside WSL', () => {
    const provider = new WindowsUserDpapiProvider({
      isWsl: false,
      powershellPath: '/powershell.exe',
    });
    expect(provider.isAvailable()).toBe(false);
  });

  it('does not advertise DPAPI when Windows PowerShell is unavailable', () => {
    const probe = vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    try {
      const provider = new WindowsUserDpapiProvider({ isWsl: true, powershellPath: null });
      expect(provider.isAvailable()).toBe(false);
    } finally {
      probe.mockRestore();
    }
  });
});
