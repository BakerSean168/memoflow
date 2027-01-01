import {
  BusinessAccessModeSchema,
  BusinessApprovalSchema,
  PermissionAuditRecordSchema,
  PermissionCommandSchema,
  type PermissionAuditRecord,
} from './ai-permission.dto';
import { ConversationNameSchema } from './ai-chat.dto';
import { z } from 'zod';

const id = z.string().trim().min(1).max(512);
export const AssistantRuntimeKindSchema = z.enum(['builtin', 'local_agent']);
export type AssistantRuntimeKind = z.infer<typeof AssistantRuntimeKindSchema>;
export const AssistantConversationRefSchema = z
  .object({ runtimeKind: AssistantRuntimeKindSchema, id })
  .strict();
export type AssistantConversationRef = z.infer<typeof AssistantConversationRefSchema>;

export const AssistantRuntimeChoiceSchema = z.discriminatedUnion('runtimeKind', [
  z
    .object({
      runtimeKind: z.literal('builtin'),
      providerId: id.optional(),
      modelId: id.optional(),
    })
    .strict(),
  z
    .object({
      runtimeKind: z.literal('local_agent'),
      status: z.enum(['Active', 'Archived']).optional(),
      connectionId: id,
      modelId: id,
    })
    .strict(),
]);
export type AssistantRuntimeChoice = z.infer<typeof AssistantRuntimeChoiceSchema>;

export const LocalAgentDriverSchema = z.enum([
  'codex',
  'claude',
  'pi',
  'dsh',
  'antigravity',
  'gemini',
  'opencode',
  'goose',
  /**
   * A user-added ACP Agent (T3 `acpRegistry` driver, issue #1325 slice 3).
   *
   * The driver kind is fixed so instance identity, conversation selection and
   * permission policy stay typed; each user agent is one instance of it and
   * carries its own launch configuration (`LocalAgentAcpLaunchSchema`). This is
   * T3's split between a driver kind and a user-configured instance.
   */
  'custom-acp',
]);
export type LocalAgentDriver = z.infer<typeof LocalAgentDriverSchema>;
/** Native executables, not model services. The AGY CLI is distinct from its official ACP server. */
export const LOCAL_AGENT_DEFAULT_EXECUTABLES: Readonly<Record<LocalAgentDriver, string>> = {
  codex: 'codex',
  claude: 'claude',
  pi: 'pi',
  dsh: 'dsh',
  antigravity: 'agy_acp_server',
  gemini: 'gemini',
  opencode: 'opencode',
  goose: 'goose',
  // A user-added Agent always names its own command; there is no default binary.
  'custom-acp': '',
};
/** Kinds a user can add from Settings without editing code. */
export const USER_ADDED_LOCAL_AGENT_DRIVERS: readonly LocalAgentDriver[] = ['custom-acp'];
/**
 * ACP entry flags for a user-added Agent.
 *
 * Port of the launch half of T3 `AcpRegistrySetProviderInput`: the user names the
 * Agent's own ACP entry arguments, never a shell command line. Values are bounded
 * and character-restricted so no flag can smuggle a second command, a redirect,
 * a path traversal or a newline into the spawn.
 */
export const LocalAgentAcpArgSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9@._/:+=,-]+$/u, 'Invalid ACP entry argument');
export const LocalAgentAcpEnvNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, 'Invalid environment variable name');
/**
 * Stored credential slot for a user-added Agent.
 *
 * Only the opaque host-vault handle and the environment variable name it is
 * injected as are stored; the secret value is resolved at the spawn edge and
 * never enters this record, a log line or a settings response.
 */
export const LocalAgentAcpCredentialSchema = z
  .object({
    envName: LocalAgentAcpEnvNameSchema,
    credentialRef: z.string().trim().min(1).max(200),
  })
  .strict();
export type LocalAgentAcpCredential = z.infer<typeof LocalAgentAcpCredentialSchema>;
/**
 * Launch configuration for a user-added ACP Agent.
 *
 * Mirrors T3's write-only split (`AcpRegistrySetProviderInput.headers`): the user
 * names the environment variable and hands the secret to a separate write-only
 * field. `credential` is the minted vault handle the host writes back; a client
 * cannot choose one, and the registry strips any supplied handle it did not mint.
 */
