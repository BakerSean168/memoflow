/**
 * Browser/mobile-safe Label runtime seam (#1689 F1-a).
 *
 * Exposes only `LabelService`, `PowerSyncLabelRepository`, and the domain /
 * contract types needed by the offline Capacitor WebView runtime. Every export
 * is imported from its concrete module — NOT the root barrel — so Prisma
 * adapters, `@memoflow/database`, and Node-only dependencies never enter the
 * mobile bundle.
 */
export { LabelService, type LabelServiceOptions } from '../application/label-service';
export { PowerSyncLabelRepository } from '../infrastructure/powersync/powersync-label.repository';
export { normalizeLabelName, validateLabelName } from '../domain/label';
export type { LabelRecord, NewLabelRecord } from '../domain/label';
export type { LabelListOptions, LabelRepository } from '../domain/label-repository';
export type {
  CreateLabelCommand,
  DeleteLabelCommand,
  LabelColor,
  LabelDto,
  ListLabelsQuery,
  UpdateLabelCommand,
} from '@memoflow/label-contracts';
