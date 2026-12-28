import { z } from 'zod';
import { ProfileIdSchema } from './profile-access';

/**
 * Isolated side web panel contracts (#1945).
 *
 * The embedded page is untrusted browser content: every request is validated
 * in the main process against the trusted main-window main frame and the
 * active Profile, and only HTTPS navigation is accepted.
 */
export const WebPanelBoundsSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive(),
});
export type WebPanelBounds = z.infer<typeof WebPanelBoundsSchema>;

export const WebPanelProfileRequestSchema = z.strictObject({
  profileId: ProfileIdSchema,
});
export type WebPanelProfileRequest = z.infer<typeof WebPanelProfileRequestSchema>;

export const WebPanelOpenRequestSchema = z.strictObject({
  profileId: ProfileIdSchema,
  url: z.string().min(1).max(4096),
  bounds: WebPanelBoundsSchema,
});
export type WebPanelOpenRequest = z.infer<typeof WebPanelOpenRequestSchema>;

export const WebPanelLayoutRequestSchema = z.strictObject({
  profileId: ProfileIdSchema,
  bounds: WebPanelBoundsSchema.nullable(),
});
export type WebPanelLayoutRequest = z.infer<typeof WebPanelLayoutRequestSchema>;

export const WebPanelOpenExternalRequestSchema = z.strictObject({
  profileId: ProfileIdSchema,
  /** Optional explicitly displayed target (e.g. a blocked popup URL). */
  url: z.string().min(1).max(4096).optional(),
});
export type WebPanelOpenExternalRequest = z.infer<typeof WebPanelOpenExternalRequestSchema>;

export const WebPanelNavigateActionSchema = z.enum(['back', 'forward', 'reload']);
export type WebPanelNavigateAction = z.infer<typeof WebPanelNavigateActionSchema>;

export const WebPanelNavigateRequestSchema = z.strictObject({
  profileId: ProfileIdSchema,
  action: WebPanelNavigateActionSchema,
});
export type WebPanelNavigateRequest = z.infer<typeof WebPanelNavigateRequestSchema>;

export const WebPanelErrorCodeSchema = z.enum([
  'invalid-url',
  'blocked-protocol',
  'blocked-credentials',
  'blocked-local',
  'blocked-private',
  'blocked-port',
  'blocked-dns',
  'offline',
  'timeout',
  'certificate',
  'crashed',
  'http-error',
  'embed-denied',
  'profile-changed',
  'session-unavailable',
]);
export type WebPanelErrorCode = z.infer<typeof WebPanelErrorCodeSchema>;

export const WebPanelNoticeCodeSchema = z.enum([
  'popup-blocked',
  'download-blocked',
  'permission-denied',
  'navigation-blocked',
]);
export type WebPanelNoticeCode = z.infer<typeof WebPanelNoticeCodeSchema>;

export const WebPanelStatusSchema = z.enum(['empty', 'loading', 'ready', 'error', 'closed']);
export type WebPanelStatus = z.infer<typeof WebPanelStatusSchema>;

export const WebPanelNoticeSchema = z.strictObject({
  code: WebPanelNoticeCodeSchema,
  url: z.string().nullable(),
});
export type WebPanelNotice = z.infer<typeof WebPanelNoticeSchema>;

export const WebPanelStateSchema = z.strictObject({
  profileId: ProfileIdSchema,
  url: z.string().nullable(),
  title: z.string(),
  loading: z.boolean(),
  canGoBack: z.boolean(),
  canGoForward: z.boolean(),
  status: WebPanelStatusSchema,
  error: WebPanelErrorCodeSchema.nullable(),
  notice: WebPanelNoticeSchema.nullable(),
});
export type WebPanelState = z.infer<typeof WebPanelStateSchema>;

export const WebPanelQuoteSchema = z.strictObject({
  url: z.string(),
  title: z.string(),
  selection: z.string(),
});
export type WebPanelQuote = z.infer<typeof WebPanelQuoteSchema>;
