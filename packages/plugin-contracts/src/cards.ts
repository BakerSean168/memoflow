import { z } from 'zod';

/**
 * Host-native summary cards (`contributes.cards`).
 *
 * A plugin declares *what* to show; the host owns *how* it looks. Card data is
 * never embedded in the manifest: each card points at a declared export that
 * the host calls through its bounded capability face at render time. Only the
 * three shapes below may be rendered, and the host renders them as DOM it owns —
 * plugin markup never enters the host page.
 */

export const PLUGIN_CARD_SURFACES = ['plugin-home', 'goal-detail'] as const;
export const PluginCardSurfaceSchema = z.enum(PLUGIN_CARD_SURFACES);
export type PluginCardSurface = z.infer<typeof PluginCardSurfaceSchema>;

export const PluginCardKindSchema = z.enum(['metric', 'summary', 'link']);
export type PluginCardKind = z.infer<typeof PluginCardKindSchema>;

/** `stale` marks a value the plugin knows is behind its source. */
export const PluginCardStatusSchema = z.enum(['ok', 'stale']);
export type PluginCardStatus = z.infer<typeof PluginCardStatusSchema>;

const cardId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/);
const title = z.string().min(1).max(120);
const label = z.string().min(1).max(160);
const sourceRef = z.string().min(1).max(240);
const revision = z.string().min(1).max(64);
const asOf = z.iso.datetime({ offset: true });
/**
 * Host-owned routes a link card may target. Enumerated from the real router:
 *
 * - `packages/app-vue/src/router/index.ts` — the app shell's own `''` (AI
 *   workspace) plus the module route tables injected below and the
 *   `additionalRoutes` seam.
 * - `packages/goal-ui|task-ui|routine-ui|schedule-ui|repository-ui|notification-ui/src/router/index.ts`
 *   — `/goals`, `/tasks`, `/routines`, `/schedule`, `/repository`,
 *   `/notifications`.
 * - `packages/app-vue/src/router/index.ts` — `/ai/chat`, a deep-link redirect to `/`.
 * - `apps/desktop/src/renderer/plugins/routes.ts` (injected through
 *   `additionalRoutes` in `bootstrap/app.ts`) — the plugin page `/plugins/:pluginId`.
 *
 * Deliberately absent: `/settings` (settings), `/auth` (authentication),
 * `/account` (account management, which redirects into Settings), and the
 * dev-only `/sse-monitor` diagnostic. Anything else — including the catch-all
 * and arbitrary URLs — is rejected because it is not listed here.
 */
export const PLUGIN_CARD_LINK_ROUTES = [
  '/',
  '/goals',
  '/tasks',
  '/routines',
  '/schedule',
  '/repository',
  '/notifications',
  '/ai/chat',
  '/plugins',
] as const;
export type PluginCardLinkRoute = (typeof PLUGIN_CARD_LINK_ROUTES)[number];

/** Normalizes the route to a pathname and returns `undefined` if it is not one. */
function cardLinkPathname(route: string): string | undefined {
  let pathname: string;
  let segments: string[];
  try {
    pathname = new URL(route, 'https://host.invalid').pathname;
    // Decode per segment so `%2e%2e` cannot smuggle a path the router would
    // resolve elsewhere; malformed escapes fail the whole route.
    segments = pathname.split('/').map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
  if (segments.some((segment) => segment === '.' || segment === '..' || segment.includes('\\')))
    return undefined;
  return '/' + segments.slice(1).join('/');
}

/** True when a card link targets a governed host surface, never settings/auth/admin. */
export function isPluginCardLinkRoute(route: string): boolean {
  const pathname = cardLinkPathname(route);
  if (pathname === undefined) return false;
  return PLUGIN_CARD_LINK_ROUTES.some((base) =>
    base === '/' ? pathname === '/' : pathname === base || pathname.startsWith(`${base}/`),
  );
}

/** Host-owned route only; a card can never carry an arbitrary URL or leave the allowlist. */
const hostRoute = z
  .string()
  .min(1)
  .max(240)
  .regex(/^\/(?!\/)[^\s]*$/, 'Expected a host route')
  .refine(isPluginCardLinkRoute, 'Expected a host-owned card link route');

const base = {
  id: cardId,
  surface: PluginCardSurfaceSchema,
  title,
  sourceRef,
  asOf,
  revision,
  status: PluginCardStatusSchema.default('ok'),
};

/**
 * Where a live value comes from: a declared export (`plugin.*` capability id),
 * never a host import and never inline fetching logic.
 */
export const PluginCardDataSourceSchema = z
  .object({
    capability: z
      .string()
      .max(160)
      .regex(/^plugin\.[a-z0-9_.-]+$/),
    input: z.unknown().optional(),
  })
  .strict();
export type PluginCardDataSource = z.infer<typeof PluginCardDataSourceSchema>;

export const PluginMetricCardSchema = z
  .object({
    ...base,
    kind: z.literal('metric'),
    value: z.number().finite(),
    label,
    unit: z.string().min(1).max(32),
    source: PluginCardDataSourceSchema,
  })
  .strict();
export type PluginMetricCard = z.infer<typeof PluginMetricCardSchema>;

export const PluginSummaryCardSchema = z
  .object({
    ...base,
    kind: z.literal('summary'),
    value: z.string().min(1).max(500),
    label,
    source: PluginCardDataSourceSchema,
  })
  .strict();
export type PluginSummaryCard = z.infer<typeof PluginSummaryCardSchema>;

export const PluginLinkCardSchema = z
  .object({
    ...base,
    kind: z.literal('link'),
    value: z.string().min(1).max(120),
    target: z.object({ route: hostRoute }).strict(),
  })
  .strict();
export type PluginLinkCard = z.infer<typeof PluginLinkCardSchema>;

/** The only card shapes the host renders; unknown kinds and extra fields fail. */
export const PluginCardDescriptorSchema = z.discriminatedUnion('kind', [
  PluginMetricCardSchema,
  PluginSummaryCardSchema,
  PluginLinkCardSchema,
]);
export type PluginCardDescriptor = z.infer<typeof PluginCardDescriptorSchema>;

/**
 * A package-declared card that predates host-native rendering: it names one of
 * its own tools, and the host keeps it as a declaration only. Nothing in this
 * shape is rendered or fetched by the host; a plugin opts into host cards by
 * publishing a `PluginCardDescriptor` (with `surface` and `source`) instead.
 */
export const PluginCardDeclarationSchema = z
  .object({
    id: cardId,
    kind: PluginCardKindSchema,
    tool: z.string().min(1).max(160),
  })
  .strict();
export type PluginCardDeclaration = z.infer<typeof PluginCardDeclarationSchema>;

/** A manifest card is either host-rendered or a package-owned declaration. */
export const PluginManifestCardSchema = z.union([
  PluginCardDescriptorSchema,
  PluginCardDeclarationSchema,
]);
export type PluginManifestCard = z.infer<typeof PluginManifestCardSchema>;

/** Narrow to the shapes the host renders; declarations stay inert. */
export function isHostCard(card: PluginManifestCard): card is PluginCardDescriptor {
  return 'surface' in card;
}

/** A card's live value, validated per kind before it reaches the renderer. */
export const PluginCardValueResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metric'), value: z.number().finite() }).strict(),
  z.object({ kind: z.literal('summary'), value: z.string().min(1).max(500) }).strict(),
]);
export type PluginCardValueResult = z.infer<typeof PluginCardValueResultSchema>;

