/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/settings.ts (provider/model settings subset),
 * packages/contracts/src/settingsSecretValue.ts and packages/contracts/src/secretReference.ts.
 *
 * T3 host-application preferences (appearance, preview, browser, speech, git/PR,
 * terminal, connect/relay, device hosts) are intentionally not ported: MemoFlow owns
 * its preference and host surfaces outside the AI engine. Provider/model settings and
 * the pure helpers below stay 1:1 with upstream field names and defaults.
 */
import { z } from 'zod';
import {
  IsoDateTimeSchema,
  NonNegativeIntSchema,
  TrimmedNonEmptyStringSchema,
  TrimmedStringSchema,
} from './base-schemas';
import { CustomModelSettingSchema } from './model';
import {
  ProviderDriverKindSchema,
  ProviderInstanceIdSchema,
  SecretReferenceSchema,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
} from './provider-instance';

export type ProviderSettingsFormControl = 'text' | 'password' | 'textarea' | 'switch' | 'select';

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: 'omit' | 'persist' | undefined;
  readonly descriptionLink?: { readonly label: string; readonly href: string } | undefined;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
  readonly visibleWhen?:
    | { readonly field: string; readonly values: ReadonlyArray<string> }
    | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

const settingsFormSchemaAnnotations = new WeakMap<object, ProviderSettingsFormSchemaAnnotation>();
const secretSettings = new WeakSet<object>();

export interface ProviderSettingFieldAnnotations {
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
  readonly settingsSecret?: boolean | undefined;
  readonly settingsSecretReference?: boolean | undefined;
}

const fieldMetadata = new WeakMap<object, ProviderSettingFieldAnnotations>();

/** Attach upstream-compatible form metadata to a field schema without changing its codec. */
export function annotateProviderSettingField<S>(
  schema: S,
  annotations: ProviderSettingFieldAnnotations,
): S {
  if (schema !== null && typeof schema === 'object') {
    fieldMetadata.set(schema, { ...(fieldMetadata.get(schema) ?? {}), ...annotations });
  }
  return schema;
}

export function providerSettingFieldAnnotations(
  schema: unknown,
): ProviderSettingFieldAnnotations | undefined {
  return schema !== null && typeof schema === 'object' ? fieldMetadata.get(schema) : undefined;
}

export function makeProviderSettingsSchema<Fields extends Record<string, z.ZodTypeAny>>(
  fields: Fields,
  options?: { readonly order?: readonly (keyof Fields & string)[] | undefined },
) {
  const schema = z.object(fields);
  if (options?.order !== undefined) {
    settingsFormSchemaAnnotations.set(schema, { order: [...options.order] });
  }
  return schema;
}

export function providerSettingsFormSchema(
  schema: object,
): ProviderSettingsFormSchemaAnnotation | undefined {
  return settingsFormSchemaAnnotations.get(schema);
}

export function secretSetting<S extends z.ZodType>(schema: S): S {
  secretSettings.add(schema);
  return annotateProviderSettingField(schema, { settingsSecret: true });
}

export function acceptsSecretReference(schema: unknown): boolean {
  return providerSettingFieldAnnotations(schema)?.settingsSecretReference === true;
}

/** A masked form field is a credential too, so none is saved or sent to clients as plain text. */
export function isSecretSetting(schema: z.ZodType): boolean {
  return (
    secretSettings.has(schema) ||
    fieldMetadata.get(schema)?.settingsSecret === true ||
    fieldMetadata.get(schema)?.providerSettingsForm?.control === 'password'
  );
}

export function secretSettingsFields(schema: {
  readonly shape: Readonly<Record<string, z.ZodType>>;
}): ReadonlyArray<string> {
  return Object.entries(schema.shape).flatMap(([field, fieldSchema]) =>
    isSecretSetting(fieldSchema) ? [field] : [],
  );
}

export const SettingsSecretValueSchema = z.union([TrimmedStringSchema, SecretReferenceSchema]);
export type SettingsSecretValue = z.infer<typeof SettingsSecretValueSchema>;

