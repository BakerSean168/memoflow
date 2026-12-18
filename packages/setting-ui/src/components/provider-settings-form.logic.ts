/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/web/src/components/settings/ProviderSettingsForm.tsx (pure helpers).
 *
 * Effect Schema annotations are read from MemoFlow's zod field metadata attached in
 * `@memoflow/ai-contracts`.
 */
import {
  acceptsSecretReference,
  AcpRegistrySettingsSchema,
  ClaudeSettingsSchema,
  CodexSettingsSchema,
  isSecretSetting,
  OpenCodeSettingsSchema,
  PiSettingsSchema,
  providerSettingFieldAnnotations,
  providerSettingsFormSchema,
  type ProviderSettingsFormAnnotation,
  type ProviderSettingsFormControl,
  type ProviderSettingsFormOption,
  type ProviderSettingsFormSchemaAnnotation,
  type ProviderInstanceConfig,
} from '@memoflow/ai-contracts';

export interface SettingsFormDefinition {
  readonly settingsSchema: unknown;
  readonly driverKind?: string | undefined;
  readonly label?: string | undefined;
}

const PROVIDER_SETTINGS_DEFINITIONS: Readonly<Record<string, SettingsFormDefinition>> = {
  codex: { driverKind: 'codex', label: 'Codex', settingsSchema: CodexSettingsSchema },
  claudeAgent: {
    driverKind: 'claudeAgent',
    label: 'Claude',
    settingsSchema: ClaudeSettingsSchema,
  },
  pi: { driverKind: 'pi', label: 'Pi', settingsSchema: PiSettingsSchema },
  opencode: { driverKind: 'opencode', label: 'OpenCode', settingsSchema: OpenCodeSettingsSchema },
  acpRegistry: {
    driverKind: 'acpRegistry',
    label: 'ACP Registry',
    settingsSchema: AcpRegistrySettingsSchema,
  },
};

export function providerSettingsDefinitionFor(
  driverKind: string | undefined,
): SettingsFormDefinition | undefined {
  return driverKind ? PROVIDER_SETTINGS_DEFINITIONS[driverKind] : undefined;
}

export interface ProviderSettingsFieldModel {
  readonly key: string;
  readonly control: ProviderSettingsFormControl;
  readonly label: string;
  readonly description?: string | undefined;
  readonly descriptionLink?: ProviderSettingsFormAnnotation['descriptionLink'];
  readonly placeholder?: string | undefined;
  readonly clearWhenEmpty: 'omit' | 'persist';
  readonly secret?: boolean | undefined;
  readonly acceptsSecretReference?: boolean | undefined;
  readonly defaultBooleanValue?: boolean | undefined;
  readonly accepts?: ((value: string) => boolean) | undefined;
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
}

const PACKAGE_FIELD_TEXT: ReadonlyMap<string, string> = new Map([
  ['Binary path', 'Binary path'],
  ['CODEX_HOME path', 'CODEX_HOME path'],
  ['Shadow home path', 'Shadow home path'],
  ['Launch arguments', 'Launch arguments'],
  ['CLAUDE_CONFIG_DIR path', 'CLAUDE_CONFIG_DIR path'],
  ['Auto-compact after', 'Auto-compact after'],
  ['Compact idle threads', 'Compact idle threads'],
  ['Sign-in method', 'Sign-in method'],
  ['API key', 'API key'],
  ['GCP project', 'GCP project'],
  ['GCP location', 'GCP location'],
  ['ACP source', 'ACP source'],
  ['Registry agent ID', 'Registry agent ID'],
  ['Executable override', 'Executable override'],
  ['Authentication method', 'Authentication method'],
  ['Server URL', 'Server URL'],
  ['Server password', 'Server password'],
  ['Optional', 'Optional'],
  ['Automatic', 'Automatic'],
  ['Registry default', 'Registry default'],
  ['When you return', 'When you return'],
  ['Before the cache expires (beta)', 'Before the cache expires (beta)'],
  ['Never', 'Never'],
  ['Use default', 'Use default'],
  ['Google account', 'Google account'],
  ['Gemini API key', 'Gemini API key'],
  ['Local command', 'Local command'],
]);

function titleizeFieldKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/^./, (char) => char.toUpperCase());
}

function fieldTitle(fieldSchema: unknown): string | undefined {
  return providerSettingFieldAnnotations(fieldSchema)?.title;
}

function fieldDescription(fieldSchema: unknown): string | undefined {
  return providerSettingFieldAnnotations(fieldSchema)?.description;
}

function readProviderSettingsFormAnnotation(fieldSchema: unknown): ProviderSettingsFormAnnotation {
  return providerSettingFieldAnnotations(fieldSchema)?.providerSettingsForm ?? {};
}

