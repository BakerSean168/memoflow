import type { LocalVaultNoteDTO } from '@memoflow/repository-contracts';
import type { CachedVaultNote } from './local-vault-runtime-model';
import { MAX_CACHED_NOTE_BYTES } from './local-vault-runtime-policy';

/** Bounded LRU note cache with byte accounting for serialized payloads. */
export class LocalVaultNoteCache {
  private readonly notes = new Map<string, CachedVaultNote>();
  private cachedBytes = 0;

  get(relativePath: string): CachedVaultNote | undefined {
    return this.notes.get(relativePath);
  }

  touch(relativePath: string, cached: CachedVaultNote): void {
    this.notes.delete(relativePath);
    this.notes.set(relativePath, cached);
  }

  remember(
    relativePath: string,
    absolutePath: string,
    version: string,
    note: LocalVaultNoteDTO,
    bytes: number,
  ): void {
    if (bytes <= MAX_CACHED_NOTE_BYTES) {
      this.forget(relativePath);
      while (this.cachedBytes + bytes > MAX_CACHED_NOTE_BYTES) {
        const oldestPath = this.notes.keys().next().value;
        if (oldestPath === undefined) break;
        this.forget(oldestPath);
      }
      this.notes.set(relativePath, { absolutePath, version, note, bytes });
      this.cachedBytes += bytes;
    }
  }

  forget(relativePath: string): void {
    const cached = this.notes.get(relativePath);
    if (!cached) return;
    this.cachedBytes -= cached.bytes;
    this.notes.delete(relativePath);
  }

  keys(): IterableIterator<string> {
    return this.notes.keys();
  }

  clear(): void {
    this.notes.clear();
    this.cachedBytes = 0;
  }
}