export function containsSecretReference(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (SecretReferenceSchema.safeParse(value).success) return true;
  return Object.values(value).some(containsSecretReference);
}

export function settingsSecretLiteral(value: SettingsSecretValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

export function trimUnescapedCliArgEdges(launchArgs: string): string {
  const start = launchArgs.trimStart();
  const trimmed = start.trimEnd();
  return trimmed.length < start.length && trimmed.endsWith('\\')
    ? start.slice(0, trimmed.length + 1)
    : trimmed;
}

export const CliArgsStringSchema = z.string().transform(trimUnescapedCliArgEdges);

export const makeBinaryPathSetting = (fallback: string) =>
  TrimmedStringSchema.transform((value) => value || fallback).default(fallback);

export const ModelFavoriteSchema = z.object({
  provider: ProviderInstanceIdSchema,
  model: TrimmedNonEmptyStringSchema,
});
export type ModelFavorite = z.infer<typeof ModelFavoriteSchema>;

export const ModelFavoritesSchema = z.array(ModelFavoriteSchema);
export type ModelFavorites = z.infer<typeof ModelFavoritesSchema>;

export const ProviderModelPreferencesSchema = z.record(
  ProviderInstanceIdSchema,
  z.object({
    hiddenModels: z.array(z.string()).default([]),
    modelOrder: z.array(z.string()).default([]),
  }),
);
export type ProviderModelPreferences = z.infer<typeof ProviderModelPreferencesSchema>;

export type ModelPreferences = {
  readonly favorites: ModelFavorites;
  readonly providerModelPreferences: ProviderModelPreferences;
};

const hiddenSetting = { providerSettingsForm: { hidden: true } } as const;

export const CodexSettingsSchema = makeProviderSettingsSchema(
  {
    setupMode: annotateProviderSettingField(
      z.enum(['managed', 'existing']).optional(),
      hiddenSetting,
    ),
    enabled: annotateProviderSettingField(z.boolean().default(true), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('codex'), {
      title: 'Binary path',
      description: 'Path to the Codex binary used by this instance.',
      providerSettingsForm: { placeholder: 'codex', clearWhenEmpty: 'omit' },
    }),
    homePath: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'CODEX_HOME path',
      description: 'Custom Codex home and config directory.',
      providerSettingsForm: { placeholder: '~/.codex', clearWhenEmpty: 'omit' },
    }),
    shadowHomePath: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Shadow home path',
      description:
        'Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.',
      providerSettingsForm: { placeholder: '~/.codex-t3/personal', clearWhenEmpty: 'omit' },
    }),
    launchArgs: annotateProviderSettingField(CliArgsStringSchema.default(''), {
      title: 'Launch arguments',
      description: 'Additional CLI arguments passed to codex app-server on session start.',
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath', 'homePath', 'shadowHomePath', 'launchArgs'] },
);
export type CodexSettings = z.infer<typeof CodexSettingsSchema>;

const CLAUDE_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|[1-9]\d{5}|1000000)$/;

export const IDLE_COMPACTION_MODES = [
  { value: 'onReturn', label: 'When you return' },
  { value: 'beforeCacheExpires', label: 'Before the cache expires (beta)' },
  { value: 'off', label: 'Never' },
] as const;
export const IdleCompactionModeSchema = z.enum(
  IDLE_COMPACTION_MODES.map((mode) => mode.value) as ['onReturn', 'beforeCacheExpires', 'off'],
);
export type IdleCompactionMode = z.infer<typeof IdleCompactionModeSchema>;

const INSTANCE_IDLE_COMPACTION_MODES = [
  { value: 'default', label: 'Use default' },
  ...IDLE_COMPACTION_MODES,
] as const;
const InstanceIdleCompactionSchema = z.enum(
  INSTANCE_IDLE_COMPACTION_MODES.map((mode) => mode.value) as [
    'default',
    'onReturn',
    'beforeCacheExpires',
    'off',
  ],
);

