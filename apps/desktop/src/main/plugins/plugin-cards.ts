import {
  PLUGIN_CARD_ERROR_MESSAGES,
  PluginCardValueResultSchema,
  PluginCardsReadAllRequestSchema,
  PluginCardsReadRequestSchema,
  type PluginCardDescriptor,
  type PluginCardErrorCode,
  type PluginCardGroup,
  type PluginCardSurface,
  type PluginCardView,
  type PluginCardsReadAllResponse,
  type PluginCardsReadResponse,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';

/** The bounded face the host uses to read a plugin's declared export. */
export interface PluginCardExportPort {
  readonly call: (capability: string, input: unknown) => Promise<unknown>;
}

export interface PluginCardServiceDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'cardsForSurface'>;
  readonly exports: PluginCardExportPort;
  /**
   * Export ids granted to a plugin, resolved by the composition root from
   * `plugin_grants`. A plugin with no explicit row keeps the manifest's full
   * declaration; the callback is invoked on every fetch, so a grants-UI write
   * applies to the next read without restarting the plugin.
   */
  readonly granted: (pluginId: string) => ReadonlySet<string>;
}

/**
 * The most a single card fetch may hold the host surface. Card fetches are
 * decoupled from the export tool's own timeout: a slow export must not keep the
 * whole plugin-home surface waiting for its full 120s tool budget.
 */
export const PLUGIN_CARD_FETCH_TIMEOUT_MS = 10_000;

/**
 * A card handle pins one enabled generation, mirroring the tool registry: a
 * disable, update or uninstall bumps the generation and every older handle
 * fails instead of rendering data from code that is no longer running.
 */
export interface PluginCardHandle {
  readonly pluginId: string;
  readonly generation: number;
}

export class PluginCardError extends Error {
  constructor(readonly code: PluginCardErrorCode) {
    super(PLUGIN_CARD_ERROR_MESSAGES[code]);
    this.name = 'PluginCardError';
  }
}

const unavailable = (
  card: PluginCardDescriptor,
  reason: 'CAPABILITY_UNAVAILABLE' | 'VALUE_INVALID',
): PluginCardView => ({ state: 'unavailable', card, reason });

/**
 * Races one export call against the card budget. A late result after the
 * timeout is discarded: the promise has already settled, so it can never write
 * into a view that the host already rendered.
 */
function fetchWithinCardBudget<T>(work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('PLUGIN_CARD_FETCH_TIMEOUT')),
      PLUGIN_CARD_FETCH_TIMEOUT_MS,
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Metric exports answer `{ value: number }`, summaries `{ value: string }`. */
function readValue(
  card: Exclude<PluginCardDescriptor, { kind: 'link' }>,
  raw: unknown,
): PluginCardView {
  const parsed = PluginCardValueResultSchema.safeParse(
    typeof raw === 'object' && raw !== null && 'value' in raw
      ? { kind: card.kind, value: (raw as { value: unknown }).value }
      : undefined,
  );
  return parsed.success
    ? { state: 'ready', card, value: parsed.data.value }
    : unavailable(card, 'VALUE_INVALID');
}

