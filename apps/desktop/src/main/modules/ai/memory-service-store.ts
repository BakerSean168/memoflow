import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  MNEMOSYNE_SERVICE_DESCRIPTION,
  MemoryServiceBankSchema,
  MemoryServiceConfigSchema,
  MemoryServiceDescriptionSchema,
  MemoryServiceEndpointSchema,
  MemoryServiceToolMapSchema,
  memoryServiceEndpointLabel,
  type MemoryServiceConfig,
  type MemoryServiceDescription,
  type MemoryServiceDraft,
} from '@memoflow/ai-contracts';
import { writeProfileDurableFile } from '../../profile/profile-durable-file';

/**
 * Profile-private external MCP memory service settings (#1673, M19).
 *
 * One JSON file per (Profile, identity) stores the configured services —
 * endpoint, bank, display name and declarative tool map — and nothing else.
 * The credential is never written here: only whether one is configured (the
 * value lives in the host secure store keyed by config id). Strict parsing
 * rejects any unexpected field so a credential can never slip into this file.
 *
 * The supported service descriptions are shipped by the host (Mnemosyne is
 * the first); a draft may only reference a description id the host offers.
 */

const SERVICE_ID_MAX = 20;

const StoredServiceSchema = z.strictObject({
  configId: z.uuidv4(),
  serviceId: MemoryServiceDescriptionSchema.shape.serviceId,
  displayName: z.string().trim().min(1).max(120),
  endpoint: MemoryServiceEndpointSchema,
  bank: MemoryServiceBankSchema,
  toolMap: MemoryServiceToolMapSchema,
  credentialConfigured: z.boolean(),
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  verifiedAt: z.number().int().nonnegative().nullable(),
  verification: z.enum(['unverified', 'verified']),
});
export type StoredMemoryService = z.infer<typeof StoredServiceSchema>;

const OwnerSchema = z.strictObject({
  profileId: z.string().min(1).max(512),
  identityId: z.string().min(1).max(512),
});

const StoredSettingsSchema = z.strictObject({
  version: z.literal(1),
  owner: OwnerSchema,
  services: z.array(StoredServiceSchema).max(SERVICE_ID_MAX),
});

export interface MemoryServiceOwner {
  readonly profileId: string;
  readonly identityId: string;
}

function ownerFilename(owner: MemoryServiceOwner): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([owner.profileId, owner.identityId]))
    .digest('hex');
  return `${digest}.json`;
}

/**
 * Stable public source id for one configured service. Multiple destinations
 * of the same template (e.g. two Mnemosyne banks) must not collide in the
 * memory catalog, so the config id's first 8 hex characters disambiguate.
 */
export function memoryServiceSourceId(serviceId: string, configId: string): string {
  const short = createHash('sha256').update(configId).digest('hex').slice(0, 8);
  return `${serviceId}.${short}`;
}

/** Public projection: the masked endpoint label and source id are derived, never stored. */
export function toPublicServiceConfig(service: StoredMemoryService): MemoryServiceConfig {
  return MemoryServiceConfigSchema.parse({
    ...service,
    sourceId: memoryServiceSourceId(service.serviceId, service.configId),
    endpointLabel: memoryServiceEndpointLabel(service.endpoint),
  });
}

/**
 * Durable per-(Profile, identity) service store. Writes are atomic and owner
 * only; the store never logs or returns credential material.
 */
export class DesktopMemoryServiceStore {
  private readonly directory: string;
  private readonly now: () => number;
  private readonly shipped: readonly MemoryServiceDescription[];

  constructor(
    storageDir: string,
    options: {
      readonly now?: () => number;
      readonly descriptions?: readonly MemoryServiceDescription[];
    } = {},
  ) {
    if (!path.isAbsolute(storageDir)) {
      throw new Error('Memory service storage directory must be absolute');
    }
    this.directory = path.join(storageDir, 'memory', 'services');
    this.now = options.now ?? Date.now;
    this.shipped = options.descriptions ?? [MNEMOSYNE_SERVICE_DESCRIPTION];
  }

  private filePath(owner: MemoryServiceOwner): string {
    return path.join(this.directory, ownerFilename(owner));
  }

  private async loadRaw(owner: MemoryServiceOwner): Promise<StoredMemoryService[]> {
    const validOwner = OwnerSchema.parse(owner);
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath(validOwner), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const stored = StoredSettingsSchema.parse(JSON.parse(raw));
    if (
      stored.owner.profileId !== validOwner.profileId ||
      stored.owner.identityId !== validOwner.identityId
    ) {
      throw new Error('Memory service store owner mismatch');
    }
    return stored.services;
  }

  private async saveRaw(owner: MemoryServiceOwner, services: StoredMemoryService[]): Promise<void> {
    const validOwner = OwnerSchema.parse(owner);
    const payload =
      JSON.stringify(StoredSettingsSchema.parse({ version: 1, owner: validOwner, services })) +
      '\n';
    await writeProfileDurableFile(this.filePath(validOwner), payload);
  }

