import { z } from 'zod';
import { PluginCardKindSchema, PluginCardSurfaceSchema } from './cards';
import { PluginIdSchema } from './manifest';

/**
 * Host management wire contracts for installed plugins.
 *
 * The host owns the list, lifecycle commands and the explicit grant subset. A
 * plugin never supplies any of these values: the manifest declares what it
 * *may* use, the user grants a subset, and the main process stores that subset
 * in `plugin_grants`.
 */

/** Mirrors the registry lifecycle; `not_installed` is the absence of a row. */
export const PLUGIN_MANAGEMENT_STATES = ['installed', 'disabled', 'enabling', 'enabled'] as const;
export const PluginManagementStateSchema = z.enum(PLUGIN_MANAGEMENT_STATES);
export type PluginManagementState = z.infer<typeof PluginManagementStateSchema>;

/**
 * The effective grants for one plugin: an explicit subset when the user has
 * written one, otherwise the manifest declaration. `imports` are host
 * capabilities the plugin may call; `exports` are its own capabilities the host
 * may call.
 */
export const PluginGrantSetSchema = z
  .object({
    imports: z.array(z.string().min(1)),
    exports: z.array(z.string().min(1)),
  })
  .strict();
export type PluginGrantSet = z.infer<typeof PluginGrantSetSchema>;

const capabilityId = z.string().min(1).max(160);

/**
 * One navigable page declared by a plugin's `contributes.pages` record.
 *
 * Page records are plugin-authored and opaque, so the host resolves the label
 * with the same fallback order it uses for the management summary (`title`,
 * then `path`, `id`, `name`). `path` is the declared in-app route when it is a
 * safe absolute path; otherwise the shell builds a canonical plugin route from
 * the plugin and page identity.
 */
export const PluginPageEntrySchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    path: z.string().min(1).nullable(),
  })
  .strict();
export type PluginPageEntry = z.infer<typeof PluginPageEntrySchema>;

/** Row projection: declaration + effective grants + contribution summary. */
export const PluginManagementSummarySchema = z
  .object({
    id: PluginIdSchema,
    name: z.string().min(1).optional(),
    version: z.string().min(1),
    state: PluginManagementStateSchema,
    desiredEnabled: z.boolean().optional(),
    startFailed: z.boolean().optional(),
    imports: z.array(capabilityId),
    exports: z.array(capabilityId),
    grants: PluginGrantSetSchema,
    pages: z.array(z.string().min(1)),
    /** Structured page contributions; the shell uses them for navigation. */
    pageEntries: z.array(PluginPageEntrySchema),
    cards: z.array(
      z
        .object({
          id: z.string().min(1),
          surface: PluginCardSurfaceSchema,
          kind: PluginCardKindSchema,
        })
        .strict(),
    ),
  })
  .strict();
export type PluginManagementSummary = z.infer<typeof PluginManagementSummarySchema>;

/** Every request is a host payload; an empty list request still validates. */
export const PluginManagementListRequestSchema = z.object({}).strict();
export const PluginManagementInstallRequestSchema = z
  .object({ source: z.string().trim().min(1).max(300) })
  .strict();
export const PluginManagementInstallResponseSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.object({ code: z.string(), message: z.string() }).strict(),
    })
    .strict(),
]);

export const PluginManagementPluginRequestSchema = z.object({ pluginId: PluginIdSchema }).strict();
export const PluginManagementGrantsRequestSchema = z
  .object({
    pluginId: PluginIdSchema,
    grants: PluginGrantSetSchema,
  })
  .strict();
export type PluginManagementGrantsRequest = z.infer<typeof PluginManagementGrantsRequestSchema>;

export const PLUGIN_MANAGEMENT_ERROR_CODES = [
  'INVALID_REQUEST',
  'NOT_INSTALLED',
  'CONFLICT',
  'INVALID_STATE',
  'GRANT_NOT_DECLARED',
  'INTERNAL',
] as const;
export const PluginManagementErrorCodeSchema = z.enum(PLUGIN_MANAGEMENT_ERROR_CODES);
export type PluginManagementErrorCode = z.infer<typeof PluginManagementErrorCodeSchema>;

/** Closed host-facing text; the UI maps the code to its own locale. */
export const PLUGIN_MANAGEMENT_ERROR_MESSAGES: Record<PluginManagementErrorCode, string> = {
  INVALID_REQUEST: 'Invalid plugin management request',
  NOT_INSTALLED: 'Plugin is not installed',
  CONFLICT: 'Another plugin transition is in progress',
  INVALID_STATE: 'Plugin is not in a state that supports this action',
  GRANT_NOT_DECLARED: 'Grant is not declared by the plugin',
  INTERNAL: 'Plugin management failed',
};

export const PluginManagementErrorSchema = z
  .object({
    code: PluginManagementErrorCodeSchema,
    message: z.string(),
  })
  .strict();

const failure = z
  .object({
    ok: z.literal(false),
    error: PluginManagementErrorSchema,
  })
  .strict();

export const PluginManagementListResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      plugins: z.array(PluginManagementSummarySchema),
    })
    .strict(),
  failure,
]);
export type PluginManagementListResponse = z.infer<typeof PluginManagementListResponseSchema>;

export const PluginManagementCommandResponseSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  failure,
]);
export type PluginManagementCommandResponse = z.infer<typeof PluginManagementCommandResponseSchema>;