export function createPluginCardService(deps: PluginCardServiceDeps) {
  /** Only an enabled installation yields a handle; everything else is absent. */
  function open(pluginId: string): PluginCardHandle {
    const installation = deps.registry.installations.get(pluginId);
    if (!installation || installation.state !== 'enabled')
      throw new PluginCardError('CARD_NOT_ENABLED');
    return Object.freeze({ pluginId, generation: installation.generation });
  }

  function current(handle: PluginCardHandle): PluginInstallation {
    const installation = deps.registry.installations.get(handle.pluginId);
    if (!installation || installation.state !== 'enabled')
      throw new PluginCardError('CARD_NOT_ENABLED');
    if (installation.generation !== handle.generation)
      throw new PluginCardError('CARD_STALE_HANDLE');
    return installation;
  }

  /**
   * Delivery-point recheck after parallel card reads or aggregation waits:
   * the handle must still be the enabled generation and each ready source
   * card must still be declared and granted. Revocation degrades that card to
   * `unavailable`; a stale/disabled handle keeps the existing handle errors so
   * readRequest maps them and readAll drops the group.
   */
  function settle(handle: PluginCardHandle, views: readonly PluginCardView[]): PluginCardView[] {
    const installation = current(handle);
    const declared = new Set(installation.manifest.capabilities.exports);
    const granted = deps.granted(installation.manifest.id);
    return views.map((view) => {
      const card = view.card;
      if (card.kind === 'link') return view;
      if (!declared.has(card.source.capability) || !granted.has(card.source.capability))
        return unavailable(card, 'CAPABILITY_UNAVAILABLE');
      return view;
    });
  }

  /**
   * Returns host-renderable views for one surface. Link cards are static; every
   * other card fetches its value through the export port only when the manifest
   * declares the source export and the plugin is granted it. A failing,
   * missing, ungranted or slow export degrades to `unavailable` with a closed
   * reason code — the plugin's own error text never becomes part of the view.
   */
  async function read(
    handle: PluginCardHandle,
    surface: PluginCardSurface,
  ): Promise<PluginCardView[]> {
    const installation = current(handle);
    const cards = deps.registry.cardsForSurface(installation.manifest.id, surface);
    const declared = new Set(installation.manifest.capabilities.exports);
    const views = await Promise.all(
      cards.map(async (card) => {
        if (card.kind === 'link') return { state: 'ready' as const, card, value: card.value };
        const granted = deps.granted(installation.manifest.id);
        if (!declared.has(card.source.capability) || !granted.has(card.source.capability))
          return unavailable(card, 'CAPABILITY_UNAVAILABLE');
        try {
          const raw = await fetchWithinCardBudget(
            deps.exports.call(card.source.capability, card.source.input),
          );
          return readValue(card, raw);
        } catch {
          return unavailable(card, 'CAPABILITY_UNAVAILABLE');
        }
      }),
    );
    return settle(handle, views);
  }

  const failure = (code: PluginCardErrorCode): PluginCardsReadResponse => ({
    ok: false,
    error: { code, message: PLUGIN_CARD_ERROR_MESSAGES[code] },
  });

  /**
   * Aggregates one surface across every enabled plugin, in registry order. The
   * caller has no plugin session, so the host opens its own handle per plugin;
   * handles are snapped first so a lifecycle bump during another plugin's fetch
   * invalidates that plugin's handle instead of serving cards from newer code.
   * A plugin that cannot be opened or read (disabled, stale generation, any
   * other handle failure) contributes zero cards instead of failing the whole
   * surface. Card-level failures still degrade through `read()` to `unavailable`
   * and never leak plugin text.
   */
  async function readAll(surface: PluginCardSurface): Promise<readonly PluginCardGroup[]> {
    const handles: PluginCardHandle[] = [];
    for (const [pluginId, installation] of deps.registry.installations) {
      if (installation.state !== 'enabled') continue;
      try {
        handles.push(open(pluginId));
      } catch {
        // Disabled between the scan and the open: contributes nothing.
      }
    }
    const groups: PluginCardGroup[] = [];
    const groupFor = (pluginId: string, cards: PluginCardView[]): PluginCardGroup =>
      Object.freeze({
        pluginId,
        cards: Object.freeze(cards) as PluginCardView[],
      });
    for (const handle of handles) {
      try {
        const cards = await read(handle, surface);
        if (cards.length) groups.push(groupFor(handle.pluginId, cards));
      } catch {
        // Stale or disabled handle: this plugin contributes nothing to the surface.
      }
    }
    // Earlier groups waited while later plugins read. Re-check each handle and
    // live grant before delivering the aggregate; revocation degrades a card,
    // while a stale/disabled handle drops that group as above.
    const settled: PluginCardGroup[] = [];
    for (const group of groups) {
      const handle = handles.find((candidate) => candidate.pluginId === group.pluginId);
      if (!handle) continue;
      try {
        const cards = settle(handle, group.cards);
        if (cards.length) settled.push(groupFor(group.pluginId, cards));
      } catch {
        // Stale or disabled during another plugin's read: contributes nothing.
      }
    }
    return Object.freeze(settled);
  }

  /** IPC adapter: validates the wire request and never throws across the boundary. */
  async function readRequest(payload: unknown): Promise<PluginCardsReadResponse> {
    const parsed = PluginCardsReadRequestSchema.safeParse(payload);
    if (!parsed.success) return failure('CARD_INVALID_REQUEST');
    try {
      const handle = open(parsed.data.pluginId);
      if (handle.generation !== parsed.data.generation)
        throw new PluginCardError('CARD_STALE_HANDLE');
      return { ok: true, cards: await read(handle, parsed.data.surface) };
    } catch (error) {
      return failure(error instanceof PluginCardError ? error.code : 'CARD_NOT_ENABLED');
    }
  }

  /** Aggregating IPC adapter; an unknown surface is rejected before any plugin runs. */
  async function readAllRequest(payload: unknown): Promise<PluginCardsReadAllResponse> {
    const parsed = PluginCardsReadAllRequestSchema.safeParse(payload);
    if (!parsed.success)
      return {
        ok: false,
        error: {
          code: 'CARD_INVALID_REQUEST',
          message: PLUGIN_CARD_ERROR_MESSAGES.CARD_INVALID_REQUEST,
        },
      };
    try {
      return { ok: true, groups: [...(await readAll(parsed.data.surface))] };
    } catch (error) {
      const code = error instanceof PluginCardError ? error.code : 'CARD_NOT_ENABLED';
      return { ok: false, error: { code, message: PLUGIN_CARD_ERROR_MESSAGES[code] } };
    }
  }

  return { open, read, readRequest, readAll, readAllRequest };
}

export type PluginCardService = ReturnType<typeof createPluginCardService>;