export const ClaudeSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(true), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('claude'), {
      title: 'Binary path',
      description: 'Path to the Claude binary used by this instance.',
      providerSettingsForm: { placeholder: 'claude', clearWhenEmpty: 'omit' },
    }),
    homePath: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'CLAUDE_CONFIG_DIR path',
      description:
        'Custom Claude home and config directory. Keeps .claude.json and .claude separate.',
      providerSettingsForm: { placeholder: '~/.claude', clearWhenEmpty: 'omit' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
    launchArgs: annotateProviderSettingField(z.string().default(''), {
      title: 'Launch arguments',
      description: 'Additional CLI arguments passed on session start.',
      providerSettingsForm: { placeholder: 'e.g. --chrome', clearWhenEmpty: 'omit' },
    }),
    autoCompactWindow: annotateProviderSettingField(
      TrimmedStringSchema.regex(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN).default(''),
      {
        title: 'Auto-compact after',
        description:
          "Compact after 100,000 to 1,000,000 tokens. Leave empty to use Claude's default.",
        providerSettingsForm: { placeholder: 'e.g. 300000', clearWhenEmpty: 'omit' },
      },
    ),
    idleCompaction: annotateProviderSettingField(InstanceIdleCompactionSchema.default('default'), {
      title: 'Compact idle threads',
      description:
        'When to compact an idle thread over 200,000 tokens: after you return, just before its prompt cache expires, or never. Overrides the default in Providers > Advanced.',
      providerSettingsForm: {
        control: 'select',
        options: INSTANCE_IDLE_COMPACTION_MODES,
        clearWhenEmpty: 'omit',
      },
    }),
  },
  {
    order: ['binaryPath', 'homePath', 'autoCompactWindow', 'idleCompaction', 'launchArgs'],
  },
);
export type ClaudeSettings = z.infer<typeof ClaudeSettingsSchema>;

export const ANTIGRAVITY_AUTH_METHODS = [
  { value: 'oauth-personal', label: 'Google account' },
  { value: 'oauth-business', label: 'Gemini Enterprise' },
  { value: 'gemini-api-key', label: 'Gemini API key' },
  { value: 'agent-platform', label: 'Agent Platform (Vertex AI)' },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;
export const AntigravityAuthMethodSchema = z.enum(
  ANTIGRAVITY_AUTH_METHODS.map((method) => method.value) as [
    'oauth-personal',
    'oauth-business',
    'gemini-api-key',
    'agent-platform',
  ],
);
export type AntigravityAuthMethod = z.infer<typeof AntigravityAuthMethodSchema>;

const antigravityGcpFieldVisibility = {
  field: 'authMethod',
  values: ['oauth-business', 'agent-platform'],
} satisfies ProviderSettingsFormAnnotation['visibleWhen'];

export const AntigravitySettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    authMethod: annotateProviderSettingField(
      AntigravityAuthMethodSchema.default('oauth-personal'),
      {
        title: 'Sign-in method',
        description:
          'Google account and Gemini Enterprise use your existing plan. Gemini API key and Agent Platform charge per use to your key or Google Cloud project.',
        providerSettingsForm: {
          control: 'select',
          options: ANTIGRAVITY_AUTH_METHODS,
          clearWhenEmpty: 'omit',
        },
      },
    ),
    apiKey: annotateProviderSettingField(secretSetting(SettingsSecretValueSchema.default('')), {
      title: 'API key',
      description: 'Gemini or Vertex AI express key. Stored separately on the host.',
      settingsSecretReference: true,
      providerSettingsForm: {
        control: 'password',
        placeholder: 'Optional',
        clearWhenEmpty: 'omit',
        visibleWhen: { field: 'authMethod', values: ['gemini-api-key', 'agent-platform'] },
      },
    }),
    gcpProject: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'GCP project',
      description: 'Required for Gemini Enterprise. Agent Platform uses it when no API key is set.',
      providerSettingsForm: {
        placeholder: 'my-project-id',
        clearWhenEmpty: 'omit',
        visibleWhen: antigravityGcpFieldVisibility,
      },
    }),
    gcpLocation: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'GCP location',
      description: 'Region for Gemini Enterprise or Agent Platform.',
      providerSettingsForm: {
        placeholder: 'us-central1',
        clearWhenEmpty: 'omit',
        visibleWhen: antigravityGcpFieldVisibility,
      },
    }),
    binaryPath: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Binary path',
      description: 'Custom ACP executable. Leave empty to select automatically.',
      providerSettingsForm: { placeholder: 'Automatic', clearWhenEmpty: 'persist' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['authMethod', 'apiKey', 'gcpProject', 'gcpLocation', 'binaryPath'] },
);
export type AntigravitySettings = z.infer<typeof AntigravitySettingsSchema>;