function readProviderSettingsFormSchemaAnnotation(
  definition: SettingsFormDefinition,
): ProviderSettingsFormSchemaAnnotation {
  return providerSettingsFormSchema(definition.settingsSchema as object) ?? {};
}

function readFieldBooleanDefault(fieldSchema: unknown): boolean | undefined {
  const schema = fieldSchema as {
    safeParse?: (value: unknown) => { success: boolean; data?: unknown };
  };
  const decoded = schema.safeParse?.(undefined);
  return decoded?.success && typeof decoded.data === 'boolean' ? decoded.data : undefined;
}

function fieldAcceptsString(fieldSchema: unknown): (value: string) => boolean {
  const schema = fieldSchema as { safeParse?: (value: unknown) => { success: boolean } };
  return (value) => schema.safeParse?.(value).success !== false;
}

function packageFieldText(text: string): string {
  return PACKAGE_FIELD_TEXT.get(text) ?? text;
}

function readProviderConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== 'object') return '';
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function readSelectValue(
  config: unknown,
  key: string,
  options: ReadonlyArray<ProviderSettingsFormOption> | undefined,
): string {
  return readProviderConfigString(config, key) || (options?.[0]?.value ?? '');
}

function hasConfiguredValue(config: unknown, key: string): boolean {
  if (config === null || typeof config !== 'object') return false;
  const value = (config as Record<string, unknown>)[key];
  return value !== undefined && value !== '';
}

export function deriveProviderSettingsFields(
  definition: SettingsFormDefinition,
  value?: unknown,
  resolve: (text: string) => string = (text) => text,
): ReadonlyArray<ProviderSettingsFieldModel> {
  const isLocalAcp =
    definition.driverKind === 'acpRegistry' &&
    readProviderConfigString(value, 'source') === 'local';
  const schemaAnnotation = readProviderSettingsFormSchemaAnnotation(definition);
  const orderedKeys = new Map(
    (schemaAnnotation.order ?? []).map((key, index) => [key, index] as const),
  );
  const orderFallbackOffset = orderedKeys.size;
  const shape = (definition.settingsSchema as { shape?: Record<string, unknown> }).shape ?? {};

  const entries: Array<{ key: string; index: number }> = Object.keys(shape).map((key, index) => ({
    key,
    index,
  }));
  return [...entries]
    .sort(
      (left, right) =>
        (orderedKeys.get(left.key) ?? orderFallbackOffset + left.index) -
        (orderedKeys.get(right.key) ?? orderFallbackOffset + right.index),
    )
    .flatMap(({ key }) => {
      const fieldSchema = shape[key];
      const formAnnotation = readProviderSettingsFormAnnotation(fieldSchema);
      if (formAnnotation.hidden) return [];
      const visibleWhen = formAnnotation.visibleWhen;
      const controller = visibleWhen === undefined ? undefined : shape[visibleWhen.field];
      if (
        visibleWhen !== undefined &&
        value !== undefined &&
        !hasConfiguredValue(value, key) &&
        !visibleWhen.values.includes(
          readSelectValue(
            value,
            visibleWhen.field,
            controller && readProviderSettingsFormAnnotation(controller).options
              ? readProviderSettingsFormAnnotation(controller).options
              : undefined,
          ),
        )
      ) {
        return [];
      }
      if (isLocalAcp && key !== 'source' && key !== 'commandPath') return [];

      const annotatedTitle = fieldTitle(fieldSchema);
      const annotatedDescription = fieldDescription(fieldSchema);
      return [
        {
          key,
          control: formAnnotation.control ?? 'text',
          label:
            isLocalAcp && key === 'commandPath'
              ? resolve('Executable')
              : annotatedTitle !== undefined
                ? resolve(packageFieldText(annotatedTitle))
                : titleizeFieldKey(key),
          ...(isLocalAcp && key === 'commandPath'
            ? { description: resolve('Executable name or path on this environment.') }
            : annotatedDescription !== undefined
              ? { description: resolve(packageFieldText(annotatedDescription)) }
              : {}),
          ...(isLocalAcp && key === 'commandPath'
            ? { placeholder: resolve('e.g. dsh') }
            : formAnnotation.placeholder !== undefined
              ? { placeholder: resolve(packageFieldText(formAnnotation.placeholder)) }
              : {}),
          clearWhenEmpty: formAnnotation.clearWhenEmpty ?? 'omit',
          ...(formAnnotation.descriptionLink
            ? {
                descriptionLink: {
                  label: resolve(packageFieldText(formAnnotation.descriptionLink.label)),
                  href: formAnnotation.descriptionLink.href,
                },
              }
            : {}),
          ...(isSecretSetting(fieldSchema as never) ? { secret: true } : {}),
          ...(acceptsSecretReference(fieldSchema) ? { acceptsSecretReference: true } : {}),
          ...(formAnnotation.control === 'switch'
            ? { defaultBooleanValue: readFieldBooleanDefault(fieldSchema) }
            : {}),
          accepts: fieldAcceptsString(fieldSchema),
          ...(formAnnotation.control === 'select' && formAnnotation.options
            ? {
                options: formAnnotation.options.map((option) => ({
                  ...option,
                  label: resolve(packageFieldText(option.label)),
                })),
              }
            : {}),
        } satisfies ProviderSettingsFieldModel,
      ];
    });
}

