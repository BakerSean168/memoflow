import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  KnowledgeNoteCollectionSettings,
  KnowledgeNoteCollectionSettingsInput,
} from '@memoflow/repository-contracts';
import {
  DEFAULT_KNOWLEDGE_NOTE_COLLECTION_SETTINGS,
  normalizeCollectionSettings,
} from './knowledge-note-collection-policy';

interface StoredNoteCollectionSettingsFile {
  version: 1;
  bindings: Record<string, KnowledgeNoteCollectionSettings>;
}

const FILE_VERSION = 1;

function defaultSettings(): KnowledgeNoteCollectionSettings {
  return {
    version: 1,
    includedFolders: [...DEFAULT_KNOWLEDGE_NOTE_COLLECTION_SETTINGS.includedFolders],
    excludedDirectoryNames: [
      ...DEFAULT_KNOWLEDGE_NOTE_COLLECTION_SETTINGS.excludedDirectoryNames,
    ],
  };
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.promises.rename(temporaryPath, filePath);
}

/**
 * Per-binding Knowledge note collection settings.
 *
 * Lives in the Desktop profile storage next to the Vault binding file — never
 * inside the Vault — and is versioned so the binding JSON strict schema stays
 * untouched.
 */
export class LocalVaultNoteCollectionSettingsStore {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async read(bindingId: string): Promise<KnowledgeNoteCollectionSettings> {
    const stored = await this.load();
    return stored.bindings[bindingId] ?? defaultSettings();
  }

  update(
    bindingId: string,
    input: KnowledgeNoteCollectionSettingsInput,
  ): Promise<KnowledgeNoteCollectionSettings> {
    const settings = normalizeCollectionSettings(input);
    return this.mutate((stored) => {
      stored.bindings[bindingId] = settings;
      return settings;
    });
  }

  reset(bindingId: string): Promise<KnowledgeNoteCollectionSettings> {
    return this.mutate((stored) => {
      delete stored.bindings[bindingId];
      return defaultSettings();
    });
  }

  private mutate<T>(
    apply: (stored: StoredNoteCollectionSettingsFile) => T,
  ): Promise<T> {
    const task = this.tail.then(async () => {
      const stored = await this.load();
      const result = apply(stored);
      await writeJsonAtomically(this.filePath, stored);
      return result;
    });
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private async load(): Promise<StoredNoteCollectionSettingsFile> {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.filePath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object') return { version: FILE_VERSION, bindings: {} };
      const candidate = raw as { version?: unknown; bindings?: unknown };
      if (candidate.version !== FILE_VERSION || !candidate.bindings) {
        return { version: FILE_VERSION, bindings: {} };
      }
      const bindings: Record<string, KnowledgeNoteCollectionSettings> = {};
      for (const [bindingId, value] of Object.entries(
        candidate.bindings as Record<string, unknown>,
      )) {
        const parsed = normalizeStoredSettings(value);
        if (parsed) bindings[bindingId] = parsed;
      }
      return { version: FILE_VERSION, bindings };
    } catch {
      // A missing or unreadable settings file means "no overrides", never a wedged panel.
      return { version: FILE_VERSION, bindings: {} };
    }
  }
}

function normalizeStoredSettings(value: unknown): KnowledgeNoteCollectionSettings | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    version?: unknown;
    includedFolders?: unknown;
    excludedDirectoryNames?: unknown;
  };
  if (candidate.version !== 1) return null;
  if (
    !Array.isArray(candidate.includedFolders) ||
    !candidate.includedFolders.every((item): item is string => typeof item === 'string') ||
    !Array.isArray(candidate.excludedDirectoryNames) ||
    !candidate.excludedDirectoryNames.every((item): item is string => typeof item === 'string')
  ) {
    return null;
  }
  try {
    return normalizeCollectionSettings({
      includedFolders: candidate.includedFolders,
      excludedDirectoryNames: candidate.excludedDirectoryNames,
    });
  } catch {
    return null;
  }
}

export function createLocalVaultNoteCollectionSettingsStore(
  filePath: string,
): LocalVaultNoteCollectionSettingsStore {
  return new LocalVaultNoteCollectionSettingsStore(filePath);
}
