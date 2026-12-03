import type { PlatformContextService, ContextWrite, ContextFilter } from '@memoflow/ai';
import type { PluginManifest } from '@memoflow/plugin-contracts';

/** Dataset semantics stay with the plugin; the host owns confirmation and storage access. */
export class PluginContextHost {
  constructor(
    private readonly manifest: PluginManifest,
    private readonly service: PlatformContextService,
    private readonly confirm: (input: ContextWrite) => Promise<boolean>,
  ) {}
  private dataset(id: string) {
    const dataset = this.manifest.context.datasets.find((item) => item.id === id);
    if (!dataset) throw new Error('NOT_AUTHORIZED');
    return dataset;
  }
  search(query: string, filter: ContextFilter, limit?: number) {
    this.dataset(filter.datasetId);
    return this.service.search(query, filter, limit);
  }
  async write(input: ContextWrite) {
    const dataset = this.dataset(input.document.datasetId);
    if (
      !dataset.objectTypes.includes(input.document.objectType) ||
      !dataset.layers.includes(input.document.layer)
    )
      throw new Error('INVALID_INPUT');
    if (!(await this.confirm(input))) throw new Error('NOT_AUTHORIZED');
    return this.service.write(input);
  }
}
