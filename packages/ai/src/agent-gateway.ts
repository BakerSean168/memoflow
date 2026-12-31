/** Server-only AI persistence/runtime bindings consumed by Agent Gateway composition. */
export { AiAssistedWorkflowRepository, AiAssistedWorkflowError } from './server/infrastructure';
export { taskWorkflowEntityId } from './server/shared/deterministic-entity-id';
export { createGatewayPermissionCheckpoint } from './server/permissions/gateway-permission-checkpoint';
export { PermissionPrismaRepository } from './server/permissions/permission-prisma.repository';
export {
  migrateLegacyPermissions,
  selectApplicationAccess,
} from './server/permissions/permission-migration';