export const UsageLimitSourceConfigSchema = z.object({
  kind: z.enum(['cliproxy', 'http']),
  label: TrimmedNonEmptyStringSchema.optional(),
  url: TrimmedNonEmptyStringSchema,
  managementKey: secretSetting(SettingsSecretValueSchema.default('')),
  enabled: z.boolean().default(true),
});
export type UsageLimitSourceConfig = z.infer<typeof UsageLimitSourceConfigSchema>;

export const TextGeneratorKindSchema = z.enum(['openaiCompatible', 'anthropic']);
export type TextGeneratorKind = z.infer<typeof TextGeneratorKindSchema>;

const TextGeneratorBaseUrlSchema = TrimmedNonEmptyStringSchema.max(2048).refine((value) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
});

export const TextGeneratorConfigSchema = z.object({
  kind: TextGeneratorKindSchema,
  label: TrimmedNonEmptyStringSchema.optional(),
  baseUrl: TextGeneratorBaseUrlSchema,
  apiKey: secretSetting(SettingsSecretValueSchema.default('')),
  enabled: z.boolean().default(true),
});
export type TextGeneratorConfig = z.infer<typeof TextGeneratorConfigSchema>;

export const TextGeneratorUpdateSchema = z.object({ update: TextGeneratorConfigSchema });
export type TextGeneratorUpdate = z.infer<typeof TextGeneratorUpdateSchema>;

export const TextGeneratorModelSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  name: TrimmedNonEmptyStringSchema,
});
export type TextGeneratorModel = z.infer<typeof TextGeneratorModelSchema>;

export const ListTextGeneratorModelsInputSchema = z.object({
  id: ProviderInstanceIdSchema,
  config: TextGeneratorConfigSchema.optional(),
  refresh: z.boolean().optional(),
  test: z.boolean().optional(),
  model: TrimmedNonEmptyStringSchema.optional(),
});
export type ListTextGeneratorModelsInput = z.infer<typeof ListTextGeneratorModelsInputSchema>;

export const ListTextGeneratorModelsResultSchema = z.object({
  models: z.array(TextGeneratorModelSchema),
  testedModel: TrimmedNonEmptyStringSchema.optional(),
});
export type ListTextGeneratorModelsResult = z.infer<typeof ListTextGeneratorModelsResultSchema>;

export const TextGeneratorErrorSchema = z.object({
  _tag: z.literal('TextGeneratorError'),
  detail: z.string(),
});
export type TextGeneratorError = z.infer<typeof TextGeneratorErrorSchema>;

