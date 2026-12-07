import {
  registerComposerSelectionReporter,
  type ComposerSelectionReporter,
} from '@memoflow/ai-ui';
import { PluginChannels } from '@memoflow/desktop-contracts';
import {
  PLUGIN_SELECTION_ENTITY_KINDS,
  PluginSelectionUpdateSchema,
  type PluginSelectionEntity,
} from '@memoflow/plugin-contracts';
import { getElectronBridge } from '../platform/electron-bridge';

const KINDS = new Set<string>(PLUGIN_SELECTION_ENTITY_KINDS);

function toSelectionEntity(entity: Parameters<ComposerSelectionReporter>[0][number]) {
  if (!KINDS.has(entity.entityType)) return null;
  return {
    kind: entity.entityType,
    id: entity.id,
    ...(entity.label ? { label: entity.label } : {}),
  } as PluginSelectionEntity;
}

/**
 * Desktop half of the composer selection seam. The AI composer already merges
 * explicit references with the auto-added, removable surface object; here they
 * are split back into the two host sources (composer vs. open panel object) and
 * mirrored to Main, which owns the effective set plugins can read.
 */
export function registerPluginSelectionBridge(): () => void {
  const bridge = getElectronBridge();
  if (!bridge) return () => undefined;
  let lastSignature = '';
  const reporter: ComposerSelectionReporter = (entities) => {
    const composer: PluginSelectionEntity[] = [];
    let panel: PluginSelectionEntity | null = null;
    for (const entity of entities) {
      const mapped = toSelectionEntity(entity);
      if (!mapped) continue;
      if (entity.origin === 'surface') panel = mapped;
      else composer.push(mapped);
    }
    const parsed = PluginSelectionUpdateSchema.safeParse({ composer, panel });
    if (!parsed.success) return;
    const signature = JSON.stringify(parsed.data);
    if (signature === lastSignature) return;
    lastSignature = signature;
    void bridge.invoke(PluginChannels.SELECTION_UPDATE, parsed.data).catch(() => undefined);
  };
  return registerComposerSelectionReporter(reporter);
}