/**
 * Renderer-facing view. `unavailable` carries a closed reason code only: a
 * plugin's raw failure text never crosses into the host page.
 */
export const PluginCardUnavailableReasonSchema = z.enum([
  'CAPABILITY_UNAVAILABLE',
  'VALUE_INVALID',
]);
export type PluginCardUnavailableReason = z.infer<typeof PluginCardUnavailableReasonSchema>;

export const PluginCardViewSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('ready'),
      card: PluginCardDescriptorSchema,
      value: z.union([z.number().finite(), z.string().min(1).max(500)]),
    })
    .strict(),
  z
    .object({
      state: z.literal('unavailable'),
      card: PluginCardDescriptorSchema,
      reason: PluginCardUnavailableReasonSchema,
    })
    .strict(),
]);
export type PluginCardView = z.infer<typeof PluginCardViewSchema>;

export const PluginCardsReadRequestSchema = z
  .object({
    pluginId: z.string().min(1),
    surface: PluginCardSurfaceSchema,
    /** The generation the caller received with its UI session. */
    generation: z.number().int().nonnegative(),
  })
  .strict();
export type PluginCardsReadRequest = z.infer<typeof PluginCardsReadRequestSchema>;

export const PluginCardErrorCodeSchema = z.enum([
  'CARD_INVALID_REQUEST',
  'CARD_NOT_ENABLED',
  'CARD_STALE_HANDLE',
]);
export type PluginCardErrorCode = z.infer<typeof PluginCardErrorCodeSchema>;

/** Owner-facing contract text; never derived from the plugin's error object. */
export const PLUGIN_CARD_ERROR_MESSAGES: Record<PluginCardErrorCode, string> = {
  CARD_INVALID_REQUEST: 'Invalid summary card request',
  CARD_NOT_ENABLED: 'Plugin summary cards are unavailable',
  CARD_STALE_HANDLE: 'Plugin summary cards are unavailable for this generation',
};

export const PluginCardsReadResponseSchema = z.union([
  z.object({ ok: z.literal(true), cards: z.array(PluginCardViewSchema) }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.object({ code: PluginCardErrorCodeSchema, message: z.string().max(200) }).strict(),
    })
    .strict(),
]);
export type PluginCardsReadResponse = z.infer<typeof PluginCardsReadResponseSchema>;

/**
 * Cross-plugin read used by surfaces that do not own one plugin session (the
 * Goal detail page): the host aggregates every enabled plugin that contributes
 * cards to the surface. There is no generation on the wire — the host opens and
 * validates a fresh handle per plugin inside Main.
 */
export const PluginCardsReadAllRequestSchema = z
  .object({
    surface: PluginCardSurfaceSchema,
  })
  .strict();
export type PluginCardsReadAllRequest = z.infer<typeof PluginCardsReadAllRequestSchema>;

export const PluginCardGroupSchema = z
  .object({
    pluginId: z.string().min(1),
    cards: z.array(PluginCardViewSchema),
  })
  .strict();
export type PluginCardGroup = z.infer<typeof PluginCardGroupSchema>;

export const PluginCardsReadAllResponseSchema = z.union([
  z.object({ ok: z.literal(true), groups: z.array(PluginCardGroupSchema) }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.object({ code: PluginCardErrorCodeSchema, message: z.string().max(200) }).strict(),
    })
    .strict(),
]);
export type PluginCardsReadAllResponse = z.infer<typeof PluginCardsReadAllResponseSchema>;