export const LocalAgentAcpLaunchSchema = z
  .object({
    source: z.enum(['registry', 'local']).optional(),
    registryAgentId: z.string().trim().min(1).max(128).optional(),
    authMethodId: z.string().trim().min(1).max(128).optional(),
    /** Fixed ACP entry arguments reported by the Agent's own documentation. */
    args: z.array(LocalAgentAcpArgSchema).max(8).default([]),
    /** Environment variable the host-vaulted credential is injected as. */
    credentialEnvName: LocalAgentAcpEnvNameSchema.optional(),
    credential: LocalAgentAcpCredentialSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.credential && !value.credentialEnvName)
      context.addIssue({
        code: 'custom',
        path: ['credentialEnvName'],
        message: 'A stored credential requires its environment variable name',
      });
  });
export type LocalAgentAcpLaunch = z.infer<typeof LocalAgentAcpLaunchSchema>;
export const LocalAgentActivitySchema = z
  .object({
    toolCallId: id,
    label: z.string().min(1).max(240),
    state: z.enum(['running', 'completed', 'failed', 'denied']),
  })
  .strict();
export type LocalAgentActivity = z.infer<typeof LocalAgentActivitySchema>;
export const LocalAgentWriteScopeSchema = z.enum([
  'goals:write',
  'tasks:write',
  'routines:write',
  'notifications:write',
  'schedules:write',
  'knowledge:write',
  'relations:write',
]);
export type LocalAgentWriteScope = z.infer<typeof LocalAgentWriteScopeSchema>;
const nativePath = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((value) => !/[\0\r\n]/u.test(value), 'Invalid native path');
export const LocalAgentWslDistributionSchema = z
  .string()
  .trim()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u);
export function isWslAgentDriver(driver: LocalAgentDriver): driver is 'codex' | 'dsh' {
  return driver === 'codex' || driver === 'dsh';
}
function isWslPath(value: string | undefined): boolean {
  return !!value?.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..');
}
export function supportsCustomModels(driver: LocalAgentDriver) {
  return driver === 'codex' || driver === 'claude';
}

const customSlug = z
  .string()
  .trim()
  .min(1)
  .max(240)
  .regex(/^[^\s\p{Cc}]+$/u);
const customName = z
  .string()
  .trim()
  .max(240)
  .regex(/^[^\p{Cc}]*$/u);
const CustomModelEntrySchema = z
  .object({
    slug: customSlug,
    name: customName.optional(),
  })
  .strict();
export const LocalAgentCustomModelsSchema = z
  .array(CustomModelEntrySchema)
  .max(100)
  .refine((models) => new Set(models.map((model) => model.slug)).size === models.length);
export const LocalAgentCustomModelImportSchema = z
  .array(z.union([customSlug, CustomModelEntrySchema]))
  .max(100);

export const AgentInstanceSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u);
/**
 * Trusted settings input; never accepts secrets, arbitrary argv or environment.
 *
 * The base object stays refinement-free so other contracts can `.pick()` the
 * fields they expose (see `AgentNativeConfigSchema`); the rules live on the
 * exported refined schema below.
 */
export const LocalAgentConnectionInputBaseSchema = z
  .object({
    driver: LocalAgentDriverSchema,
    instanceSlug: AgentInstanceSlugSchema.optional(),
    customModels: LocalAgentCustomModelsSchema.optional(),
    accentColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/u)
      .optional(),
    name: z.string().trim().min(1).max(120),
    executablePath: nativePath.or(z.literal('')),
    homePath: nativePath.optional(),
    wslDistribution: LocalAgentWslDistributionSchema.optional(),
    enabled: z.boolean(),
    nativePermissionMode: z.enum(['supervised', 'auto-approve']).optional(),
    writeScopes: z.array(LocalAgentWriteScopeSchema).max(7).default([]),
    /** Present only for a user-added ACP Agent; built-in drivers reject it. */
    acpLaunch: LocalAgentAcpLaunchSchema.optional(),
  })
  .strict();
