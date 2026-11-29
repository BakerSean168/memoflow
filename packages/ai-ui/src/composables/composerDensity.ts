import type { ComposerDensity } from '../ai-ui-host';

/** Below this chat-column width the composer keeps icon-only controls. */
export const COMPOSER_ICON_DENSITY_MAX = 480;
/** Below this chat-column width the composer switches to compact spacing. */
export const COMPOSER_COMPACT_DENSITY_MAX = 640;

/**
 * The composer now lives in the chat column and measures its own width; the
 * shell no longer owns a host rectangle or a density token.
 */
export function resolveComposerDensity(hostWidth: number): ComposerDensity {
  if (hostWidth < COMPOSER_ICON_DENSITY_MAX) return 'icon';
  if (hostWidth < COMPOSER_COMPACT_DENSITY_MAX) return 'compact';
  return 'comfortable';
}
