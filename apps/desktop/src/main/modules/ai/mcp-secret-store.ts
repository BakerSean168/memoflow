import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpSecretStorePort } from '@memoflow/ai';
import { createLogger } from '@memoflow/utils/logger';
import {
  decryptSafeStorageString,
  encryptSafeStorageString,
} from '../../profile/safe-storage-codec';

const logger = createLogger('DesktopMcpSecretStore');

export class DesktopMcpSecretStore implements McpSecretStorePort {
  private readonly dir: string;

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, 'mcp-secrets');
  }

  private secretPath(key: string): string {
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.dir, `${safeKey}.enc`);
  }

  async get(key: string): Promise<string | undefined> {
    try {
      const buf = await readFile(this.secretPath(key));
      const { value, shouldReEncrypt } = await decryptSafeStorageString(buf);
      if (shouldReEncrypt) {
        await this.set(key, value);
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return undefined;
      }
      logger.error('Failed to read or decrypt MCP secret', {
        key,
        errorName: error instanceof Error ? error.name : 'Error',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const encrypted = await encryptSafeStorageString(value);
    await writeFile(this.secretPath(key), encrypted, { mode: 0o600 });
  }

  async delete(key: string): Promise<void> {
    await rm(this.secretPath(key), { force: true });
  }
}