export const LocalAgentConnectionInputSchema = LocalAgentConnectionInputBaseSchema.superRefine(
  (value, context) => {
    if (value.customModels?.length && !supportsCustomModels(value.driver)) {
      context.addIssue({
        code: 'custom',
        path: ['customModels'],
        message: 'Unsupported custom model driver',
      });
    }
    if (
      value.wslDistribution &&
      (!isWslAgentDriver(value.driver) ||
        !isWslPath(value.executablePath) ||
        !isWslPath(value.homePath))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['wslDistribution'],
        message: 'WSL requires Codex or DSH with absolute Linux executable and home paths',
      });
    }
    if (value.driver !== 'custom-acp' && !value.executablePath) {
      context.addIssue({
        code: 'custom',
        path: ['executablePath'],
        message: 'Executable path is required',
      });
    }
    if (value.driver === 'custom-acp') {
      const hasRegistryId =
        value.acpLaunch?.source === 'registry' && Boolean(value.acpLaunch.registryAgentId?.trim());
      if (!value.executablePath && !hasRegistryId)
        context.addIssue({
          code: 'custom',
          path: ['executablePath'],
          message: 'A custom ACP Agent requires its own command or a registry agent ID',
        });
      if (value.acpLaunch?.credential && value.driver !== 'custom-acp')
        context.addIssue({
          code: 'custom',
          path: ['acpLaunch'],
          message: 'ACP launch configuration is only valid for a custom ACP Agent',
        });
      return;
    }
    if (value.acpLaunch !== undefined)
      context.addIssue({
        code: 'custom',
        path: ['acpLaunch'],
        message: 'ACP launch configuration is only valid for a custom ACP Agent',
      });
  },
);
export type LocalAgentConnectionInput = z.infer<typeof LocalAgentConnectionInputSchema>;
export const LocalAgentConnectionSchema = LocalAgentConnectionInputSchema.extend({
  id,
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  defaultModelId: id.optional(),
});
export type LocalAgentConnection = z.infer<typeof LocalAgentConnectionSchema>;

export const LocalAgentConversationCreateSchema = z
  .object({
    connectionId: id,
    modelId: id,
    name: z.string().trim().min(1).max(240),
  })
  .strict();
export type LocalAgentConversationCreate = z.infer<typeof LocalAgentConversationCreateSchema>;
/**
 * One accepted in-thread Agent switch.
 *
 * Port of T3's `provider.switch` bookkeeping (`OrchestrationV2Command`
 * `provider.switch` + `thread.provider-switched`): the Thread keeps its identity,
 * history and ordering; only the provider session changes, and the new provider
 * receives only explicitly selected text. The history boundary is an upper
 * limit, never permission to forward the full conversation.
 */
// Bound IPC to the host history page. The actual handoff is selected by serialized cost.
export const HANDOFF_SELECTION_LIMIT = 500;
/** One explicit picker action, never a saved permission. The authenticated owner is authoritative. */
const HandoffEndpointSchema = z
  .object({
    id,
    modelId: id,
    revision: LocalAgentConnectionSchema.shape.revision,
    createdAt: LocalAgentConnectionSchema.shape.createdAt,
  })
  .strict();
export const HandoffExpectationSchema = z
  .object({
    owner: id,
    conversationId: id,
    source: HandoffEndpointSchema,
    target: HandoffEndpointSchema,
  })
  .strict();
export type HandoffExpectation = z.infer<typeof HandoffExpectationSchema>;

export const HandoffSelectionSchema = z
  .array(
    z
      .object({
        id,
        role: z.enum(['user', 'assistant']),
        content: z.string().min(1).max(32768),
      })
      .strict(),
  )
  .max(HANDOFF_SELECTION_LIMIT);
export type HandoffSelection = z.infer<typeof HandoffSelectionSchema>;

/** Scan only user-visible text, never failure metadata or a provider error. */
function containsHandoffCredential(text: string): boolean {
  return /(?:\b(?:bearer|basic)\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)[\w.-]{6,}|-----BEGIN [^\n]*PRIVATE KEY|(?:token|password|passwd|secret|api[_ -]?key|authorization|cookie|密码|密钥|令牌)["']?\s*[:=：])/i.test(
    text,
  );
}

/** Shared preflight for renderer candidates and persisted host messages. */
export function selectableHandoffBody(content: string): boolean {
  return content.length <= 32768 && !!content.trim() && !containsHandoffCredential(content);
}

/** Only message bodies may be selected. Never flatten reasoning, activities or attachment metadata. */
export function selectableHandoffText(
  message: import('./assistant-runtime.dto').AssistantRuntimeMessageView,
): boolean {
  return (
    (message.role === 'user' || message.role === 'assistant') &&
    !message.runOutcome &&
    !message.approvalReceipt &&
    !message.goalClarification &&
    !message.attachments?.length &&
    selectableHandoffBody(message.content)
  );
}

