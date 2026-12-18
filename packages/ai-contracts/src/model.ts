/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/model.ts and the pure custom-model helpers from
 * packages/shared/src/model.ts.
 */
import { z } from 'zod';
import {
  forwardCompatibleArraySchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';
import { ProviderDriverKindSchema, type ProviderDriverKind } from './provider-instance';

export const ProviderOptionDescriptorTypeSchema = z.enum(['select', 'boolean']);
export type ProviderOptionDescriptorType = z.infer<typeof ProviderOptionDescriptorTypeSchema>;

export const ProviderOptionChoiceSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  label: TrimmedNonEmptyStringSchema,
  description: TrimmedNonEmptyStringSchema.optional(),
  isDefault: z.boolean().optional(),
});
export type ProviderOptionChoice = z.infer<typeof ProviderOptionChoiceSchema>;

const ProviderOptionDescriptorBase = {
  id: TrimmedNonEmptyStringSchema,
  label: TrimmedNonEmptyStringSchema,
  description: TrimmedNonEmptyStringSchema.optional(),
} as const;

export const SelectProviderOptionDescriptorSchema = z.object({
  ...ProviderOptionDescriptorBase,
  type: z.literal('select'),
  options: z.array(ProviderOptionChoiceSchema),
  currentValue: TrimmedNonEmptyStringSchema.optional(),
  promptInjectedValues: z.array(TrimmedNonEmptyStringSchema).optional(),
  role: z.enum(['reasoning', 'mode']).optional(),
});
export type SelectProviderOptionDescriptor = z.infer<typeof SelectProviderOptionDescriptorSchema>;

export const BooleanProviderOptionDescriptorSchema = z.object({
  ...ProviderOptionDescriptorBase,
  type: z.literal('boolean'),
  currentValue: z.boolean().optional(),
  role: z.literal('mode').optional(),
});
export type BooleanProviderOptionDescriptor = z.infer<typeof BooleanProviderOptionDescriptorSchema>;

export const ProviderOptionDescriptorSchema = z.union([
  SelectProviderOptionDescriptorSchema,
  BooleanProviderOptionDescriptorSchema,
]);
export type ProviderOptionDescriptor = z.infer<typeof ProviderOptionDescriptorSchema>;

export const ProviderOptionSelectionValueSchema = z.union([
  TrimmedNonEmptyStringSchema,
  z.boolean(),
]);
export type ProviderOptionSelectionValue = z.infer<typeof ProviderOptionSelectionValueSchema>;

export const ProviderOptionSelectionSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  value: ProviderOptionSelectionValueSchema,
});
export type ProviderOptionSelection = z.infer<typeof ProviderOptionSelectionSchema>;

export function coerceLegacyOptionsObjectToArray(
  record: Record<string, unknown>,
): ReadonlyArray<ProviderOptionSelection> {
  const entries: Array<ProviderOptionSelection> = [];
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const id = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (id.length === 0) continue;
    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) entries.push({ id, value: trimmed });
    } else if (typeof rawValue === 'boolean') {
      entries.push({ id, value: rawValue });
    }
  }
  return entries;
}

export function canonicalSelectionsToLegacyObject(
  selections: ReadonlyArray<ProviderOptionSelection>,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const { id, value } of selections) {
    out[id] = value;
  }
  return out;
}

const LegacyProviderOptionSelectionsObjectSchema = z.record(z.string(), z.unknown());

export const ProviderOptionSelectionsSchema = z.union([
  z.array(ProviderOptionSelectionSchema),
  LegacyProviderOptionSelectionsObjectSchema.transform(coerceLegacyOptionsObjectToArray),
]);
export type ProviderOptionSelections = z.infer<typeof ProviderOptionSelectionsSchema>;

