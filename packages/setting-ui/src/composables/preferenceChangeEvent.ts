/**
 * Single rehydration signal for canonical user preferences.
 *
 * PowerSync table changes arrive as `db:tables-changed` from the desktop
 * shell; preference imports (which write through the owner, not the sync
 * stream) dispatch the same event so bootstrap and the settings section
 * rehydrate through one path instead of each import site inventing its own.
 */
export const PREFERENCE_TABLE = 'user_preference_records';

export function isPreferenceTablesChanged(event: Event): boolean {
  const tables = (event as CustomEvent<{ tables?: unknown }>).detail?.tables;
  return Array.isArray(tables) && tables.includes(PREFERENCE_TABLE);
}

export function dispatchPreferenceTablesChanged(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('db:tables-changed', {
      detail: { tables: [PREFERENCE_TABLE], modules: ['setting'] },
    }),
  );
}