export const LocalAgentContextHandoffSchema = z
  .object({
    delta: z.literal(true).optional(),
    fromConnectionId: id,
    /** Only present on a single-click switch. Recheck on delivery, including after restart. */
    sourceBinding: HandoffEndpointSchema.optional(),
    sourceProof: z.string().length(64).optional(),
    fromDriver: LocalAgentDriverSchema,
    fromModelId: id,
    /** Connection the handoff was written for; only its first turn consumes it. */
    toConnectionId: id,
    /** Native session the target Agent created for the handoff turn, once known. */
    nativeSessionId: id.optional(),
    /** Last conversation item covered by this handoff; null for an empty thread. */
    throughItemId: id.nullable(),
    /** Opaque target proof; never includes native credentials or paths in cleartext. */
    targetProof: z.string().length(64).optional(),
    /** No selection on an older pending record means no permission to share. */
    selection: z
      .array(z.object({ id, digest: z.string().length(64) }).strict())
      .min(1)
      .max(HANDOFF_SELECTION_LIMIT)
      .optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type LocalAgentContextHandoff = z.infer<typeof LocalAgentContextHandoffSchema>;
export const LocalAgentConversationSchema = LocalAgentConversationCreateSchema.extend({
  id,
  runtimeKind: z.literal('local_agent'),
  version: z.number().int().positive().optional(),
  status: z.enum(['Active', 'Archived']).optional(),
  driver: LocalAgentDriverSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  /** Present while the current Agent has not yet consumed the switch handoff. */
  pendingHandoff: LocalAgentContextHandoffSchema.optional(),
  /** Latest local request assembly only. No message bodies, provider acknowledgement or credentials. */
  handoffReceipt: z
    .object({
      grantId: id,
      selected: z.number().int().min(1).max(HANDOFF_SELECTION_LIMIT),
      included: z.number().int().min(0).max(HANDOFF_SELECTION_LIMIT),
      state: z.enum(['pending', 'deferred', 'retry', 'assembled', 'invalid', 'revoked']),
    })
    .strict()
    .optional(),
});
export type LocalAgentConversation = z.infer<typeof LocalAgentConversationSchema>;

/** Discovered native model parameters; values are reported by the installed Agent. */
export const LocalAgentModelOptionValueSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z][a-z0-9-]*$/);
export const LocalAgentModelOptionsSchema = z
  .object({
    reasoningEffort: LocalAgentModelOptionValueSchema.optional(),
    serviceTier: LocalAgentModelOptionValueSchema.optional(),
  })
  .strict();
export type LocalAgentModelOptions = z.infer<typeof LocalAgentModelOptionsSchema>;

export const LocalAgentModelSchema = z
  .object({
    id,
    name: z.string().min(1).max(240),
    isCustom: z.literal(true).optional(),
    provider: z.string().max(240).optional(),
    reasoningEfforts: z.array(LocalAgentModelOptionValueSchema).max(20).optional(),
    defaultReasoningEffort: LocalAgentModelOptionValueSchema.optional(),
    serviceTiers: z
      .array(
        z
          .object({
            id: LocalAgentModelOptionValueSchema,
            name: z.string().max(100),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    defaultServiceTier: LocalAgentModelOptionValueSchema.optional(),
  })
  .strict();
export type LocalAgentModel = z.infer<typeof LocalAgentModelSchema>;
/** Ephemeral Desktop probe metadata, never a persisted connection or a credential. */
export const LocalAgentAccountSummarySchema = z
  .object({
    type: z.enum(['chatgpt', 'api_key', 'other']),
    email: z.email().max(254).optional(),
    planType: z.enum(['free', 'plus', 'pro', 'team', 'business', 'enterprise']).optional(),
  })
  .strict();
export type LocalAgentAccountSummary = z.infer<typeof LocalAgentAccountSummarySchema>;

/** Server-produced, domain-separated digest of a verified native account/configuration snapshot.
 * Display preference partition only; never an authorization or execution capability.
 */
export const LocalAgentModelVisibilityContextSchema = z.string().regex(/^mvc1:[0-9a-f]{64}$/u);

/** Last observed request limit; independent of catalog discovery and never a quota balance. */
export const LocalAgentExecutionFailureSchema = z
  .object({
    code: z.enum(['LOCAL_AGENT_RATE_LIMITED', 'LOCAL_AGENT_QUOTA_EXHAUSTED']),
    modelId: id,
    occurredAt: z.number().int().nonnegative(),
  })
  .strict();
export type LocalAgentExecutionFailure = z.infer<typeof LocalAgentExecutionFailureSchema>;

export const LocalAgentStatusSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ready'),
      resolvedExecutablePath: nativePath.optional(),
      models: z.array(LocalAgentModelSchema).max(2100),
      version: z.string().max(240).optional(),
      account: LocalAgentAccountSummarySchema.optional(),
      modelVisibilityContext: LocalAgentModelVisibilityContextSchema.optional(),
      lastExecutionFailure: LocalAgentExecutionFailureSchema.optional(),
    })
    .strict()
    .refine((value) => !value.lastExecutionFailure || Boolean(value.modelVisibilityContext), {
      message: 'Execution failure requires a verified native context',
    }),
  z
    .object({
      status: z.enum(['not_installed', 'login_required', 'unavailable']),
      resolvedExecutablePath: nativePath.optional(),
      version: z.string().max(240).optional(),
      discoveryIssue: z.literal('no_models').optional(),
      message: z.string().max(500),
    })
    .strict(),
]);
export type LocalAgentStatus = z.infer<typeof LocalAgentStatusSchema>;

