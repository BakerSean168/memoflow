import {
  PLUGIN_CARD_ERROR_MESSAGES,
  PluginCardsReadRequestSchema,
  type PluginCardDescriptor,
  type PluginCardErrorCode,
  type PluginCardSurface,
  type PluginCardView,
  type PluginCardsReadResponse,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';

/** The bounded face the host uses to read a plugin's declared export. */
export interface PluginCardExportPort {
  readonly call: (capability: string, input: unknown) => Promise<unknown>;
}

export interface PluginCardServiceDeps {
  readonly registry: Pick<PluginRegistry, 'installations'>;
  readonly exports: PluginCardExportPort;
}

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

/** Metric exports answer `{ value: number }`, summaries `{ value: string }`. */
function readValue(card: PluginCardDescriptor, raw: unknown): PluginCardView {
  if (card.kind === 'link') return { state: 'ready', card, value: card.value };
  const value =
    typeof raw === 'object' && raw !== null && 'value' in raw
      ? (raw as { value: unknown }).value
      : undefined;
  if (card.kind === 'metric')
    return typeof value === 'number' && Number.isFinite(value)
      ? { state: 'ready', card, value }
      : unavailable(card, 'VALUE_INVALID');
  return typeof value === 'string' && value.length > 0 && value.length <= 500
    ? { state: 'ready', card, value }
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
   * Returns host-renderable views for one surface. Link cards are static; every
   * other card fetches its value through the export port. A failing, missing or
   * non-read export degrades to `unavailable` with a closed reason code — the
   * plugin's own error text never becomes part of the view.
   */
  async function read(
    handle: PluginCardHandle,
    surface: PluginCardSurface,
  ): Promise<PluginCardView[]> {
    const installation = current(handle);
    const cards = installation.manifest.contributes.cards.filter(
      (card) => card.surface === surface,
    );
    return Promise.all(
      cards.map(async (card) => {
        if (card.kind === 'link') return { state: 'ready' as const, card, value: card.value };
        try {
          const raw = await deps.exports.call(card.source.capability, card.source.input);
          return readValue(card, raw);
        } catch {
          return unavailable(card, 'CAPABILITY_UNAVAILABLE');
        }
      }),
    );
  }

  const failure = (code: PluginCardErrorCode): PluginCardsReadResponse => ({
    ok: false,
    error: { code, message: PLUGIN_CARD_ERROR_MESSAGES[code] },
  });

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

  return { open, read, readRequest };
}

export type PluginCardService = ReturnType<typeof createPluginCardService>;
