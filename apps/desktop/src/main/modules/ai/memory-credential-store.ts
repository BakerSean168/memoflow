import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  decryptSafeStorageString,
  encryptSafeStorageString,
} from '../../profile/safe-storage-codec';

/**
 * Host secure store for external MCP memory service credentials (#1673, M19).
 *
 * Credentials are write-only across IPC: the renderer sends a value once when
 * saving or verifying, the host encrypts it with the same Electron safeStorage
 * envelope Profile keys already use and stores it under the Profile storage
 * directory. The Settings page only ever learns `credentialConfigured`, a
 * boolean; the plaintext is resolved at the MCP edge, never logged and never
 * returned.
 *
 * One directory per (Profile, identity) and one encrypted slot per service
 * config id: credentials are isolated by owner just like bindings and service
 * configs, and deleting a config deletes its slot.
 */

const OwnerSchema = z.strictObject({
  profileId: z.string().min(1).max(512),
  identityId: z.string().min(1).max(512),
});

export interface CredentialOwner {
  readonly profileId: string;
  readonly identityId: string;
}

function ownerDirectoryName(owner: CredentialOwner): string {
  return createHash('sha256')
    .update(JSON.stringify(['memory-service-credentials', owner.profileId, owner.identityId]))
    .digest('hex');
}

/**
 * Per-owner credential vault. The slot filename is derived from the config id,
 * so replacing a value never leaves a stale reference resolvable and a deleted
 * config leaves nothing behind.
 */
export class DesktopMemoryCredentialStore {
  private readonly directory: string;

  constructor(storageDir: string) {
    if (!path.isAbsolute(storageDir)) {
      throw new Error('Memory credential storage directory must be absolute');
    }
    this.directory = path.join(storageDir, 'memory', 'credentials');
  }

  private dir(owner: CredentialOwner): string {
    const valid = OwnerSchema.parse(owner);
    return path.join(this.directory, ownerDirectoryName(valid));
  }

  private file(owner: CredentialOwner, configId: string): string {
    const digest = createHash('sha256')
      .update(JSON.stringify(['slot', configId]))
      .digest('hex');
    return path.join(this.dir(owner), `${digest}.bin`);
  }

  async has(owner: CredentialOwner, configId: string): Promise<boolean> {
    try {
      await fs.access(this.file(owner, configId));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Store (or replace) the credential for one config id. The value never
   * appears in a file name, in logs or on disk in plaintext.
   */
  async store(owner: CredentialOwner, configId: string, value: string): Promise<void> {
    if (!value.trim()) throw new Error('Empty credential');
    const directory = this.dir(owner);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const encrypted = await encryptSafeStorageString(value);
    const file = this.file(owner, configId);
    const temporary = `${file}.tmp`;
    await fs.writeFile(temporary, encrypted, { mode: 0o600 });
    await fs.rename(temporary, file);
  }

  /** Resolve the plaintext at the MCP edge. Missing/corrupt returns undefined. */
  async resolve(owner: CredentialOwner, configId: string): Promise<string | undefined> {
    try {
      const encrypted = await fs.readFile(this.file(owner, configId));
      const decoded = await decryptSafeStorageString(encrypted);
      return decoded.value.length > 0 ? decoded.value : undefined;
    } catch {
      return undefined;
    }
  }

  /** Remove the slot for one config id; removing a missing slot is a no-op. */
  async remove(owner: CredentialOwner, configId: string): Promise<void> {
    await fs.rm(this.file(owner, configId), { force: true });
  }
}