/** Explicit Antigravity Google sign-in lifecycle. One flow per Provider instance.
 * `authorizationUrl` is only published while `waiting` so the renderer can open or
 * copy it through the existing external-link surface; it is cleared afterwards and
 * is never part of an error message, a failure state or a persisted record.
 */
export const LocalAgentAuthPhaseSchema = z.enum([
  'idle',
  'starting',
  'waiting',
  'verifying',
  'succeeded',
  'failed',
  'cancelled',
]);
export type LocalAgentAuthPhase = z.infer<typeof LocalAgentAuthPhaseSchema>;
/** Stable, renderer-translatable outcomes; never raw native diagnostics. */
export const LocalAgentAuthFailureSchema = z.enum([
  'login_already_active',
  'executable_missing',
  'login_failed',
  'login_denied',
  'login_timeout',
  'callback_invalid',
  'callback_duplicate',
  'model_unavailable',
  'not_supported',
  'unavailable',
]);
export type LocalAgentAuthFailure = z.infer<typeof LocalAgentAuthFailureSchema>;
/** The only URL the explicit Google flow may expose to Desktop open/copy actions. */
export const AntigravityAuthorizationUrlSchema = z
  .string()
  .max(16_384)
  .refine((raw) => {
    if (/\s/u.test(raw)) return false;
    try {
      const url = new URL(raw);
      const allowed = new Set([
        'client_id',
        'redirect_uri',
        'response_type',
        'scope',
        'state',
        'access_type',
        'prompt',
        'include_granted_scopes',
        'login_hint',
        'code_challenge',
        'code_challenge_method',
        'hd',
        'authuser',
        'approval_prompt',
      ]);
      for (const key of url.searchParams.keys()) {
        if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return false;
      }
      const state = url.searchParams.get('state');
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      if (
        url.origin !== 'https://accounts.google.com' ||
        url.pathname !== '/o/oauth2/v2/auth' ||
        url.username !== '' ||
        url.password !== '' ||
        url.hash !== '' ||
        url.searchParams.get('response_type') !== 'code' ||
        !state ||
        state.length > 512 ||
        /\s/u.test(state) ||
        !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/u.test(redirectUri)
      )
        return false;
      const port = Number(new URL(redirectUri).port);
      return port >= 1_024 && port <= 65_535;
    } catch {
      return false;
    }
  }, 'Invalid Antigravity authorization URL');

export const LocalAgentAuthStateSchema = z
  .object({
    phase: LocalAgentAuthPhaseSchema,
    flowId: id.nullable(),
    authorizationUrl: AntigravityAuthorizationUrlSchema.nullable(),
    expiresAt: z.number().int().nonnegative().nullable(),
    failure: LocalAgentAuthFailureSchema.nullable(),
    /** Present once the official ACP probe verified the signed-in account and models. */
    status: LocalAgentStatusSchema.optional(),
  })
  .strict()
  .refine((value) => value.authorizationUrl === null || value.phase === 'waiting', {
    message: 'The authorization URL is only visible while waiting for Google',
  });
export type LocalAgentAuthState = z.infer<typeof LocalAgentAuthStateSchema>;

