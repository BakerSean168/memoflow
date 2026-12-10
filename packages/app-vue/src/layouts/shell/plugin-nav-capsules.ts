/**
 * Business navigation entries contributed by the host (desktop plugin pages).
 *
 * They share the WindowHeader capsule list with the built-in modules, but open
 * a standalone business surface instead of a module tab, carry no summary
 * preview, and show a selected state on their own route. Web hosts provide no
 * entries, so the built-in navigation stays byte-for-byte the same there.
 */
import { Puzzle } from '@lucide/vue';
import type { PluginNavEntry } from '../../di/types';
import type { WindowHeaderCapsule } from './window-header-capsule';

/** Compare routes without query/hash or a trailing slash. */
function normalizePath(path: string): string {
  const bare = path.split(/[?#]/)[0] ?? path;
  return bare.length > 1 && bare.endsWith('/') ? bare.slice(0, -1) : bare;
}

export function pluginNavCapsules(
  entries: readonly PluginNavEntry[],
  activePath: string,
): WindowHeaderCapsule[] {
  return entries.map((entry) => ({
    id: `plugin:${entry.id}`,
    label: entry.label,
    route: entry.route,
    icon: Puzzle,
    placement: 'primary',
    preview: false,
    external: true,
    active: normalizePath(entry.route) === normalizePath(activePath),
  }));
}
