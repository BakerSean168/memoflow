import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  isHostCard,
  PluginGrantSetSchema,
  PluginManifestSchema,
  type PluginCardDescriptor,
  type PluginCardSurface,
  type PluginGrantSet,
  type PluginManifest,
} from '@memoflow/plugin-contracts';

/**
 * A missing installation row is the fifth lifecycle state (`not_installed`).
 * Installed code stays on disk while `installed`/`disabled`; only `enabled`
 * (and the transient `enabling`) may host a running plugin.
 */
export const PLUGIN_LIFECYCLE_STATES = ['installed', 'disabled', 'enabling', 'enabled'] as const;
export type PluginLifecycleState = (typeof PLUGIN_LIFECYCLE_STATES)[number];

export interface PluginInstallation {
  /** Local consent lifetime, independent of process generation and package updates. */
  installationId?: string;
  manifest: PluginManifest;
  repository: string;
  codeDirectory: string;
  state: PluginLifecycleState;
  generation: number;
  /** User intent survives application shutdown independently of the process. */
  desiredEnabled?: boolean;
  /** Host-owned diagnostic; never includes plugin output or private paths. */
  startFailed?: boolean;
}

const isLifecycleState = (value: unknown): value is PluginLifecycleState =>
  typeof value === 'string' && (PLUGIN_LIFECYCLE_STATES as readonly string[]).includes(value);

/** Keeps the manifest's order so the UI list stays stable across writes. */
const orderDeclared = (declared: readonly string[], selected: readonly string[]): string[] => {
  const chosen = new Set(selected);
  return declared.filter((capability) => chosen.has(capability));
};

/** Legacy rows with an enabled process imply an explicit previous enable. */
export function pluginDesiredEnabled(installation: PluginInstallation): boolean {
  return installation.desiredEnabled ?? installation.state === 'enabled';
}

/** Local-only installation metadata; every runtime handle is recreated on load. */
export class PluginRegistry {
  readonly installations = new Map<string, PluginInstallation>();
  /**
   * Explicit user grants, one row per plugin. A missing entry is not "deny":
   * the manifest declaration stays the default so pre-grants-UI plugins keep
   * their previous behavior. Rows are deleted on uninstall.
   */
  readonly grants = new Map<string, PluginGrantSet>();
  private readonly grantListeners = new Set<(pluginId: string) => void>();
  constructor(private readonly db: IElectronDatabase) {}
  /** Host-only notification for memory/contribution invalidation on grant changes. */
  subscribeGrants(listener: (pluginId: string) => void): () => void {
    this.grantListeners.add(listener);
    return () => this.grantListeners.delete(listener);
  }
  private notifyGrants(pluginId: string) {
    for (const listener of [...this.grantListeners]) {
      try {
        listener(pluginId);
      } catch {
        // A failed observer must not roll back a committed grant write.
      }
    }
  }
  async load() {
    const grants = await this.db.getAll<{ plugin_id: string; metadata: string }>(
      'SELECT plugin_id, metadata FROM plugin_grants',
    );
    for (const row of grants) {
      const parsed = PluginGrantSetSchema.safeParse(JSON.parse(row.metadata));
      if (!parsed.success) throw new Error('INVALID_GRANT');
      this.grants.set(row.plugin_id, {
        imports: [...parsed.data.imports],
        exports: [...parsed.data.exports],
      });
    }
    const rows = await this.db.getAll<{ id: string; metadata: string }>(
      'SELECT id, metadata FROM plugin_installations',
    );
    for (const row of rows) {
      const stored = JSON.parse(row.metadata) as PluginInstallation;
      const manifest = PluginManifestSchema.parse(stored.manifest);
      if (manifest.id !== row.id || !isLifecycleState(stored.state))
        throw new Error('INVALID_INSTALLATION');
      await this.persist({
        ...stored,
        installationId: stored.installationId ?? globalThis.crypto.randomUUID(),
        manifest,
        // A previous process/nonce is never reused. Preserve intent, and let
        // the supervisor establish a fresh handle from the verified install.
        desiredEnabled: pluginDesiredEnabled(stored),
        state: stored.state === 'installed' ? 'installed' : 'disabled',
        generation: stored.generation + 1,
      });
    }
  }
  /**
   * The effective grants for one plugin. An explicit row is intersected with
   * the current declaration (a manifest update can never leave a stale grant
   * usable); without a row the full declaration applies.
   */
  grantSetFor(pluginId: string): PluginGrantSet {
    const installation = this.installations.get(pluginId);
    if (!installation) return { imports: [], exports: [] };
    const declaredImports = installation.manifest.capabilities.imports;
    const declaredExports = installation.manifest.capabilities.exports;
    const stored = this.grants.get(pluginId);
    return {
      imports: stored
        ? declaredImports.filter((capability) => stored.imports.includes(capability))
        : [...declaredImports],
      exports: stored
        ? declaredExports.filter((capability) => stored.exports.includes(capability))
        : [...declaredExports],
    };
  }
  grantedImports(pluginId: string): ReadonlySet<string> {
    return new Set(this.grantSetFor(pluginId).imports);
  }
  grantedExports(pluginId: string): ReadonlySet<string> {
    return new Set(this.grantSetFor(pluginId).exports);
  }
  /**
   * Replaces the explicit grant row. Selecting the full declaration removes
   * the row instead of snapshotting it, so a later manifest addition defaults
   * to granted exactly like a plugin that never wrote a subset.
   */
  async saveGrants(pluginId: string, grants: PluginGrantSet) {
    const installation = this.installations.get(pluginId);
    if (!installation) throw new Error('NOT_INSTALLED');
    const declaredImports = installation.manifest.capabilities.imports;
    const declaredExports = installation.manifest.capabilities.exports;
    const imports = orderDeclared(declaredImports, grants.imports);
    const exports = orderDeclared(declaredExports, grants.exports);
    if (
      imports.length !== new Set(grants.imports).size ||
      exports.length !== new Set(grants.exports).size
    )
      throw new Error('GRANT_NOT_DECLARED');
    if (imports.length === declaredImports.length && exports.length === declaredExports.length) {
      await this.db.writeTransaction(async (tx) => {
        await tx.execute('DELETE FROM plugin_grants WHERE plugin_id = ?', [pluginId]);
      });
      this.grants.delete(pluginId);
      this.notifyGrants(pluginId);
      return;
    }
    const metadata = JSON.stringify({ imports, exports });
    await this.db.writeTransaction(async (tx) => {
      // `id` is the implicit table primary key; pinning it to the plugin id
      // makes the write one row per plugin and REPLACE idempotent.
      await tx.execute(
        'INSERT OR REPLACE INTO plugin_grants (id, plugin_id, metadata) VALUES (?, ?, ?)',
        [pluginId, pluginId, metadata],
      );
    });
    this.grants.set(pluginId, { imports, exports });
    this.notifyGrants(pluginId);
  }
  /** Install/update validation uses existing declarations, including disabled plugins. */
  assertDatasetClaims(manifest: PluginManifest) {
    const declared = new Set(manifest.context.datasets.map(({ id }) => id));
    for (const [id, existing] of this.installations) {
      if (
        id !== manifest.id &&
        existing.manifest.context.datasets.some((dataset) => declared.has(dataset.id))
      ) {
        throw new Error('CONFLICT');
      }
    }
  }

