// ──────────────────────────────────────────────
// Table factories
// ──────────────────────────────────────────────

import { type ColumnsType, Table } from '@powersync/common';

// PowerSync DELETE has no data payload. Capture its base at the SQLite
// mutation, not at upload time when the row is already gone.
export function versionedTable<C extends ColumnsType>(
  columns: C,
  extraColumns: (keyof C & string)[] = [],
) {
  return new Table(columns, {
    trackPrevious: { columns: ['identity_id', 'version', ...extraColumns] },
  });
}
