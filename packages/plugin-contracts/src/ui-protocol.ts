import { z } from 'zod';
import { PluginSelectionSnapshotSchema } from './selection';

/**
 * Desktop plugin UI sandbox wire protocol.
 *
 * The host serves a verified package's `ui/` directory from
 * `memoflow-plugin://<pluginId>/<version>/` inside a
 * `<iframe sandbox="allow-scripts">` (no `allow-same-origin`). The only channel
 * back to the host is a postMessage bridge with a fixed method whitelist. This
 * module is transport-only: it carries no repository, database or IPC handles.
 */

export const PLUGIN_UI_SCHEME = 'memoflow-plugin';
export const PLUGIN_UI_PROTOCOL_VERSION = 1;
export const PLUGIN_UI_ENTRY = 'ui/index.html';

export const PLUGIN_UI_BRIDGE_METHODS = [
  'initialize',
  'hostContext',
  'toolResult',
  'callTool',
  'openExternal',
  'requestResize',
  'dispose',
] as const;
export type PluginUiBridgeMethod = (typeof PLUGIN_UI_BRIDGE_METHODS)[number];

/** Methods that cross into Main; the rest are answered inside the host renderer. */
export const PLUGIN_UI_REMOTE_METHODS = [
  'hostContext',
  'toolResult',
  'callTool',
  'openExternal',
  'dispose',
] as const;
export type PluginUiRemoteMethod = (typeof PLUGIN_UI_REMOTE_METHODS)[number];

export const PluginUiErrorCodeSchema = z.enum([
  'BRIDGE_UNKNOWN_METHOD',
  'BRIDGE_BAD_SOURCE',
  'BRIDGE_BAD_NONCE',
  'BRIDGE_UNSUPPORTED_VERSION',
  'BRIDGE_INVALID_MESSAGE',
  'BRIDGE_STALE_SESSION',
  'BRIDGE_NOT_ALLOWED',
  'BRIDGE_TARGET_REJECTED',
  'BRIDGE_SESSION_UNAVAILABLE',
]);
export type PluginUiErrorCode = z.infer<typeof PluginUiErrorCodeSchema>;

const session = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
const requestId = z.string().min(1).max(128);
const capability = z.string().regex(/^(?:memoflow|plugin)\.[a-z0-9.:_-]+$/);

