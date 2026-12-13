import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * electron-builder's NSIS installer drops `Uninstall <productName>.exe`
 * beside the application executable; the ZIP archive contains no
 * uninstaller. Its presence is the verifiable direct-install evidence —
 * platform alone must never be inferred as NSIS (audit zone 5 finding 06).
 */
export function hasWindowsNsisUninstaller(execPath: string | undefined): boolean {
  if (!execPath) return false;
  try {
    return statSync(join(dirname(execPath), 'Uninstall MemoFlow.exe')).isFile();
  } catch {
    return false;
  }
}