export const PiSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('pi'), {
      title: 'Binary path',
      description: 'Path to the Pi coding agent binary.',
      providerSettingsForm: { placeholder: 'pi', clearWhenEmpty: 'omit' },
    }),
    launchArgs: annotateProviderSettingField(z.string().default(''), {
      title: 'Launch arguments',
      description: 'Additional CLI arguments passed to pi --mode rpc on session start.',
      providerSettingsForm: { clearWhenEmpty: 'omit' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath', 'launchArgs'] },
);
export type PiSettings = z.infer<typeof PiSettingsSchema>;

export const OpenCodeSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('opencode'), {
      title: 'Binary path',
      description: 'Path to the OpenCode binary.',
      providerSettingsForm: { placeholder: 'opencode', clearWhenEmpty: 'omit' },
    }),
    serverUrl: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Server URL',
      description: 'Leave blank to let T3 Code spawn the server when needed.',
      providerSettingsForm: { placeholder: 'http://127.0.0.1:4096', clearWhenEmpty: 'omit' },
    }),
    serverPassword: annotateProviderSettingField(
      secretSetting(SettingsSecretValueSchema.default('')),
      {
        title: 'Server password',
        description: 'Stored separately on the host.',
        settingsSecretReference: true,
        providerSettingsForm: {
          control: 'password',
          placeholder: 'Optional',
          clearWhenEmpty: 'omit',
        },
      },
    ),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath', 'serverUrl', 'serverPassword'] },
);
export type OpenCodeSettings = z.infer<typeof OpenCodeSettingsSchema>;

export const CursorSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(TrimmedStringSchema.optional(), hiddenSetting),
    apiEndpoint: annotateProviderSettingField(TrimmedStringSchema.optional(), hiddenSetting),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: [] },
);
export type CursorSettings = z.infer<typeof CursorSettingsSchema>;

export const FxSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('fx'), {
      title: 'Binary path',
      description: 'Path to the fx binary. All fx instances on this machine share its fx login.',
      providerSettingsForm: { placeholder: 'fx', clearWhenEmpty: 'omit' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath'] },
);
export type FxSettings = z.infer<typeof FxSettingsSchema>;

export const KiroSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('kiro-cli'), {
      title: 'Binary path',
      description: 'Path to the Kiro CLI binary.',
      providerSettingsForm: { placeholder: 'kiro-cli', clearWhenEmpty: 'omit' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath'] },
);
export type KiroSettings = z.infer<typeof KiroSettingsSchema>;

export const MuseSettingsSchema = makeProviderSettingsSchema(
  {
    enabled: annotateProviderSettingField(z.boolean().default(false), hiddenSetting),
    binaryPath: annotateProviderSettingField(makeBinaryPathSetting('muse'), {
      title: 'Binary path',
      description:
        'Path to the Muse Code binary on this environment. Sign in with muse login on that host.',
      providerSettingsForm: { placeholder: 'muse', clearWhenEmpty: 'omit' },
    }),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['binaryPath'] },
);
export type MuseSettings = z.infer<typeof MuseSettingsSchema>;

export const AcpRegistryDistributionPreferenceSchema = z.enum(['auto', 'binary', 'npx', 'uvx']);
export type AcpRegistryDistributionPreference = z.infer<
  typeof AcpRegistryDistributionPreferenceSchema
>;

export const AcpRegistrySettingsSchema = makeProviderSettingsSchema(
  {
    source: annotateProviderSettingField(z.enum(['registry', 'local']).default('registry'), {
      title: 'ACP source',
      providerSettingsForm: {
        control: 'select',
        options: [
          { value: 'registry', label: 'ACP Registry' },
          { value: 'local', label: 'Local command' },
        ],
      },
    }),
    enabled: annotateProviderSettingField(z.boolean().default(true), hiddenSetting),
    agentId: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Registry agent ID',
      description: "Agent identifier from the official ACP Registry, for example 'devin'.",
      providerSettingsForm: { placeholder: 'devin', clearWhenEmpty: 'persist' },
    }),
    commandPath: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Executable override',
      description:
        'Executable on this environment. For registry agents, this overrides the distribution executable while keeping its arguments and environment.',
      providerSettingsForm: { placeholder: 'Registry default', clearWhenEmpty: 'omit' },
    }),
    commandArgs: annotateProviderSettingField(z.array(z.string()).default([]), hiddenSetting),
    authMethodId: annotateProviderSettingField(TrimmedStringSchema.default(''), {
      title: 'Authentication method',
      description:
        'Optional ACP authentication method ID. By default, the first agent-managed method is selected.',
      providerSettingsForm: { placeholder: 'auto', clearWhenEmpty: 'omit' },
    }),
    distribution: annotateProviderSettingField(
      AcpRegistryDistributionPreferenceSchema.default('auto'),
      hiddenSetting,
    ),
    customModels: annotateProviderSettingField(
      z.array(CustomModelSettingSchema).default([]),
      hiddenSetting,
    ),
  },
  { order: ['source', 'agentId', 'commandPath', 'authMethodId'] },
);
export type AcpRegistrySettings = z.infer<typeof AcpRegistrySettingsSchema>;