export const LocalAgentRequestSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('permission'),
      requestId: id,
      title: z.string().max(500),
      /** Why the native Agent asks, as reported by the Provider. */
      reason: z.string().max(500).optional(),
      /** What the approval would cover (tool kind, paths, cwd), as reported by the Provider. */
      scope: z.string().max(500).optional(),
      business: BusinessApprovalSchema.optional(),
      operation: z.enum(['edit', 'command', 'other']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('user_input'),
      requestId: id,
      questions: z
        .array(
          z
            .object({
              id,
              prompt: z.string().min(1).max(4000),
              options: z.array(z.string().min(1).max(1000)).max(30),
            })
            .strict(),
        )
        .min(1)
        .max(10),
    })
    .strict(),
]);
export type LocalAgentRequest = z.infer<typeof LocalAgentRequestSchema>;
export const LocalAgentRequestResponseSchema = z
  .object({
    conversationId: id,
    runId: id,
    requestId: id,
    response: z.discriminatedUnion('type', [
      z
        .object({
          type: z.literal('permission'),
          decision: z.enum(['approve_once', 'approve_conversation', 'approve_always', 'decline']),
        })
        .strict(),
      z
        .object({
          type: z.literal('user_input'),
          answers: z
            .array(
              z
                .object({
                  questionId: id,
                  values: z.array(z.string().max(8000)).max(30),
                })
                .strict(),
            )
            .max(10),
        })
        .strict(),
    ]),
  })
  .strict();
export type LocalAgentRequestResponse = z.infer<typeof LocalAgentRequestResponseSchema>;

/**
 * A persistent external MCP client owned by the current Profile. Reads are
 * implicit; `writeScopes` are the only business writes its bearer token may
 * perform. The token itself is never stored — only its SHA-256 hash and a
 * short prefix for identification.
 */
export const LocalMcpClientSchema = z
  .object({
    id,
    name: z.string().trim().min(1).max(80),
    // Keep the ceiling tied to the published scope enum; the old literal four
    // silently rejected clients that selected every scope offered by Settings.
    writeScopes: z.array(LocalAgentWriteScopeSchema).max(LocalAgentWriteScopeSchema.options.length),
    tokenPrefix: z.string().min(8).max(16),
    createdAt: z.number().int().nonnegative(),
    revokedAt: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type LocalMcpClient = z.infer<typeof LocalMcpClientSchema>;

export const LocalMcpClientCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    writeScopes: z.array(LocalAgentWriteScopeSchema).max(LocalAgentWriteScopeSchema.options.length),
  })
  .strict();
export type LocalMcpClientCreate = z.infer<typeof LocalMcpClientCreateSchema>;

/** Loopback endpoint published through the Profile discovery file. */
export const LocalMcpEndpointSchema = z
  .object({
    url: z.string().trim().min(1).max(2048),
    discoveryPath: z.string().trim().min(1).max(4096).nullable(),
  })
  .strict();
export type LocalMcpEndpoint = z.infer<typeof LocalMcpEndpointSchema>;

/**
 * MCP service state for the Apps & Permissions page (#1993).
 *
 * `serviceState` is the real managed-T3-server state: the endpoint exists only
 * while the server is running. `externalBusinessAllowed` is the switch that
 * lets outside sessions use business tools; turning it off blocks them on
 * discovery and on every call without stopping the T3 runtime.
 */
export const LocalMcpServiceStateSchema = z
  .object({
    serviceState: z.enum(['starting', 'ready', 'stopped']),
    endpoint: LocalMcpEndpointSchema.nullable(),
    externalBusinessAllowed: z.boolean(),
  })
  .strict();
export type LocalMcpServiceState = z.infer<typeof LocalMcpServiceStateSchema>;

export const LocalMcpServiceSettingsSchema = z
  .object({
    externalBusinessAllowed: z.boolean(),
  })
  .strict();
export type LocalMcpServiceSettings = z.infer<typeof LocalMcpServiceSettingsSchema>;

/**
 * One application identity the Profile's business policy can describe (#1993).
 *
 * `source` keeps the three kinds apart so same-named clients are never merged:
 * - `built-in`: a T3 Agent instance keyed `t3:<providerInstanceId>`
 * - `external-session`: an outside T3 MCP OAuth client keyed `t3-session:<sessionId>`
 * - `hosted`: a cloud OAuth/PAT credential keyed `gateway:<credentialId>` (read-only here)
 *
 * `effectiveMode` is the real resolved mode; `mode` is null when no explicit
 * grant exists, so the page can say which rows follow the default instead of
 * silently raising them.
 */
