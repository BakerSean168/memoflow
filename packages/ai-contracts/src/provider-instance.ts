/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/providerInstance.ts and packages/contracts/src/secretReference.ts.
 */
import { z } from 'zod';
import {
  NonBlankStringSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';

const PROVIDER_SLUG_MAX_CHARS = 64;
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export const ProviderDriverKindSchema = TrimmedNonEmptyStringSchema.max(PROVIDER_SLUG_MAX_CHARS)
  .regex(PROVIDER_SLUG_PATTERN)
  .transform((value) => value as string & { readonly __brand: 'ProviderDriverKind' });
export type ProviderDriverKind = z.infer<typeof ProviderDriverKindSchema>;

export function isProviderDriverKind(value: unknown): value is ProviderDriverKind {
  return ProviderDriverKindSchema.safeParse(value).success;
}

export const ProviderInstanceIdSchema = TrimmedNonEmptyStringSchema.max(PROVIDER_SLUG_MAX_CHARS)
  .regex(PROVIDER_SLUG_PATTERN)
  .transform((value) => value as string & { readonly __brand: 'ProviderInstanceId' });
export type ProviderInstanceId = z.infer<typeof ProviderInstanceIdSchema>;

export const ProviderInstanceEnvironmentVariableNameSchema = TrimmedNonEmptyStringSchema.max(
  ENVIRONMENT_VARIABLE_NAME_MAX_CHARS,
).regex(ENVIRONMENT_VARIABLE_NAME_PATTERN);
export type ProviderInstanceEnvironmentVariableName = z.infer<
  typeof ProviderInstanceEnvironmentVariableNameSchema
>;

export const SecretReferenceSchema = z.object({
  provider: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
    .transform((value) => value as string & { readonly __brand: 'SecretProviderId' }),
  reference: TrimmedNonEmptyStringSchema.max(1024).regex(/^[^\r\n]+$/),
});
export type SecretReference = z.infer<typeof SecretReferenceSchema>;

export function isSecretReference(value: unknown): value is SecretReference {
  return SecretReferenceSchema.safeParse(value).success;
}

const StoredProviderInstanceEnvironmentVariableSchema = z.object({
  name: ProviderInstanceEnvironmentVariableNameSchema,
  value: z.string().default(''),
  sensitive: z.boolean().default(false),
  valueRedacted: z.boolean().optional(),
  secret: SecretReferenceSchema.optional(),
});

export const ProviderInstanceEnvironmentVariableSchema = StoredProviderInstanceEnvironmentVariableSchema.transform(
  ({ secret, ...variable }) =>
    secret === undefined ? variable : { ...variable, value: secret, sensitive: true },
);
export type ProviderInstanceEnvironmentVariable = z.infer<
  typeof ProviderInstanceEnvironmentVariableSchema
>;

export const ProviderInstanceEnvironmentSchema = z.array(
  ProviderInstanceEnvironmentVariableSchema,
);
export type ProviderInstanceEnvironment = z.infer<typeof ProviderInstanceEnvironmentSchema>;

export type ResolvedProviderInstanceEnvironment = ReadonlyArray<
  Omit<ProviderInstanceEnvironmentVariable, 'value'> & { readonly value: string }
>;

export const ProviderUsageAccessSchema = z.enum(['allowed', 'denied']);
export type ProviderUsageAccess = z.infer<typeof ProviderUsageAccessSchema>;

export const ProviderInstanceConfigSchema = z.object({
  driver: ProviderDriverKindSchema,
  displayName: TrimmedNonEmptyStringSchema.optional(),
  accentColor: TrimmedNonEmptyStringSchema.optional(),
  environment: ProviderInstanceEnvironmentSchema.optional(),
  enabled: z.boolean().optional(),
  usageAccess: ProviderUsageAccessSchema.optional(),
  config: z.unknown().optional(),
});
export type ProviderInstanceConfig = z.infer<typeof ProviderInstanceConfigSchema>;

export const withProviderUsageAccess = (
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  usageAccess: ProviderUsageAccess,
): ProviderInstanceConfig => ({ ...(instance ?? { driver }), usageAccess });

export const ProviderInstanceMutationSchema = z.union([
  z.object({
    operation: z.literal('create'),
    instanceId: ProviderInstanceIdSchema,
    instance: ProviderInstanceConfigSchema,
  }),
  z.object({
    operation: z.literal('upsert'),
    instanceId: ProviderInstanceIdSchema,
    instance: ProviderInstanceConfigSchema,
  }),
  z.object({
    operation: z.literal('remove'),
    instanceId: ProviderInstanceIdSchema,
  }),
]);
export type ProviderInstanceMutation = z.infer<typeof ProviderInstanceMutationSchema>;

export const ProviderInstanceConfigMapSchema = z.record(
  ProviderInstanceIdSchema,
  ProviderInstanceConfigSchema,
);
export type ProviderInstanceConfigMap = z.infer<typeof ProviderInstanceConfigMapSchema>;

export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  driver as unknown as ProviderInstanceId;

export { NonBlankStringSchema };