export const CodexMcpToolApprovalSchema = z.object({
  projectId: z
    .string()
    .trim()
    .min(1)
    .transform((value) => value as string & { readonly __brand: 'ProjectId' }),
  instanceId: ProviderInstanceIdSchema,
  server: z.enum(['t3-code', 't3-code-direct']),
  tool: TrimmedNonEmptyStringSchema,
});
export type CodexMcpToolApproval = z.infer<typeof CodexMcpToolApprovalSchema>;

export function codexMcpToolApprovalKey(approval: CodexMcpToolApproval): string {
  return JSON.stringify([approval.projectId, approval.instanceId, approval.server, approval.tool]);
}

export const providerInstanceConfigEnabledFlag = (config: unknown): boolean | undefined => {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return undefined;
  }
  const enabled = (config as { readonly enabled?: unknown }).enabled;
  return typeof enabled === 'boolean' ? enabled : undefined;
};

// Must match each driver's enabled decoding default.
const DEFAULT_DISABLED_PROVIDER_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ['cursor', 'fx', 'kiro', 'muse', 'pi', 'opencode', 'antigravity'].map((driver) =>
    ProviderDriverKindSchema.parse(driver),
  ),
);

const DEFAULT_ENABLED_DEFAULT_INSTANCES: ReadonlySet<ProviderInstanceId> = new Set(
  ['codex', 'claudeAgent'].map((instanceId) => ProviderInstanceIdSchema.parse(instanceId)),
);

const isUnconfiguredDefaultInstanceEnabled = (instanceId: ProviderInstanceId): boolean =>
  DEFAULT_ENABLED_DEFAULT_INSTANCES.has(instanceId);

const defaultEnabledForDriver = (driver: ProviderDriverKind): boolean =>
  !DEFAULT_DISABLED_PROVIDER_DRIVERS.has(driver);

export const resolveProviderInstanceEnabled = (
  instance: Pick<ProviderInstanceConfig, 'driver' | 'enabled' | 'config'>,
): boolean => {
  if (instance.driver === 'grok') return false;
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  if (instance.enabled === false || configEnabled === false) {
    return false;
  }
  return instance.enabled ?? configEnabled ?? defaultEnabledForDriver(instance.driver);
};

type ProviderSettingsSlice = {
  readonly providerInstances: Readonly<Record<string, ProviderInstanceConfig>>;
  readonly projectSettingsOverrides: Readonly<
    Record<
      string,
      { readonly providerInstances?: Readonly<Record<string, { readonly enabled?: boolean }>> }
    >
  >;
};

export const resolveProjectProviderInstanceEnabled = (
  settings: ProviderSettingsSlice,
  projectId: string | null,
  instanceId: ProviderInstanceId,
): boolean => {
  const instanceConfig = Object.prototype.hasOwnProperty.call(
    settings.providerInstances,
    instanceId,
  )
    ? settings.providerInstances[instanceId]
    : undefined;
  if (instanceConfig?.driver === 'grok') return false;
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.enabled;
  if (override !== undefined) return override;
  return instanceConfig !== undefined
    ? resolveProviderInstanceEnabled(instanceConfig)
    : isUnconfiguredDefaultInstanceEnabled(instanceId);
};