export const LocalApplicationAccessRowSchema = z
  .object({
    applicationId: z.string().min(1).max(200),
    source: z.enum(['built-in', 'external-session', 'hosted']),
    name: z.string().min(1).max(200),
    mode: BusinessAccessModeSchema.nullable(),
    /** Resolved mode; null when the legacy preset governs (upgraded Profile, no explicit grant). */
    effectiveMode: BusinessAccessModeSchema.nullable(),
    revoked: z.boolean(),
    adjustable: z.boolean(),
    /** Latest decision time from the audit log, if the app has been used. */
    lastAccessedAt: z.number().int().nonnegative().nullable(),
    /** Grant expiration, when the application's authorization expires. */
    expiresAt: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type LocalApplicationAccessRow = z.infer<typeof LocalApplicationAccessRowSchema>;

export const LocalApplicationAccessOverviewSchema = z
  .object({
    applications: z.array(LocalApplicationAccessRowSchema).max(200),
    /** Stored default for built-in apps (`t3:*`) with no explicit grant. */
    defaultBuiltInMode: BusinessAccessModeSchema.nullable(),
    /** What a brand-new built-in Agent gets when no default is stored. */
    newBuiltInDefault: BusinessAccessModeSchema,
    /** Revision the next command must present (optimistic concurrency). */
    revision: z.number().int().positive(),
    /** Identity the settings surface belongs to, shown so scope is explicit. */
    policyScope: z.enum(['profile', 'cloud']),
    /** True when no cloud management exists, so the page marks it local-only. */
    localOnly: z.boolean(),
  })
  .strict();
export type LocalApplicationAccessOverview = z.infer<typeof LocalApplicationAccessOverviewSchema>;

/**
 * Permission audit rows of the Profile's business policy (activity log, #1993).
 * Already carries no token, request body, prompt or note content: only ids,
 * operation, decision and execution metadata.
 */
export const LocalPermissionAuditRecordSchema = PermissionAuditRecordSchema;
export type LocalPermissionAuditRecord = PermissionAuditRecord;

/** Creation result: the plaintext token is shown once and never persisted. */
export const LocalMcpClientCredentialSchema = z
  .object({
    client: LocalMcpClientSchema,
    token: z.string().min(32).max(128),
    endpoint: LocalMcpEndpointSchema,
  })
  .strict();
export type LocalMcpClientCredential = z.infer<typeof LocalMcpClientCredentialSchema>;

/**
 * One local MCP tool call as the host records it.
 *
 * Field names mirror `GatewayAuditEvent` (version/effect/scopeDecision/
 * requestId/traceId/outcome/durationMs) so cloud and local audits stay
 * comparable. `at`, `connectionId` and `origin` are the local context the
 * cloud event gets from its credential instead.
 */
export const LocalGatewayAuditRecordSchema = z
  .object({
    id,
    version: z.literal('1'),
    at: z.number().int().nonnegative(),
    connectionId: id,
    origin: z.enum(['run', 'client']),
    tool: z.string().min(1).max(120),
    effect: z.enum(['read', 'write']),
    scopeDecision: z.enum(['allowed', 'denied']),
    outcome: z.string().min(1).max(120),
    durationMs: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(512),
    traceId: z.string().min(1).max(512),
  })
  .strict();
export type LocalGatewayAuditRecord = z.infer<typeof LocalGatewayAuditRecordSchema>;

export const NativeSessionSelectionSchema = z
  .object({
    connectionId: id,
    revision: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type NativeSessionSelection = z.infer<typeof NativeSessionSelectionSchema>;
export const NativeSessionListingSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unsupported') }).strict(),
  z
    .object({
      status: z.literal('available'),
      sessions: z
        .array(
          z
            .object({
              key: z.string().regex(/^[a-f0-9]{64}$/u),
              updatedAt: z.number().int().nullable(),
            })
            .strict(),
        )
        .max(50),
      hasMore: z.boolean(),
    })
    .strict(),
]);
export type NativeSessionListing = z.infer<typeof NativeSessionListingSchema>;

export const LocalAgentClientCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('permissions'),
      command: PermissionCommandSchema,
    })
    .strict(),
  z.object({ action: z.literal('get_default') }).strict(),
  z
    .object({
      action: z.literal('set_default'),
      choice: AssistantRuntimeChoiceSchema,
    })
    .strict(),
  z.object({ action: z.literal('acp_catalog') }).strict(),
  z
    .object({
      action: z.literal('search_acp_registry'),
      query: z.string().max(128).optional(),
    })
    .strict(),
  z.object({ action: z.literal('list_connections') }).strict(),
  z
    .object({
      action: z.literal('save_connection'),
      id: id.optional(),
      expectedRevision: z.number().int().positive().optional(),
      connection: LocalAgentConnectionInputSchema,
    })
    .strict(),
  z.object({ action: z.literal('delete_connection'), id }).strict(),
  z.object({ action: z.literal('probe_connection'), id }).strict(),
  /** Read-only, account-bound, recently verified model directory; null means probe needed. */
  z.object({ action: z.literal('catalog_cached_connection'), id }).strict(),
  /** Desktop-only implicit driver probe. No connection ID or untrusted executable arguments. */
  z
    .object({
      action: z.literal('probe_default'),
      driver: LocalAgentDriverSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('list_conversations'),
      search: z
        .object({
          title: z.string().trim().min(1).max(80),
          limit: z.number().int().min(1).max(101),
          before: z
            .object({ updatedAt: z.number().int().nonnegative(), id: z.string().uuid() })
            .optional(),
        })
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('rename_conversation'),
      id,
      name: ConversationNameSchema.shape.name,
      expectedVersion: z.number().int().positive(),
      automatic: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('set_conversation_status'),
      id,
      status: z.enum(['Active', 'Archived']),
    })
    .strict(),
  z
    .object({
      action: z.literal('create_conversation'),
      conversation: LocalAgentConversationCreateSchema,
    })
    .strict(),
  z.object({ action: z.literal('revoke_handoff'), id, grantId: id }).strict(),
  /**
   * Switch the Agent/model of an existing conversation (T3 `provider.switch`).
   *
   * The conversation id, its history and its ordering are preserved. The host
   * records only explicitly selected conversation text references at the
   * switch instead of an empty session. An active turn blocks the switch.
   */
  z
    .object({
      action: z.literal('switch_conversation'),
      expected: HandoffExpectationSchema.optional(),
      selection: HandoffSelectionSchema.optional(),
      id,
      connectionId: id,
      modelId: id,
    })
    .strict(),
  z
    .object({
      action: z.literal('respond'),
      response: LocalAgentRequestResponseSchema,
    })
    .strict(),
  /** Explicit, user-initiated Google OAuth for one saved Antigravity instance. */
  z.object({ action: z.literal('auth_start'), connectionId: id }).strict(),
  z.object({ action: z.literal('auth_status'), connectionId: id }).strict(),
  z.object({ action: z.literal('auth_cancel'), connectionId: id, flowId: id }).strict(),
  z
    .object({
      action: z.literal('auth_complete'),
      connectionId: id,
      flowId: id,
      /** Full loopback redirect URL pasted by a user whose browser runs elsewhere. */
      callbackUrl: z.string().min(1).max(16_384),
    })
    .strict(),
  z.object({ action: z.literal('auth_sign_out'), connectionId: id }).strict(),
  z.object({ action: z.literal('list_mcp_clients') }).strict(),
  z.object({ action: z.literal('mcp_endpoint') }).strict(),
  /** Real MCP service state and the external business access switch (#1993). */
  z.object({ action: z.literal('mcp_service_state') }).strict(),
  z
    .object({
      action: z.literal('set_mcp_service_settings'),
      settings: LocalMcpServiceSettingsSchema,
    })
    .strict(),
  /** Connected applications overview with real effective modes (#1993). */
  z.object({ action: z.literal('access_overview') }).strict(),
  /** Permission audit rows for the activity log, newest first (#1993). */
  z
    .object({
      action: z.literal('permission_audit'),
      limit: z.number().int().min(1).max(200).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('create_mcp_client'),
      client: LocalMcpClientCreateSchema,
    })
    .strict(),
  z.object({ action: z.literal('revoke_mcp_client'), id }).strict(),
  z
    .object({
      action: z.literal('owner_draft_tool'),
      conversationId: id,
      runId: id,
      connectionId: id,
      name: z.enum(['task_draft_list', 'task_draft_apply', 'task_draft_discard']),
      args: z.record(z.string(), z.unknown()),
    })
    .strict(),
  /** Most recent local MCP tool-call audit rows for the current Profile. */
  z
    .object({
      action: z.literal('list_gateway_audit'),
      limit: z.number().int().min(1).max(100).optional(),
    })
    .strict(),
  z
    .object({ action: z.literal('list_native_sessions'), selection: NativeSessionSelectionSchema })
    .strict(),
  z
    .object({
      action: z.literal('wsl_discover'),
      driver: z.enum(['codex', 'dsh']),
      distribution: z.string().trim().min(1).max(80).optional(),
    })
    .strict(),
]);
export type LocalAgentClientCommand = z.infer<typeof LocalAgentClientCommandSchema>;

export const WslDiscoveryResultSchema = z
  .object({
    distributions: z.array(z.string()),
    distribution: z.string().optional(),
    executablePath: z.string().optional(),
    homePath: z.string().optional(),
  })
  .strict();
export type WslDiscoveryResult = z.infer<typeof WslDiscoveryResultSchema>;