  private datasetOwners() {
    const owners = new Map<string, string | null>();
    for (const [pluginId, { manifest }] of this.installations) {
      for (const { id } of manifest.context.datasets) {
        owners.set(id, owners.has(id) ? null : pluginId);
      }
    }
    return owners;
  }

  ownsDataset(pluginId: string, datasetId: string) {
    return this.datasetOwners().get(datasetId) === pluginId;
  }

  /** Disabled plugins stay readable; ambiguous persisted declarations never do. */
  readableDatasets() {
    return [...this.datasetOwners()].flatMap(([id, owner]) => (owner === null ? [] : [id]));
  }
  /**
   * Cards a surface may render: only an enabled installation contributes, so a
   * disabled or unknown plugin yields none. Generation checks stay with the
   * card service, which needs the handle the caller opened.
   */
  cardsForSurface(id: string, surface: PluginCardSurface): readonly PluginCardDescriptor[] {
    const installation = this.installations.get(id);
    if (!installation || installation.state !== 'enabled') return [];
    return installation.manifest.contributes.cards.filter(
      (card): card is PluginCardDescriptor => isHostCard(card) && card.surface === surface,
    );
  }
  async save(installation: PluginInstallation) {
    // Loading a persisted row restores its identity; a reinstall after remove
    // receives a fresh one, so old bindings never transfer by name.
    const current = this.installations.get(installation.manifest.id);
    await this.persist({
      ...installation,
      installationId: current?.installationId ?? globalThis.crypto.randomUUID(),
    });
  }

  private async persist(installation: PluginInstallation) {
    await this.db.writeTransaction(async (tx) => {
      await tx.execute('INSERT OR REPLACE INTO plugin_installations (id, metadata) VALUES (?, ?)', [
        installation.manifest.id,
        JSON.stringify(installation),
      ]);
      // Prune datasets the current manifest no longer declares (upgrade or
      // reinstall), so stale rows never outlive their declaration.
      const declared = installation.manifest.context.datasets.map(
        (dataset) => installation.manifest.id + ':' + dataset.id,
      );
      if (declared.length === 0) {
        await tx.execute('DELETE FROM plugin_datasets WHERE plugin_id = ?', [
          installation.manifest.id,
        ]);
      } else {
        await tx.execute(
          `DELETE FROM plugin_datasets WHERE plugin_id = ? AND id NOT IN (${declared.map(() => '?').join(', ')})`,
          [installation.manifest.id, ...declared],
        );
      }
      for (const dataset of installation.manifest.context.datasets) {
        await tx.execute(
          'INSERT OR REPLACE INTO plugin_datasets (id, plugin_id, metadata) VALUES (?, ?, ?)',
          [
            installation.manifest.id + ':' + dataset.id,
            installation.manifest.id,
            JSON.stringify({ ...dataset, sourceDisabled: installation.state !== 'enabled' }),
          ],
        );
      }
      await tx.execute(
        'INSERT INTO plugin_audit (id, plugin_id, action, created_at) VALUES (?, ?, ?, ?)',
        [globalThis.crypto.randomUUID(), installation.manifest.id, installation.state, Date.now()],
      );
    });
    this.installations.set(installation.manifest.id, installation);
  }
  async remove(id: string) {
    await this.db.writeTransaction(async (tx) => {
      await tx.execute('DELETE FROM plugin_installations WHERE id = ?', [id]);
      await tx.execute('DELETE FROM plugin_grants WHERE plugin_id = ?', [id]);
      await tx.execute('DELETE FROM plugin_datasets WHERE plugin_id = ?', [id]);
    });
    this.installations.delete(id);
    this.grants.delete(id);
    this.notifyGrants(id);
  }
}