export interface ReportedProvider {
  readonly instanceId: ProviderInstanceId;
  readonly driver: string;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly availability?: 'available' | 'unavailable' | undefined;
  readonly auth: { readonly status: string };
}

const reportedLegacyGrokStillRuns = (provider: ReportedProvider): boolean =>
  provider.driver === 'grok' &&
  provider.enabled &&
  provider.installed &&
  provider.availability !== 'unavailable' &&
  provider.auth.status !== 'unauthenticated';

/** Settings enablement, except a live legacy Grok snapshot stays selectable. */
export const resolveReportedProviderEnabled = (
  settings: ProviderSettingsSlice,
  projectId: string | null,
  provider: ReportedProvider,
): boolean => {
  if (!reportedLegacyGrokStillRuns(provider)) {
    return resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId);
  }
  const override =
    projectId === null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId]
          ?.enabled;
  if (override !== undefined) return override;
  const instance = Object.prototype.hasOwnProperty.call(
    settings.providerInstances,
    provider.instanceId,
  )
    ? settings.providerInstances[provider.instanceId]
    : undefined;
  return (
    instance?.enabled !== false && providerInstanceConfigEnabledFlag(instance?.config) !== false
  );
};

export const textGeneratorForSelection = (
  settings: { readonly textGenerators: Readonly<Record<string, TextGeneratorConfig>> },
  instanceId: ProviderInstanceId,
): TextGeneratorConfig | undefined =>
  Object.prototype.hasOwnProperty.call(settings.textGenerators, instanceId)
    ? settings.textGenerators[instanceId]
    : undefined;

export const resolveTextGenerationSelectionEnabled = (
  settings: ProviderSettingsSlice & {
    readonly textGenerators: Readonly<Record<string, TextGeneratorConfig>>;
  },
  projectId: string | null,
  instanceId: ProviderInstanceId,
): boolean =>
  textGeneratorForSelection(settings, instanceId)?.enabled ??
  resolveProjectProviderInstanceEnabled(settings, projectId, instanceId);

type IdleCompactionSettings = {
  readonly compactIdleThreads: boolean | IdleCompactionMode;
  readonly idleCompaction?: IdleCompactionMode | undefined;
};

export const globalIdleCompaction = (settings: IdleCompactionSettings): IdleCompactionMode =>
  settings.idleCompaction ??
  (typeof settings.compactIdleThreads === 'string'
    ? settings.compactIdleThreads
    : settings.compactIdleThreads
      ? 'beforeCacheExpires'
      : 'onReturn');

export const withIdleCompaction = <S extends IdleCompactionSettings>(
  settings: S,
  mode: IdleCompactionMode,
): S => ({ ...settings, idleCompaction: mode, compactIdleThreads: mode === 'beforeCacheExpires' });

export const readsIdleCompactionModes = (settings: IdleCompactionSettings) =>
  settings.idleCompaction !== undefined || typeof settings.compactIdleThreads === 'string';

export const idleCompactionPatch = (settings: IdleCompactionSettings, mode: IdleCompactionMode) =>
  settings.idleCompaction !== undefined
    ? { idleCompaction: mode }
    : readsIdleCompactionModes(settings)
      ? { compactIdleThreads: mode }
      : { compactIdleThreads: mode === 'beforeCacheExpires' };

export const resolveIdleCompaction = (
  settings: Pick<ProviderSettingsSlice, 'providerInstances'> & IdleCompactionSettings,
  instanceId: ProviderInstanceId,
): IdleCompactionMode => {
  const instance = Object.prototype.hasOwnProperty.call(settings.providerInstances, instanceId)
    ? settings.providerInstances[instanceId]
    : undefined;
  const parsedInstanceConfig = ClaudeSettingsSchema.safeParse(instance?.config ?? {});
  const override = parsedInstanceConfig.success
    ? parsedInstanceConfig.data.idleCompaction
    : 'default';
  return override === 'default' ? globalIdleCompaction(settings) : override;
};

export { IsoDateTimeSchema, NonNegativeIntSchema };
