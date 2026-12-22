import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('MobilePairingPreference');

interface MobilePairingPreferenceFile {
  version: 1;
  profiles: Record<string, boolean>;
}

/**
 * Device-local, per-Profile remote reachability opt-in (#1690 B2-a1).
 *
 * Defaults to false. The file stores only Profile id → boolean; pairing
 * credentials, grants and any other secret never touch this preference.
 */
export class MobilePairingPreference {
  private readonly filePath: string;
  private profiles: Record<string, boolean>;

  constructor(dataRoot: string) {
    this.filePath = path.join(dataRoot, 'mobile-pairing-preferences.json');
    this.profiles = this.read();
  }

  get(profileId: string): boolean {
    return this.profiles[profileId] === true;
  }

  set(profileId: string, enabled: boolean): void {
    if (typeof profileId !== 'string' || profileId.length === 0) {
      throw new Error('Mobile pairing preference requires a profileId');
    }
    const next: Record<string, boolean> = { ...this.profiles };
    if (enabled === true) next[profileId] = true;
    else delete next[profileId];
    this.write(next);
    this.profiles = next;
  }

  private write(profiles: Record<string, boolean>): void {
    const payload: MobilePairingPreferenceFile = { version: 1, profiles };
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    writeFileSync(`${this.filePath}.tmp`, JSON.stringify(payload), {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(`${this.filePath}.tmp`, this.filePath);
  }

  private read(): Record<string, boolean> {
    if (!existsSync(this.filePath)) return {};
    try {
      const value: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      const profiles = (value as { profiles?: unknown } | null)?.profiles;
      if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) return {};
      const result: Record<string, boolean> = {};
      for (const [profileId, enabled] of Object.entries(profiles)) {
        if (profileId.length > 0 && enabled === true) result[profileId] = true;
      }
      return result;
    } catch {
      logger.warn('Mobile pairing preference unreadable; treating remote access as off');
      return {};
    }
  }
}
