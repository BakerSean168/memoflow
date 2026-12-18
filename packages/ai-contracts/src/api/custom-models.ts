/**
 * MemoFlow adapter: resolves a native provider's discovered model list with the
 * upstream custom-model settings helpers (`packages/contracts/src/model.ts` /
 * `packages/shared/src/model.ts`, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5).
 */
import type { LocalAgentConnectionInput, LocalAgentModel } from './local-agent.dto';
import { readCustomModelEntries } from '../model';

export { normalizeCustomModelSlug, readCustomModelEntries } from '../model';
export type { CustomModelDefinition } from '../model';

export function providerModelsFromSettings(
  builtInModels: LocalAgentModel[],
  customModels: LocalAgentConnectionInput['customModels'],
): LocalAgentModel[] {
  const entries = readCustomModelEntries(customModels);
  if (entries.length === 0) return builtInModels;

  const nameOverrides = new Map(
    entries.filter((entry) => entry.name !== entry.slug).map((entry) => [entry.slug, entry.name]),
  );
  const resolvedBuiltInModels = builtInModels.map((model) => {
    const name = nameOverrides.get(model.id);
    if (!name) return model;
    return { ...model, name };
  });
  const seen = new Set(resolvedBuiltInModels.map((model) => model.id));
  const customEntries: LocalAgentModel[] = [];

  for (const entry of entries) {
    if (seen.has(entry.slug)) {
      continue;
    }
    seen.add(entry.slug);
    customEntries.push({
      id: entry.slug,
      name: entry.name,
      isCustom: true,
    });
  }

  return [...resolvedBuiltInModels, ...customEntries];
}
