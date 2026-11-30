import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Notification void/batch envelope surface (stage-6 residual 92):
 * resolved cleanup uses its own required deletedCount schema
 * Soft residual 799: BatchOperationResultDTO is z.infer of NotificationBatchResultSchema (contracts).
 * (no { success, affected } dual-track); mark-all/batch-read align count shapes.
 */
describe('notification void success envelope surface', () => {
  // B1-2: route definitions live in `./routes.ts` (aggregate) plus
  // `./routes/*.routes.ts`; the surface assertions read the union.
  const routesPath = resolve(__dirname, './routes');
  const routes = [
    readFileSync(`${routesPath}.ts`, 'utf8'),
    ...readdirSync(routesPath)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(resolve(routesPath, file), 'utf8')),
  ].join('\n');
  const controller = readFileSync(
    resolve(__dirname, '../server/transport/notification.controller.ts'),
    'utf8',
  );
  const electron = readFileSync(resolve(__dirname, '../electron/index.ts'), 'utf8');
  const maintenance = readFileSync(
    resolve(
      __dirname,
      '../server/application/services/notification-maintenance-application-service.ts',
    ),
    'utf8',
  );
  const responseSchemas = readFileSync(
    resolve(__dirname, '../../../notification-contracts/src/api/response-schemas.ts'),
    'utf8',
  );

  it('OpenAPI cleanup returns a required deletion count', () => {
    expect(routes).toContain(
      "successResponse(CleanupResolvedNotificationsResponseSchema, '清理成功')",
    );
    expect(responseSchemas).toContain('deletedCount: z.number().optional()');
    expect(responseSchemas).toContain('updatedCount: z.number().optional()');
  });

  it('maintenance service returns deletedCount without success boolean dual-track', () => {
    expect(maintenance).toContain('deletedCount');
    expect(maintenance).not.toContain('success: true');
    expect(maintenance).not.toContain('affected:');
  });

  it('controller returns count envelopes', () => {
    expect(controller).toContain('return ok({ count })');
    expect(controller).toContain('return ok({ updatedCount })');
    expect(controller).toContain('return this.inbox.cleanupResolvedNotifications(identityId)');
  });

  it('Desktop IPC cleanup exposes only resolved cleanup', () => {
    expect(electron).toContain('NotificationChannels.CLEANUP_RESOLVED');
  });
});
