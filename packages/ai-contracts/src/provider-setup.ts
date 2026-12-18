/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/providerSetup.ts.
 */
import { z } from 'zod';
import {
  EnvironmentIdSchema,
  forwardCompatibleArraySchema,
  forwardCompatibleOptionalSchema,
  IsoDateTimeSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';
import { ProviderDriverKindSchema, ProviderInstanceIdSchema } from './provider-instance';

export const ProviderSetupInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
});
export type ProviderSetupInput = z.infer<typeof ProviderSetupInputSchema>;

const SetupOperationIdSchema = TrimmedNonEmptyStringSchema.max(128);
export const SignInUrlSchema = TrimmedNonEmptyStringSchema.max(16_384).regex(/^https?:\/\//i);
export type SignInUrl = z.infer<typeof SignInUrlSchema>;

export const ProviderAuthMethodSchema = z.object({
  id: SetupOperationIdSchema,
  accountEmail: TrimmedNonEmptyStringSchema.optional(),
  canRemove: z.boolean().optional(),
  name: TrimmedNonEmptyStringSchema,
  description: z.string().nullable(),
  type: z.enum(['agent', 'terminal', 'credentials']),
});
export type ProviderAuthMethod = z.infer<typeof ProviderAuthMethodSchema>;

export const ProviderAuthInteractionSchema = z.union([
  z.object({
    type: z.literal('browser'),
    id: SetupOperationIdSchema,
    url: SignInUrlSchema,
    requiresConsent: z.boolean(),
    acceptsCallback: z.boolean().optional(),
    callbackKind: z.enum(['url', 'code']).optional(),
  }),
  z.object({
    type: z.literal('deviceCode'),
    id: SetupOperationIdSchema,
    url: SignInUrlSchema,
    userCode: TrimmedNonEmptyStringSchema.max(256),
  }),
  z.object({
    type: z.literal('terminal'),
    id: SetupOperationIdSchema,
    output: z.string().max(16_384),
    outputOffset: z.number().int().min(0).optional(),
  }),
  z.object({
    type: z.literal('credentials'),
    id: SetupOperationIdSchema,
    fields: z
      .array(
        z.object({
          name: SetupOperationIdSchema,
          label: TrimmedNonEmptyStringSchema,
          secret: z.boolean(),
        }),
      )
      .max(16),
  }),
]);
export type ProviderAuthInteraction = z.infer<typeof ProviderAuthInteractionSchema>;

export const ProviderAuthResponseSchema = z.union([
  z.object({
    type: z.literal('browser'),
    action: z.enum(['accept', 'decline']),
  }),
  z.object({
    type: z.literal('terminal'),
    data: z.string().max(4_096),
    binary: z.boolean().optional(),
    size: z
      .object({
        cols: z.number().int().min(1).max(500),
        rows: z.number().int().min(1).max(200),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('credentials'),
    values: z
      .record(SetupOperationIdSchema, z.string().max(16_384))
      .refine((values) => Object.keys(values).length <= 16),
  }),
]);
export type ProviderAuthResponse = z.infer<typeof ProviderAuthResponseSchema>;

export const ProviderAuthStartInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  methodId: SetupOperationIdSchema.optional(),
  returnUrl: z.string().optional(),
  callbackMode: z.enum(['server', 'client']).optional(),
});
export type ProviderAuthStartInput = z.infer<typeof ProviderAuthStartInputSchema>;

export const ProviderAuthRemoveMethodInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  methodId: SetupOperationIdSchema,
});

export const ProviderAuthRespondInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  flowId: SetupOperationIdSchema,
  interactionId: SetupOperationIdSchema,
  response: ProviderAuthResponseSchema,
});
export type ProviderAuthRespondInput = z.infer<typeof ProviderAuthRespondInputSchema>;

export const ProviderAuthStateSchema = z
  .object({
    instanceId: ProviderInstanceIdSchema,
    phase: z.enum([
      'idle',
      'starting',
      'waiting',
      'verifying',
      'succeeded',
      'failed',
      'cancelled',
    ]),
    flowId: SetupOperationIdSchema.nullable(),
    authorizationUrl: SignInUrlSchema.nullable(),
    expiresAt: IsoDateTimeSchema.nullable(),
    message: z.string().nullable(),
    methods: forwardCompatibleArraySchema(ProviderAuthMethodSchema)
      .refine((methods) => methods.length <= 32)
      .optional(),
    interaction: forwardCompatibleOptionalSchema(
      ProviderAuthInteractionSchema.nullable(),
    ),
    credentialOwner: forwardCompatibleOptionalSchema(z.enum(['provider', 't3'])),
  })
  .transform((value) => {
    const next = { ...value };
    if (next.interaction === undefined) delete next.interaction;
    if (next.credentialOwner === undefined) delete next.credentialOwner;
    return next;
  });