  descriptions(): readonly MemoryServiceDescription[] {
    return this.shipped;
  }

  async list(owner: MemoryServiceOwner): Promise<readonly MemoryServiceConfig[]> {
    return (await this.loadRaw(owner)).map(toPublicServiceConfig);
  }

  async get(owner: MemoryServiceOwner, configId: string): Promise<StoredMemoryService | undefined> {
    return (await this.loadRaw(owner)).find((service) => service.configId === configId);
  }

  /**
   * Create or edit one service. Editing bumps the revision and clears the
   * verification when the effective target (endpoint, bank, mapping or
   * display name) changed. `credentialConfigured` reflects the host secure
   * store; a blank credential keeps the saved one.
   */
  async save(
    owner: MemoryServiceOwner,
    draft: MemoryServiceDraft,
    options: { readonly configId?: string; readonly credentialConfigured: boolean },
  ): Promise<
    { ok: true; value: MemoryServiceConfig } | { ok: false; reason: 'not_found' | 'conflict' }
  > {
    const description = this.shipped.find((entry) => entry.serviceId === draft.serviceId);
    if (!description) return { ok: false, reason: 'conflict' };
    const services = await this.loadRaw(owner);
    const now = this.now();
    const toolMap = description.toolMap;

    const applyEdit = async (
      existing: StoredMemoryService,
    ): Promise<{ ok: true; value: MemoryServiceConfig }> => {
      const changed =
        existing.endpoint !== draft.endpoint ||
        existing.bank !== draft.bank ||
        existing.displayName !== draft.displayName ||
        existing.serviceId !== draft.serviceId ||
        JSON.stringify(existing.toolMap) !== JSON.stringify(toolMap);
      const updated: StoredMemoryService = StoredServiceSchema.parse({
        ...existing,
        serviceId: draft.serviceId,
        displayName: draft.displayName,
        endpoint: draft.endpoint,
        bank: draft.bank,
        toolMap,
        credentialConfigured: options.credentialConfigured,
        revision: existing.revision + (changed ? 1 : 0),
        updatedAt: now,
        // Any effective change invalidates a prior verification: the user
        // must confirm the new destination again before it can be bound.
        verifiedAt: changed ? null : existing.verifiedAt,
        verification: changed ? 'unverified' : existing.verification,
      });
      await this.saveRaw(
        owner,
        services.map((service) => (service.configId === existing.configId ? updated : service)),
      );
      return { ok: true, value: toPublicServiceConfig(updated) };
    };

    if (options.configId) {
      const existing = services.find((service) => service.configId === options.configId);
      if (!existing) return { ok: false, reason: 'not_found' };
      return applyEdit(existing);
    }
    if (services.length >= SERVICE_ID_MAX) return { ok: false, reason: 'conflict' };
    // A destination is identified by its template plus endpoint and bank: the
    // same destination entered again edits the existing entry rather than
    // silently duplicating it. Two different banks of the same template are
    // two isolated destinations and stay separate.
    const duplicate = services.find(
      (service) =>
        service.serviceId === draft.serviceId &&
        service.endpoint === draft.endpoint &&
        service.bank === draft.bank,
    );
    if (duplicate) return applyEdit(duplicate);
    const created: StoredMemoryService = StoredServiceSchema.parse({
      configId: randomUUID(),
      serviceId: draft.serviceId,
      displayName: draft.displayName,
      endpoint: draft.endpoint,
      bank: draft.bank,
      toolMap,
      credentialConfigured: options.credentialConfigured,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      verifiedAt: null,
      verification: 'unverified',
    });
    await this.saveRaw(owner, [...services, created]);
    return { ok: true, value: toPublicServiceConfig(created) };
  }

  async remove(owner: MemoryServiceOwner, configId: string): Promise<'ok' | 'not_found'> {
    const services = await this.loadRaw(owner);
    if (!services.some((service) => service.configId === configId)) return 'not_found';
    await this.saveRaw(
      owner,
      services.filter((service) => service.configId !== configId),
    );
    return 'ok';
  }

  /** Record a successful verification against the current revision. */
  async markVerified(
    owner: MemoryServiceOwner,
    configId: string,
    revision: number,
  ): Promise<MemoryServiceConfig | null> {
    const services = await this.loadRaw(owner);
    const index = services.findIndex((service) => service.configId === configId);
    if (index < 0) return null;
    const existing = services[index]!;
    // A probe result for an older revision must not verify a changed target.
    if (existing.revision !== revision) return null;
    const updated: StoredMemoryService = StoredServiceSchema.parse({
      ...existing,
      verifiedAt: this.now(),
      verification: 'verified',
    });
    await this.saveRaw(
      owner,
      services.map((service, i) => (i === index ? updated : service)),
    );
    return toPublicServiceConfig(updated);
  }
}
