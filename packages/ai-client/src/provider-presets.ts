/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/client-runtime/src/providerClients.ts and
 * packages/provider-core/src/client.ts (framework-free preset catalog;
 * provider-package-only glyph assets land with the UI/preset translation slice).
 */
import { z } from 'zod';
import {
  AcpRegistrySettingsSchema,
  AntigravitySettingsSchema,
  ClaudeSettingsSchema,
  CodexSettingsSchema,
  CursorSettingsSchema,
  FxSettingsSchema,
  KiroSettingsSchema,
  MuseSettingsSchema,
  OpenCodeSettingsSchema,
  PiSettingsSchema,
  ProviderDriverKindSchema,
  isProviderDriverKind,
  type ProviderDriverKind,
} from '@memoflow/ai-contracts';
import { modelShortName } from './model-short-name';

export interface ProviderEnvironmentField {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly placeholder?: string;
  readonly sensitive?: boolean;
}

export interface ProviderClientDefinition {
  readonly driverKind: ProviderDriverKind;
  readonly label: string;
  readonly modelFamilies?: ReadonlyArray<string>;
  readonly settingsSchema: z.ZodType;
  readonly environmentFields?: ReadonlyArray<ProviderEnvironmentField>;
  readonly hasDefaultInstance?: boolean;
  readonly badgeLabel?: string;
  readonly featured?: boolean;
  readonly acpRegistryAgentIds?: ReadonlyArray<string>;
  readonly nativeCommandsShadowSkills?: boolean;
}

export function defineProviderClient<const Definition extends ProviderClientDefinition>(
  definition: Definition,
): Definition {
  return definition;
}

export interface ProviderClientRegistry {
  readonly definitions: ReadonlyArray<ProviderClientDefinition>;
  readonly get: (
    driverKind: ProviderDriverKind | undefined,
  ) => ProviderClientDefinition | undefined;
}

export function makeProviderClientRegistry(
  definitions: ReadonlyArray<ProviderClientDefinition>,
): ProviderClientRegistry {
  const byDriverKind = new Map<ProviderDriverKind, ProviderClientDefinition>();
  for (const definition of definitions) {
    if (byDriverKind.has(definition.driverKind)) {
      throw new Error(`Provider driver '${definition.driverKind}' is defined more than once.`);
    }
    byDriverKind.set(definition.driverKind, definition);
  }
  return {
    definitions,
    get: (driverKind) => (driverKind === undefined ? undefined : byDriverKind.get(driverKind)),
  };
}

const driver = (value: string) => ProviderDriverKindSchema.parse(value);

export const providerClients = makeProviderClientRegistry([
  {
    driverKind: driver('codex'),
    label: 'Codex',
    modelFamilies: ['GPT-', 'GPT '],
    acpRegistryAgentIds: ['codex-acp'],
    settingsSchema: CodexSettingsSchema,
  },
  {
    driverKind: driver('claudeAgent'),
    label: 'Claude',
    modelFamilies: ['Claude '],
    acpRegistryAgentIds: ['claude-acp'],
    settingsSchema: ClaudeSettingsSchema,
  },
  {
    driverKind: driver('cursor'),
    label: 'Grok Build',
    modelFamilies: ['Grok '],
    acpRegistryAgentIds: ['cursor', 'grok-build'],
    settingsSchema: CursorSettingsSchema,
    environmentFields: [
      {
        name: 'CURSOR_API_KEY',
        label: 'Grok Build API key',
        description: 'Optional. Overrides browser sign-in for this provider.',
        placeholder: 'Paste API key',
        sensitive: true,
      },
    ],
  },
  {
    driverKind: driver('fx'),
    label: 'fx',
    featured: false,
    settingsSchema: FxSettingsSchema,
  },
  {
    driverKind: driver('opencode'),
    label: 'OpenCode',
    acpRegistryAgentIds: ['opencode', 'opencode-v2'],
    settingsSchema: OpenCodeSettingsSchema,
  },
  {
    driverKind: driver('antigravity'),
    label: 'Antigravity',
    modelFamilies: ['Gemini '],
    acpRegistryAgentIds: ['antigravity-acp'],
    settingsSchema: AntigravitySettingsSchema,
    nativeCommandsShadowSkills: true,
  },
  {
    driverKind: driver('kiro'),
    label: 'Kiro',
    featured: false,
    badgeLabel: 'Early Access',
    settingsSchema: KiroSettingsSchema,
    environmentFields: [
      {
        name: 'KIRO_API_KEY',
        label: 'Kiro API key',
        description: 'Optional. Signs in without `kiro-cli login` (Kiro Pro and above).',
        placeholder: 'Paste API key',
        sensitive: true,
      },
    ],
  },
  {
    driverKind: driver('muse'),
    label: 'Muse Code',
    modelFamilies: ['Muse '],
    settingsSchema: MuseSettingsSchema,
  },
  {
    driverKind: driver('pi'),
    label: 'Pi',
    acpRegistryAgentIds: ['pi-acp'],
    settingsSchema: PiSettingsSchema,
  },
  {
    driverKind: driver('acpRegistry'),
    label: 'ACP Registry',
    hasDefaultInstance: false,
    settingsSchema: AcpRegistrySettingsSchema,
  },
]);

export function getProviderClient(driverKind: string | null | undefined) {
  return isProviderDriverKind(driverKind) ? providerClients.get(driverKind) : undefined;
}

export function resolveModelShortName(
  model: { readonly name: string; readonly shortName?: string | undefined },
  driverKind: ProviderDriverKind | null | undefined,
): string | undefined {
  if (model.shortName) return model.shortName;
  const families = driverKind ? providerClients.get(driverKind)?.modelFamilies : undefined;
  return modelShortName(model.name, families ?? []);
}
