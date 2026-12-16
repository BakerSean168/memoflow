// T3 Code 1019012e5 (MIT), packages/shared/src/model.ts and
// packages/provider-core/src/server/snapshotProbe.ts. Native DTOs use id for
// slug and preserve only capabilities reported by the native driver.
import type { LocalAgentConnectionInput, LocalAgentModel } from './local-agent.dto';

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== 'string') {
    return null;
  }

  return model.trim() || null;
}

export function readCustomModelEntries(value: unknown): CustomModelDefinition[] {
  if (!Array.isArray(value)) return [];
  const entries: CustomModelDefinition[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const record =
      typeof raw === 'string'
        ? { slug: raw }
        : raw !== null && typeof raw === 'object'
          ? (raw as { slug?: unknown; name?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === 'string' ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === 'string' ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    entries.push({ slug, name });
  }
  return entries;
}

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
