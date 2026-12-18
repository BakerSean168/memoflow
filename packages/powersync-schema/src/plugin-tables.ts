// ──────────────────────────────────────────────
// Plugin host
// ──────────────────────────────────────────────

import { column, Table } from '@powersync/common';

export const plugin_installations = new Table({ metadata: column.text }, { localOnly: true });

export const plugin_datasets = new Table(
  { plugin_id: column.text, metadata: column.text },
  { localOnly: true },
);

export const plugin_grants = new Table(
  { plugin_id: column.text, metadata: column.text },
  { localOnly: true },
);

export const plugin_audit = new Table(
  { plugin_id: column.text, action: column.text, created_at: column.integer },
  { localOnly: true },
);
