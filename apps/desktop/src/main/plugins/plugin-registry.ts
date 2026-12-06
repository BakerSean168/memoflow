import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  PluginManifestSchema,
  type PluginCardDescriptor,
  type PluginCardSurface,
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
  manifest: PluginManifest;
  repository: string;
  codeDirectory: string;
  state: PluginLifecycleState;
  generation: number;
}

const isLifecycleState = (value: unknown): value is PluginLifecycleState =>
  typeof value === 'string' && (PLUGIN_LIFECYCLE_STATES as readonly string[]).includes(value);

/** Local-only installation metadata. Enabled processes are never restored implicitly. */
export class PluginRegistry {
  readonly installations = new Map<string, PluginInstallation>();
  constructor(private readonly db: IElectronDatabase) {}
  async load() {
    const rows = await this.db.getAll<{ id: string; metadata: string }>(
      'SELECT id, metadata FROM plugin_installations',
    );
    for (const row of rows) {
      const stored = JSON.parse(row.metadata) as PluginInstallation;
      const manifest = PluginManifestSchema.parse(stored.manifest);
      if (manifest.id !== row.id || !isLifecycleState(stored.state))
        throw new Error('INVALID_INSTALLATION');
      await this.save({
        ...stored,
        manifest,
        // Crash/restart never resurrects a running plugin; an install that was
        // never enabled keeps its `installed` state.
        state: stored.state === 'installed' ? 'installed' : 'disabled',
        generation: stored.generation + 1,
      });
    }
  }
  /** Dataset ids the host AI may read. Disabled plugins stay readable by default. */
  readableDatasets() {
    return [
      ...new Set(
        [...this.installations.values()].flatMap((installation) =>
          installation.manifest.context.datasets.map((dataset) => dataset.id),
        ),
      ),
    ];
  }
  /**
   * Cards a surface may render: only an enabled installation contributes, so a
   * disabled or unknown plugin yields none. Generation checks stay with the
   * card service, which needs the handle the caller opened.
   */
  cardsForSurface(id: string, surface: PluginCardSurface): readonly PluginCardDescriptor[] {
    const installation = this.installations.get(id);
    if (!installation || installation.state !== 'enabled') return [];
    return installation.manifest.contributes.cards.filter((card) => card.surface === surface);
  }
  async save(installation: PluginInstallation) {
    await this.db.writeTransaction(async (tx) => {
      await tx.execute('INSERT OR REPLACE INTO plugin_installations (id, metadata) VALUES (?, ?)', [
        installation.manifest.id,
        JSON.stringify(installation),
      ]);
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
    });
    this.installations.delete(id);
  }
}