export type ProviderAuthState = z.infer<typeof ProviderAuthStateSchema>;

export const ProviderAuthCompleteInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  flowId: SetupOperationIdSchema,
  callbackUrl: TrimmedNonEmptyStringSchema.max(16_384),
});
export type ProviderAuthCompleteInput = z.infer<typeof ProviderAuthCompleteInputSchema>;

export const ProviderAuthCancelInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  flowId: SetupOperationIdSchema,
});

const ByteCountSchema = z.number().int().min(0);

export const ProviderInstallStateSchema = z.object({
  driver: ProviderDriverKindSchema,
  operationId: SetupOperationIdSchema.nullable(),
  phase: z.enum([
    'idle',
    'downloading',
    'extracting',
    'verifying',
    'succeeded',
    'failed',
    'cancelled',
  ]),
  downloadedBytes: ByteCountSchema,
  totalBytes: ByteCountSchema.nullable(),
  version: TrimmedNonEmptyStringSchema.nullable(),
  installedVersion: TrimmedNonEmptyStringSchema.nullable(),
  executablePath: TrimmedNonEmptyStringSchema.nullable().optional(),
  source: z.enum(['managed', 'local']).nullable().optional(),
  canRemove: z.boolean(),
  message: z.string().nullable(),
});
export type ProviderInstallState = z.infer<typeof ProviderInstallStateSchema>;

export const ProviderInstallCancelInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  operationId: SetupOperationIdSchema,
});
export type ProviderInstallCancelInput = z.infer<typeof ProviderInstallCancelInputSchema>;

export const ProviderSetupErrorSchema = z.object({
  _tag: z.literal('ProviderSetupError'),
  instanceId: ProviderInstanceIdSchema,
  operation: z.string(),
  detail: z.string(),
  cause: z.unknown().optional(),
});
export type ProviderSetupError = z.infer<typeof ProviderSetupErrorSchema>;

export const ChatGptReconnectProfileSchema = z.object({
  clientId: z.string().regex(/^oaiapp_[\w-]+$/u),
  subject: z.string().optional(),
  email: z.string().nullable().optional(),
  redirectUri: z
    .string()
    .regex(/^http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4}\/auth\/callback$/u)
    .optional(),
  connectionLabel: z.string().optional(),
  sharingEnabled: z.boolean().optional(),
  idTokenHint: z.string().max(16_384).optional(),
});
export type ChatGptReconnectProfile = z.infer<typeof ChatGptReconnectProfileSchema>;

export const ChatGptTransferredProfileSchema = z.object({
  registration: ChatGptReconnectProfileSchema,
  credentials: z.object({
    clientId: z.string(),
    accessToken: z.string().min(1).max(16_384),
    refreshToken: z.string().max(16_384).nullable(),
    idToken: z.string().min(1).max(16_384),
    issuer: z.string(),
    expiresAt: z.number().finite(),
    earliestRefreshAt: z.number().finite().nullable(),
    scopes: z.array(z.string()),
    subject: z.string(),
    email: z.string().nullable(),
  }),
});
export type ChatGptTransferredProfile = z.infer<typeof ChatGptTransferredProfileSchema>;

export const ChatGptReconnectProfileInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  methodId: z.string(),
});
export const ChatGptImportProfileInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  profile: ChatGptTransferredProfileSchema,
});
export const ChatGptHandoffInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  environmentId: EnvironmentIdSchema,
  attemptId: z.string().max(128),
  returnUrl: z.string().max(4_096),
  profile: ChatGptReconnectProfileSchema.nullable(),
});
export type ChatGptHandoffInput = z.infer<typeof ChatGptHandoffInputSchema>;
export const ChatGptHandoffStateSchema = z.union([
  z.object({ phase: z.literal('auth'), state: ProviderAuthStateSchema }),
  z.object({ phase: z.literal('finished'), profile: ChatGptTransferredProfileSchema }),
]);
export type ChatGptHandoffState = z.infer<typeof ChatGptHandoffStateSchema>;