export const ModelCapabilitiesSchema = z.object({
  optionDescriptors: z.array(ProviderOptionDescriptorSchema).optional(),
  optionProfileId: TrimmedNonEmptyStringSchema.optional(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const ModelCapabilityProfilesSchema = z.record(
  TrimmedNonEmptyStringSchema,
  forwardCompatibleArraySchema(ProviderOptionDescriptorSchema),
);
export type ModelCapabilityProfiles = z.infer<typeof ModelCapabilityProfilesSchema>;

export const CustomModelEntrySchema = z.object({
  slug: TrimmedNonEmptyStringSchema,
  name: TrimmedNonEmptyStringSchema.optional(),
  capabilities: ModelCapabilitiesSchema.optional(),
});
export type CustomModelEntry = z.infer<typeof CustomModelEntrySchema>;

export const CustomModelSettingSchema = z.union([z.string(), CustomModelEntrySchema]);
export type CustomModelSetting = z.infer<typeof CustomModelSettingSchema>;

const CODEX_DRIVER_KIND = ProviderDriverKindSchema.parse('codex');
const CLAUDE_DRIVER_KIND = ProviderDriverKindSchema.parse('claudeAgent');
const CURSOR_DRIVER_KIND = ProviderDriverKindSchema.parse('cursor');
const GROK_DRIVER_KIND = ProviderDriverKindSchema.parse('grok');
const FX_DRIVER_KIND = ProviderDriverKindSchema.parse('fx');
const KIRO_DRIVER_KIND = ProviderDriverKindSchema.parse('kiro');
const MUSE_DRIVER_KIND = ProviderDriverKindSchema.parse('muse');
const PI_DRIVER_KIND = ProviderDriverKindSchema.parse('pi');
const ACP_REGISTRY_DRIVER_KIND = ProviderDriverKindSchema.parse('acpRegistry');
const OPENCODE_DRIVER_KIND = ProviderDriverKindSchema.parse('opencode');

export const DEFAULT_MODEL = 'gpt-6.3-astra';

/** First model present in model/list wins; otherwise use Codex's isDefault. */
export const PREFERRED_DEFAULT_CODEX_MODELS: ReadonlyArray<string> = [
  DEFAULT_MODEL,
  'gpt-6-astra',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
];
export const DEFAULT_TEXT_GENERATION_MODEL = 'gpt-6-luna';
/** The model an Antigravity instance advertises as its default. Never send this ID to ACP. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'antigravity-default';
export const DEFAULT_TEXT_GENERATION_REASONING_EFFORT = 'low';

/** Let Muse pick the account's default model. Never send this ID to Muse. */
export const MUSE_DEFAULT_MODEL = 'default';

export const DEFAULT_MODEL_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [CODEX_DRIVER_KIND]: DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: 'claude-opus-5-5',
  [CURSOR_DRIVER_KIND]: 'auto',
  [FX_DRIVER_KIND]: 'default',
  [KIRO_DRIVER_KIND]: 'default',
  [MUSE_DRIVER_KIND]: MUSE_DEFAULT_MODEL,
  [ACP_REGISTRY_DRIVER_KIND]: 'default',
  [PI_DRIVER_KIND]: 'default',
  [OPENCODE_DRIVER_KIND]: 'openai/gpt-5',
  [ProviderDriverKindSchema.parse('antigravity')]: ANTIGRAVITY_DEFAULT_MODEL,
};

export const DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, string>
> = {
  [CODEX_DRIVER_KIND]: DEFAULT_TEXT_GENERATION_MODEL,
  [ProviderDriverKindSchema.parse('antigravity')]: ANTIGRAVITY_DEFAULT_MODEL,
  [CLAUDE_DRIVER_KIND]: 'claude-haiku-5-5',
  [CURSOR_DRIVER_KIND]: 'composer-2.5',
  [OPENCODE_DRIVER_KIND]: 'opencode/big-pickle',
};

export const MODEL_SLUG_ALIASES_BY_PROVIDER: Partial<
  Record<ProviderDriverKind, Record<string, string>>
> = {
  [CODEX_DRIVER_KIND]: {
    'gpt-5-codex': 'gpt-5.4',
    '5.4': 'gpt-5.4',
    '5.3': 'gpt-5.3-codex',
    'gpt-5.3': 'gpt-5.3-codex',
    '5.3-spark': 'gpt-5.3-codex-spark',
    'gpt-5.3-spark': 'gpt-5.3-codex-spark',
  },
  [CLAUDE_DRIVER_KIND]: {},
  [CURSOR_DRIVER_KIND]: {
    composer: 'composer-2.5',
    'composer-1.5': 'composer-1.5',
    'composer-1': 'composer-1.5',
    'opus-4.6-thinking': 'claude-opus-4-6',
    'opus-4.6': 'claude-opus-4-6',
    'sonnet-4.6-thinking': 'claude-sonnet-4-6',
    'sonnet-4.6': 'claude-sonnet-4-6',
    'opus-4.5-thinking': 'claude-opus-4-5',
    'opus-4.5': 'claude-opus-4-5',
  },
  [OPENCODE_DRIVER_KIND]: {},
};

export const PROVIDER_DISPLAY_NAMES: Partial<Record<ProviderDriverKind, string>> = {
  [ProviderDriverKindSchema.parse('antigravity')]: 'Antigravity',
  [CODEX_DRIVER_KIND]: 'Codex',
  [CLAUDE_DRIVER_KIND]: 'Claude',
  [CURSOR_DRIVER_KIND]: 'Grok Build',
  [GROK_DRIVER_KIND]: 'Grok Build (legacy ACP)',
  [FX_DRIVER_KIND]: 'fx',
  [KIRO_DRIVER_KIND]: 'Kiro',
  [MUSE_DRIVER_KIND]: 'Muse Code',
  [ACP_REGISTRY_DRIVER_KIND]: 'ACP Registry',
  [PI_DRIVER_KIND]: 'Pi',
  [OPENCODE_DRIVER_KIND]: 'OpenCode',
};

export interface CustomModelDefinition {
  readonly slug: string;
  readonly name: string;
  readonly capabilities: ModelCapabilities | null;
}

/** Custom model identifiers are provider-owned, so only trim them; never expand aliases. */
export function normalizeCustomModelSlug(model: string | null | undefined): string | null {
  if (typeof model !== 'string') {
    return null;
  }

  return model.trim() || null;
}

export function createModelCapabilities(input: {
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}): ModelCapabilities {
  return {
    optionDescriptors: input.optionDescriptors.map(cloneDescriptor),
  };
}

export function cloneDescriptor(descriptor: ProviderOptionDescriptor): ProviderOptionDescriptor {
  return descriptor.type === 'select'
    ? {
        ...descriptor,
        options: [...descriptor.options],
        ...(descriptor.promptInjectedValues
          ? { promptInjectedValues: [...descriptor.promptInjectedValues] }
          : {}),
      }
    : { ...descriptor };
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
          ? (raw as { slug?: unknown; name?: unknown; capabilities?: unknown })
          : null;
    if (!record) continue;
    const slug = normalizeCustomModelSlug(typeof record.slug === 'string' ? record.slug : null);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const name =
      (typeof record.name === 'string' ? normalizeCustomModelSlug(record.name) : null) ?? slug;
    const capabilities =
      record.capabilities === undefined || record.capabilities === null
        ? null
        : (() => {
            const parsed = ModelCapabilitiesSchema.safeParse(record.capabilities);
            return parsed.success
              ? createModelCapabilities({
                  optionDescriptors: parsed.data.optionDescriptors ?? [],
                })
              : null;
          })();
    entries.push({ slug, name, capabilities });
  }
  return entries;
}

export function toCustomModelSetting(entry: CustomModelDefinition): CustomModelSetting {
  const descriptors = entry.capabilities?.optionDescriptors ?? [];
  const name = entry.name !== entry.slug ? entry.name : undefined;
  if (!name && descriptors.length === 0) return entry.slug;
  return {
    slug: entry.slug,
    ...(name ? { name } : {}),
    ...(descriptors.length > 0
      ? { capabilities: createModelCapabilities({ optionDescriptors: descriptors }) }
      : {}),
  };
}

export function normalizeModelSlug(
  model: string | null | undefined,
  provider: ProviderDriverKind = CODEX_DRIVER_KIND,
): string | null {
  const trimmed = normalizeCustomModelSlug(model);
  if (!trimmed) {
    return null;
  }

  const aliases = MODEL_SLUG_ALIASES_BY_PROVIDER[provider] ?? {};
  const aliased = Object.prototype.hasOwnProperty.call(aliases, trimmed)
    ? aliases[trimmed]
    : undefined;
  return typeof aliased === 'string' ? aliased : trimmed;
}

export function codexModelFamily(slug: string): string {
  return slug.startsWith('openai.gpt-') ? slug.slice('openai.'.length) : slug;
}

export function formatModelSlugName(slug: string): string {
  const separator = slug.lastIndexOf('/') + 1;
  const prefix = slug.slice(0, separator);
  const name = slug.slice(separator);
  if (/^gpt-\d/i.test(name)) {
    return (
      prefix + name.replace(/^gpt/i, 'GPT').replace(/-([a-z])/g, (_, c) => '-' + c.toUpperCase())
    );
  }
  if (!/^(claude-(opus|sonnet|haiku|fable)|gemini|grok|composer)-\d/i.test(name)) return slug;
  return (
    prefix +
    name
      .replace(/^(claude-[a-z]+-\d+)-(\d{1,2})(?=-|\[|$)/i, '$1.$2')
      .split('-')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ')
  );
}

export interface SelectableModelOption {
  slug: string;
  name: string;
  aliases?: ReadonlyArray<string> | undefined;
}

export function resolveSelectableModel(
  provider: ProviderDriverKind,
  value: string | null | undefined,
  options: ReadonlyArray<SelectableModelOption>,
): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const direct = options.find((option) => option.slug === trimmed);
  if (direct) {
    return direct.slug;
  }

  const byName = options.find((option) => option.name.toLowerCase() === trimmed.toLowerCase());
  if (byName) {
    return byName.slug;
  }

  const byAlias = options.find((option) =>
    option.aliases?.some((alias) => alias.toLowerCase() === trimmed.toLowerCase()),
  );
  if (byAlias) {
    return byAlias.slug;
  }

  const normalized = normalizeModelSlug(trimmed, provider);
  if (!normalized) {
    return null;
  }

  const resolved = options.find((option) => option.slug === normalized);
  return resolved ? resolved.slug : null;
}
