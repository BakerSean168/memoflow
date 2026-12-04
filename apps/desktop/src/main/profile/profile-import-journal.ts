import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DesktopProfileImportViewSchema } from '@memoflow/desktop-contracts';
import {
  ProfileImportCommittedSchema,
  ProfileImportRequestSchema,
  ProfileImportSyncRequestSchema,
  ProfileImportSyncReceiptSchema,
} from '@memoflow/data-portability-contracts';
import { LocalProfileIdSchema } from './profile-cleanup';
import { writeProfileDurableFile } from './profile-durable-file';

export const ProfileImportJournalSchema = DesktopProfileImportViewSchema.extend({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  targetIdentityId: z.string().min(1),
  sourceLastActiveAt: z.number().finite(),
  exportedAt: z.iso.datetime(),
  sourceDigest: z.string().regex(/^[a-f0-9]{64}$/),
  inventoryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  result: ProfileImportCommittedSchema.nullable(),
  localProof: z
    .object({
      profileId: LocalProfileIdSchema,
      identityId: z.string().min(1),
      profileGeneration: z.string().min(1),
      stream: z.literal('user_data'),
      coverageVersion: z.literal(1),
      revisionCoverageVersion: z.literal(1),
      businessRevision: z.string().regex(/^\d+$/),
      checkpoint: z.number().finite(),
      watermarks: z
        .array(z.object({ name: z.string(), applied: z.string().regex(/^\d+$/) }))
        .nonempty(),
      writeGeneration: z.string().regex(/^\d+$/),
    })
    .optional(),
  syncAccepted: ProfileImportSyncReceiptSchema.optional(),
  syncReplicated: ProfileImportSyncReceiptSchema.optional(),
});
export type ProfileImportJournalEntry = z.infer<typeof ProfileImportJournalSchema>;

const StagedProfileImportSchema = z.strictObject({
  request: ProfileImportSyncRequestSchema,
  result: ProfileImportCommittedSchema.pick({ receipt: true, bindings: true, manifests: true }),
});
export type StagedProfileImport = z.infer<typeof StagedProfileImportSchema>;

export class ProfileImportJournal {
  private readonly directory: string;
  constructor(rootDir: string, targetProfileId: string) {
    LocalProfileIdSchema.parse(targetProfileId);
    this.directory = path.join(rootDir, 'shared', 'profiles', 'imports', targetProfileId);
  }
  private filename(requestId: string, extension: string) {
    ProfileImportRequestSchema.shape.requestId.parse(requestId);
    return path.join(this.directory, `${requestId}.${extension}`);
  }
  async save(entry: ProfileImportJournalEntry) {
    await writeProfileDurableFile(
      this.filename(entry.requestId, 'json'),
      JSON.stringify(ProfileImportJournalSchema.parse(entry)),
    );
  }
  async load(requestId: string): Promise<ProfileImportJournalEntry | null> {
    try {
      return ProfileImportJournalSchema.parse(
        JSON.parse(await fs.readFile(this.filename(requestId, 'json'), 'utf8')),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  async list(): Promise<ProfileImportJournalEntry[]> {
    let files: string[];
    try {
      files = await fs.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const entries: ProfileImportJournalEntry[] = [];
    for (const file of files.filter((file) => file.endsWith('.json'))) {
      const entry = await this.load(file.slice(0, -5));
      if (entry) entries.push(entry);
    }
    return entries;
  }
  private aad(entry: ProfileImportJournalEntry) {
    return Buffer.from(
      JSON.stringify([
        entry.targetProfileId,
        entry.targetIdentityId,
        entry.sourceProfileId,
        entry.requestId,
        entry.sourceDigest,
      ]),
    );
  }
  private seal(entry: ProfileImportJournalEntry, content: string, key: Buffer, purpose?: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.concat([this.aad(entry), Buffer.from(purpose ?? '')]));
    const encrypted = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  }
  private open(entry: ProfileImportJournalEntry, envelope: Buffer, key: Buffer, purpose?: string) {
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(0, 12));
    decipher.setAAD(Buffer.concat([this.aad(entry), Buffer.from(purpose ?? '')]));
    decipher.setAuthTag(envelope.subarray(12, 28));
    return Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]).toString(
      'utf8',
    );
  }
  async saveSnapshot(entry: ProfileImportJournalEntry, content: string, key: Buffer) {
    await writeProfileDurableFile(
      this.filename(entry.requestId, 'bin'),
      this.seal(entry, content, key),
    );
  }
  async readSnapshot(entry: ProfileImportJournalEntry, key: Buffer) {
    const envelope = await fs.readFile(this.filename(entry.requestId, 'bin'));
    return this.open(entry, envelope, key);
  }
  sealStaged(entry: ProfileImportJournalEntry, intent: unknown, key: Buffer) {
    // Owner receipts expose readonly arrays; parse them at the durable boundary
    // instead of treating the Owner result as an already-decoded journal entry.
    const value = StagedProfileImportSchema.parse(intent);
    return this.seal(entry, JSON.stringify(value), key, 'conditional-power-sync-v1').toString(
      'base64',
    );
  }
  openStaged(entry: ProfileImportJournalEntry, encrypted: string, key: Buffer) {
    return StagedProfileImportSchema.parse(
      JSON.parse(
        this.open(entry, Buffer.from(encrypted, 'base64'), key, 'conditional-power-sync-v1'),
      ),
    );
  }
  async discardSnapshot(requestId: string) {
    await fs.rm(this.filename(requestId, 'bin'), { force: true });
  }
}