export const PluginUiRequestEnvelopeSchema = z
  .object({
    protocol: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
    session,
    id: requestId,
    method: z.enum(PLUGIN_UI_BRIDGE_METHODS),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type PluginUiRequestEnvelope = z.infer<typeof PluginUiRequestEnvelopeSchema>;

export const PluginUiResponseSchema = z.union([
  z
    .object({
      protocol: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
      id: requestId,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      protocol: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
      id: requestId,
      ok: z.literal(false),
      error: z
        .object({
          code: PluginUiErrorCodeSchema,
          message: z.string(),
          /** Owner-facing cause, e.g. a capability error code; never a handle. */
          details: z.string().max(200).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type PluginUiResponse = z.infer<typeof PluginUiResponseSchema>;

export const PluginUiInitializeParamsSchema = z.object({}).strict();
export const PluginUiHostContextParamsSchema = z
  .object({
    /** Explicit owner-UI request; no identity fields are sent to legacy callers. */
    includeProfileIdentity: z.literal(true).optional(),
  })
  .strict();

export const PluginUiProfileIdentitySchema = z
  .object({
    displayName: z.string().max(128),
    avatar: z.string().startsWith('data:image/png;base64,').max(131072).nullable(),
  })
  .strict();
export type PluginUiProfileIdentity = z.infer<typeof PluginUiProfileIdentitySchema>;
export const PluginUiDisposeParamsSchema = z.object({}).strict();
export const PluginUiToolResultParamsSchema = z
  .object({ tool: z.string().min(1).max(200), result: z.unknown() })
  .strict();
export const PluginUiCallToolParamsSchema = z.object({ capability, input: z.unknown() }).strict();
export const PluginUiOpenExternalParamsSchema = z
  .object({
    url: z
      .string()
      .url()
      .refine((url) => url.startsWith('https://'), 'https only'),
  })
  .strict();
export const PluginUiRequestResizeParamsSchema = z
  .object({ height: z.number().int().min(0).max(20000) })
  .strict();

export const PluginUiMethodParamsSchema = {
  initialize: PluginUiInitializeParamsSchema,
  hostContext: PluginUiHostContextParamsSchema,
  toolResult: PluginUiToolResultParamsSchema,
  callTool: PluginUiCallToolParamsSchema,
  openExternal: PluginUiOpenExternalParamsSchema,
  requestResize: PluginUiRequestResizeParamsSchema,
  dispose: PluginUiDisposeParamsSchema,
} as const satisfies Record<PluginUiBridgeMethod, z.ZodType>;

/** theme is a semantic token DTO; the host never forwards arbitrary CSS. */
export const PluginThemeTokensSchema = z
  .object({
    mode: z.enum(['light', 'dark']),
    accent: z.string().min(1).max(64),
    color: z
      .object({
        background: z.string().min(1).max(64),
        surface: z.string().min(1).max(64),
        foreground: z.string().min(1).max(64),
        muted: z.string().min(1).max(64),
        border: z.string().min(1).max(64),
        accent: z.string().min(1).max(64),
        danger: z.string().min(1).max(64),
      })
      .strict(),
    radius: z
      .object({
        sm: z.string().min(1).max(32),
        md: z.string().min(1).max(32),
        lg: z.string().min(1).max(32),
      })
      .strict(),
    typography: z
      .object({ fontFamily: z.string().min(1).max(200), fontSizeBase: z.string().min(1).max(32) })
      .strict(),
  })
  .strict();
export type PluginThemeTokens = z.infer<typeof PluginThemeTokensSchema>;

export const PLUGIN_UI_THEME_EVENT = 'themeChanged';
export const PluginUiThemeChangedEventSchema = z
  .object({
    event: z.literal(PLUGIN_UI_THEME_EVENT),
    session,
    theme: PluginThemeTokensSchema,
  })
  .strict();

export const PluginUiPluginRefSchema = z
  .object({ id: z.string().min(1), version: z.string().min(1) })
  .strict();

export const PluginUiInitializeResultSchema = z
  .object({
    protocolVersion: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
    plugin: PluginUiPluginRefSchema,
    theme: PluginThemeTokensSchema,
  })
  .strict();

export const PluginUiDatasetSummarySchema = z
  .object({
    id: z.string().min(1),
    objectTypes: z.array(z.string().min(1)),
    layers: z.array(z.enum(['daily', 'digest'])),
  })
  .strict();

export const PluginUiHostContextResultSchema = z
  .object({
    plugin: PluginUiPluginRefSchema,
    capabilities: z.array(z.string()),
    datasets: z.array(PluginUiDatasetSummarySchema),
    /** Live host-owned selection backing `*.read:selected` capabilities. */
    selection: PluginSelectionSnapshotSchema,
    profileIdentity: PluginUiProfileIdentitySchema.optional(),
  })
  .strict();
export type PluginUiHostContextResult = z.infer<typeof PluginUiHostContextResultSchema>;

export const PluginUiAckResultSchema = z.object({ accepted: z.literal(true) }).strict();
export const PluginUiCallToolResultSchema = z.object({ result: z.unknown() }).strict();

/** Renderer → Main session request and its response, after the bridge whitelist. */
export const PluginUiOpenSessionRequestSchema = z.object({ pluginId: z.string().min(1) }).strict();
export type PluginUiOpenSessionRequest = z.infer<typeof PluginUiOpenSessionRequestSchema>;

export const PluginUiSessionDescriptorSchema = z
  .object({
    session,
    protocolVersion: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
    plugin: PluginUiPluginRefSchema,
    /** The generation this session was opened for; card reads must match it. */
    generation: z.number().int().nonnegative(),
    url: z.string().min(1),
    capabilities: z.array(z.string()),
    datasets: z.array(PluginUiDatasetSummarySchema),
    /** Selection snapshot when the session opened; later changes are pushed. */
    selection: PluginSelectionSnapshotSchema,
  })
  .strict();
export type PluginUiSessionDescriptor = z.infer<typeof PluginUiSessionDescriptorSchema>;

export const PluginUiCloseSessionRequestSchema = z.object({ session }).strict();

/** Main → renderer push when the plugin leaves `enabled` (disable/update/uninstall). */
export const PluginUiSessionClosedEventSchema = z
  .object({ pluginId: z.string().min(1), session })
  .strict();
export type PluginUiSessionClosedEvent = z.infer<typeof PluginUiSessionClosedEventSchema>;

export const PluginUiOpenSessionResponseSchema = z.union([
  z.object({ ok: z.literal(true), session: PluginUiSessionDescriptorSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.object({ code: PluginUiErrorCodeSchema, message: z.string() }).strict(),
    })
    .strict(),
]);
export type PluginUiOpenSessionResponse = z.infer<typeof PluginUiOpenSessionResponseSchema>;

export const PluginUiRemoteRequestSchema = z
  .object({
    protocol: z.literal(PLUGIN_UI_PROTOCOL_VERSION),
    session,
    method: z.enum(PLUGIN_UI_REMOTE_METHODS),
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type PluginUiRemoteRequest = z.infer<typeof PluginUiRemoteRequestSchema>;

export const PluginUiRemoteResponseSchema = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: PluginUiErrorCodeSchema,
          message: z.string(),
          details: z.string().max(200).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type PluginUiRemoteResponse = z.infer<typeof PluginUiRemoteResponseSchema>;

/** Sanitized plugin entry path used by the protocol server and the session URL. */
export function pluginUiEntryPath(entry: string): string {
  return entry.replace(/^\.?\//, '');
}
