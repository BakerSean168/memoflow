import { promises as fs } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { PluginInstallation } from './plugin-registry';
import type { PluginRuntimeHandle, PluginRuntimeHost } from './plugin-runtime-supervisor';
import type { PluginTool } from './plugin-tool-registry';

const within = (root: string, target: string) => {
  const base = resolve(root);
  const path = resolve(target);
  return path === base || path.startsWith(base + sep);
};

/**
 * Desktop hosting skeleton: owns profile-private plugin data, verified code
 * eviction and dataset source-disabled metadata. Executing iframe UI or a
 * local provider is attached later through `toolsFor`; until then the plugin
 * exposes no tools, but the registry seam and lifecycle are complete.
 */
export class DesktopPluginHost implements PluginRuntimeHost {
  constructor(
    private readonly codeRoot: string,
    private readonly dataRoot: string,
    private readonly db: IElectronDatabase,
    private readonly toolsFor: (
      installation: Readonly<PluginInstallation>,
    ) => readonly PluginTool[] | Promise<readonly PluginTool[]> = () => [],
  ) {}

  private pluginDataDir(pluginId: string) {
    const dir = resolve(this.dataRoot, pluginId);
    if (!within(this.dataRoot, dir) || dir === resolve(this.dataRoot))
      throw new Error('INVALID_PATH');
    return dir;
  }

  async start(installation: Readonly<PluginInstallation>): Promise<PluginRuntimeHandle> {
    const dataDir = this.pluginDataDir(installation.manifest.id);
    // Context is the first slice of plugin data; Markdown truth and indexes
    // live under <pluginDataDir>/context/.
    await fs.mkdir(join(dataDir, 'context'), { recursive: true, mode: 0o700 });
    const tools = await this.toolsFor(installation);
    return { tools, dispose: async () => {} };
  }

  async removeCode(installation: Readonly<PluginInstallation>): Promise<void> {
    if (
      !within(this.codeRoot, installation.codeDirectory) ||
      resolve(installation.codeDirectory) === resolve(this.codeRoot)
    )
      throw new Error('INVALID_PATH');
    await fs.rm(installation.codeDirectory, { recursive: true, force: true });
  }

  async deleteData(pluginId: string): Promise<void> {
    await fs.rm(this.pluginDataDir(pluginId), { recursive: true, force: true });
  }

  async setSourceDisabled(pluginId: string, disabled: boolean): Promise<void> {
    const rows = await this.db.getAll<{ id: string; metadata: string }>(
      'SELECT id, metadata FROM plugin_datasets WHERE plugin_id = ?',
      [pluginId],
    );
    await this.db.writeTransaction(async (tx) => {
      for (const row of rows) {
        const metadata = JSON.parse(row.metadata) as Record<string, unknown>;
        await tx.execute('UPDATE plugin_datasets SET metadata = ? WHERE id = ?', [
          JSON.stringify({ ...metadata, sourceDisabled: disabled }),
          row.id,
        ]);
      }
    });
  }
}