let commandArgumentDraftId = 0;

export interface RowsDraft<V, R> {
  readonly rows: ReadonlyArray<R>;
  readonly seen: V;
  readonly lastPublished: V | undefined;
}

export function seedRowsDraft<V, R>(
  value: V,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  return { rows: toRows(value), seen: value, lastPublished: undefined };
}

export function reconcileRowsDraft<V, R>(
  draft: RowsDraft<V, R>,
  incoming: V,
  equal: (left: V, right: V) => boolean,
  toRows: (value: V) => ReadonlyArray<R>,
): RowsDraft<V, R> {
  if (draft.seen === incoming || equal(draft.seen, incoming)) return draft;
  const echo = draft.lastPublished !== undefined && equal(draft.lastPublished, incoming);
  return { rows: echo ? draft.rows : toRows(incoming), seen: incoming, lastPublished: undefined };
}

export const makeCommandArgumentDraftRow = (value: string) => ({
  id: `provider-argument-${commandArgumentDraftId++}`,
  value,
});

export function toCommandArgumentRows(
  args: ReadonlyArray<string>,
  previousRows: ReadonlyArray<{ readonly id: string; readonly value: string }> = [],
) {
  const count = (values: ReadonlyArray<string>, value: string) =>
    values.filter((candidate) => candidate === value).length;
  const previousValues = previousRows.map((row) => row.value);
  const unclaimed = previousRows.filter(
    (row) => count(previousValues, row.value) <= count(args, row.value),
  );
  return args.map((value) => {
    const match = unclaimed.findIndex((row) => row.value === value);
    const [previous] = match < 0 ? [] : unclaimed.splice(match, 1);
    return previous === undefined ? makeCommandArgumentDraftRow(value) : { id: previous.id, value };
  });
}

function readProviderConfigBoolean(config: unknown, key: string, defaultValue = false): boolean {
  if (config === null || typeof config !== 'object') return defaultValue;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'boolean' ? value : defaultValue;
}

export function nextProviderConfigWithFieldValue(
  config: unknown,
  field: ProviderSettingsFieldModel,
  value: string | boolean | Record<string, unknown>,
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> =
    config !== null && typeof config === 'object' ? { ...(config as Record<string, unknown>) } : {};

  if (typeof value === 'object') {
    base[field.key] = value;
    return base;
  }

  if (typeof value === 'boolean') {
    const emptyBooleanValue = field.defaultBooleanValue ?? false;
    if (field.clearWhenEmpty === 'omit' && value === emptyBooleanValue) {
      delete base[field.key];
    } else {
      base[field.key] = value;
    }
    return Object.keys(base).length > 0 ? base : undefined;
  }

  const trimmed = value.trim();
  if (field.clearWhenEmpty === 'omit' && trimmed.length === 0) {
    delete base[field.key];
  } else if (field.accepts?.(value) !== false) {
    base[field.key] = value;
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

export function configuredCommandArgs(value: unknown): string[] {
  const configured =
    value !== null && typeof value === 'object'
      ? (value as Record<string, unknown>).commandArgs
      : undefined;
  return Array.isArray(configured)
    ? configured.filter((argument): argument is string => typeof argument === 'string')
    : [];
}

export function providerConfigString(config: unknown, key: string): string | null {
  if (config === null || typeof config !== 'object') return null;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function providerInstanceDraftFromNativeConfig(input: {
  readonly driver: string;
  readonly executablePath?: string | undefined;
  readonly homePath?: string | undefined;
  readonly acpLaunch?: ProviderInstanceConfig['config'];
}): Record<string, unknown> {
  if (input.driver === 'custom-acp') {
    const launch = (input.acpLaunch ?? {}) as {
      source?: string;
      registryAgentId?: string;
      authMethodId?: string;
      args?: ReadonlyArray<string>;
    };
    return {
      source: launch.source ?? 'registry',
      agentId: launch.registryAgentId ?? '',
      commandPath: input.executablePath ?? '',
      authMethodId: launch.authMethodId ?? '',
      commandArgs: [...(launch.args ?? [])],
    };
  }
  return {
    binaryPath: input.executablePath ?? '',
    homePath: input.homePath ?? '',
  };
}

export { readProviderConfigBoolean };
