import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { PluginManifestSchema, type PluginManifest } from '@memoflow/plugin-contracts';

export interface PluginInstallation {
  manifest: PluginManifest;
  repository: string;
  codeDirectory: string;
  state: 'disabled' | 'enabled';
  generation: number;
}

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
      if (manifest.id !== row.id) throw new Error('INVALID_INSTALLATION');
      await this.save({
        ...stored,
        manifest,
        state: 'disabled',
        generation: stored.generation + 1,
      });
    }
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
            JSON.stringify(dataset),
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
