export type {
  LabelDto,
  LabelColor,
  CreateLabelCommand,
  UpdateLabelCommand,
  DeleteLabelCommand,
  ListLabelsQuery,
} from '@memoflow/label-contracts';
export { LabelColorSchema } from '@memoflow/label-contracts';
export { normalizeLabelName, validateLabelName, normalizeLabelColor } from './domain/label';
export type { LabelRecord, NewLabelRecord } from './domain/label';
export type { LabelListOptions, LabelRepository } from './domain/label-repository';
export {
  LabelService,
  labelCreationId,
  type LabelServiceOptions,
} from './application/label-service';
export {
  LabelPortableCapability,
  createLabelPortableCapability,
} from './application/label-portability';
export { PrismaLabelRepository } from './infrastructure/prisma/prisma-label.repository';
export { PowerSyncLabelRepository } from './infrastructure/powersync/powersync-label.repository';
export { createLabelBusinessDataPresence } from './infrastructure/business-data-presence';
export { createLabelPrismaPortableCapability } from './infrastructure/label-profile-import';
