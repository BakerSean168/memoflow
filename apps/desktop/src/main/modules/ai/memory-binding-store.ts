import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { createLogger } from '@memoflow/utils/logger';
import {
  MemoryBindingRecordSchema,
  type MemoryBindingRecord,
  type MemoryBindingStore,
  type MemoryOwner,
} from '@memoflow/ai';
import { syncProfileDirectory } from '../../profile/profile-durable-file';

const MemoryOwnerSchema = z.strictObject({
  profileId: z.string().min(1).max(512),
  identityId: z.string().min(1).max(512),
});

/**
 * Only the host binding configuration is persisted. `destinationRef` is the
 * opaque host-only lookup key from the provider adapter, never a credential or
 * preview text; strict parsing rejects any additional fields.
 */
const StoredBindingsSchema = z.strictObject({
  version: z.literal(1),
  owner: MemoryOwnerSchema,
  bindings: z.array(MemoryBindingRecordSchema),
});

function validateRecords(records: readonly MemoryBindingRecord[]): MemoryBindingRecord[] {
  const parsed = records.map((record) => MemoryBindingRecordSchema.parse(record));
  const bindingIds = new Set<string>();
  const agentCounts = new Map<string, number>();
  const defaults = new Map<string, number>();
  for (const record of parsed) {
    if (bindingIds.has(record.bindingId)) throw new Error('Duplicate memory binding id');
    bindingIds.add(record.bindingId);
    const count = (agentCounts.get(record.agentInstanceId) ?? 0) + 1;
    if (count > 100) throw new Error('Too many memory bindings for one Agent');
    agentCounts.set(record.agentInstanceId, count);
    if (record.defaultWrite) {
      const defaultsForAgent = (defaults.get(record.agentInstanceId) ?? 0) + 1;
      if (defaultsForAgent > 1) throw new Error('Multiple default write bindings for one Agent');
      defaults.set(record.agentInstanceId, defaultsForAgent);
    }
  }
  return parsed;
}

function ownerFilename(owner: MemoryOwner): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([owner.profileId, owner.identityId]))
    .digest('hex');
  return `${digest}.json`;
}

/**
 * Durable local binding store for one Profile storage directory. Bindings are
 * isolated by authenticated owner (Profile + identity), written atomically with
 * owner-only permissions and never logged or synchronised to PowerSync.
 */
export class DesktopMemoryBindingStore implements MemoryBindingStore {
  private readonly directory: string;

  constructor(storageDir: string) {
    if (!path.isAbsolute(storageDir)) {
      throw new Error('Memory binding storage directory must be absolute');
    }
    this.directory = path.join(storageDir, 'memory', 'bindings');
  }

  private filePath(owner: MemoryOwner): string {
    return path.join(this.directory, ownerFilename(owner));
  }

  async load(owner: MemoryOwner): Promise<readonly MemoryBindingRecord[]> {
    const validOwner = MemoryOwnerSchema.parse(owner);
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath(validOwner), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const stored = StoredBindingsSchema.parse(JSON.parse(raw));
    if (
      stored.owner.profileId !== validOwner.profileId ||
      stored.owner.identityId !== validOwner.identityId
    ) {
      throw new Error('Memory binding store owner mismatch');
    }
    return stored.bindings;
  }

  async save(
    owner: MemoryOwner,
    records: readonly MemoryBindingRecord[],
    check: () => void,
  ): Promise<void> {
    const validOwner = MemoryOwnerSchema.parse(owner);
    const bindings = validateRecords(records);
    const payload =
      JSON.stringify(StoredBindingsSchema.parse({ version: 1, owner: validOwner, bindings })) +
      '\n';
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const filename = this.filePath(validOwner);
    const temporary = `${filename}.${randomUUID()}.tmp`;
    let committed = false;
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Commit point: refuse to replace the durable file once authorization changed.
      check();
      await fs.rename(temporary, filename);
      committed = true;
    } finally {
      if (!committed) await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
    // The rename already published the binding. Reporting failure now would
    // cause the caller to discard the corresponding text file.
    try {
      await syncProfileDirectory(this.directory);
    } catch {
      createLogger('DesktopMemoryBindingStore').warn('Could not sync committed binding directory');
    }
  }
}
