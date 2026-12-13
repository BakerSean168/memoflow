import fs from 'node:fs';
import path from 'node:path';
import { decryptSafeStorageString, encryptSafeStorageString } from './safe-storage-codec';

export interface StoredCloudSession {
  token: string;
  sessionId: string;
  account: { id: string; email: string; name: string; emailVerified: boolean };
  expiresAt: string;
}

export class CloudSessionStore {
  private readonly directory: string;
  /**
   * Sessions the user did not ask to remember. They live for this process only:
   * the map dies with the main process, and nothing is written to disk.
   */
  private readonly processSessions = new Map<string, StoredCloudSession>();

  constructor(rootDir: string) {
    this.directory = path.join(rootDir, 'shared', 'secure', 'cloud-sessions');
  }

  /**
   * Persist a session, or keep it in process memory only. The choice is
   * explicit at every call site: there is no default to silently upgrade a
   * non-remembered session to disk.
   *
   * `persist: false` removes any previously persisted copy first, so a
   * "remember me" choice is never silently upgraded or downgraded by an older
   * file on disk.
   */
  async save(
    profileId: string,
    session: StoredCloudSession,
    options: { persist: boolean },
  ): Promise<void> {
    if (!options.persist) {
      await this.removePersisted(profileId);
      this.processSessions.set(profileId, session);
      return;
    }
    await this.persistToDisk(profileId, session);
  }

  /**
   * Refresh an existing session in place, preserving where it lives: a
   * process-only (non-remembered) session stays in memory and never reaches
   * disk, a persisted session is rewritten on disk. Background restore uses
   * this so it cannot change the user's "remember me" choice.
   */
  async refresh(profileId: string, session: StoredCloudSession): Promise<void> {
    if (this.processSessions.has(profileId)) {
      this.processSessions.set(profileId, session);
      return;
    }
    await this.persistToDisk(profileId, session);
  }

  private async persistToDisk(profileId: string, session: StoredCloudSession): Promise<void> {
    let encrypted: Buffer;
    try {
      encrypted = await encryptSafeStorageString(JSON.stringify(session));
    } catch {
      throw new Error('本机安全存储不可用');
    }
    await fs.promises.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const target = path.join(this.directory, `${profileId}.bin`);
    const temp = `${target}.tmp`;
    await fs.promises.writeFile(temp, encrypted, { mode: 0o600 });
    await fs.promises.rename(temp, target);
    this.processSessions.delete(profileId);
  }

  async load(profileId: string): Promise<StoredCloudSession | null> {
    const inProcess = this.processSessions.get(profileId);
    if (inProcess) return inProcess;
    try {
      const target = path.join(this.directory, `${profileId}.bin`);
      const encrypted = await fs.promises.readFile(target);
      const decoded = await decryptSafeStorageString(encrypted);
      if (decoded.shouldReEncrypt) {
        await fs.promises.writeFile(target, await encryptSafeStorageString(decoded.value));
      }
      return JSON.parse(decoded.value) as StoredCloudSession;
    } catch {
      return null;
    }
  }

  async getValidToken(profileId: string): Promise<string | null> {
    const session = await this.load(profileId);
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= Date.now()) return null;
    return session.token;
  }

  async remove(profileId: string): Promise<void> {
    this.processSessions.delete(profileId);
    await this.removePersisted(profileId);
  }

  private async removePersisted(profileId: string): Promise<void> {
    await fs.promises.rm(path.join(this.directory, `${profileId}.bin`), { force: true });
  }
}
