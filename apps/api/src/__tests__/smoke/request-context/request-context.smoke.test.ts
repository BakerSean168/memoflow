/** Locks request correlation across the global HTTP middleware. */
import express, { type Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import { expressAdapter } from '@memoflow/utils/result';
import { applyGlobalMiddleware } from '../../../shared/infrastructure/middleware/global';
import { applyErrorHandlers } from '../../../shared/infrastructure/middleware/error';
import { createAuthMiddleware } from '../../../shared/infrastructure/http/middlewares/auth-middleware';
import { HttpRequestMetricsRecorder } from '../../../shared/infrastructure/observability/http-request-metrics';
import { createInfrastructureRouter } from '../../../shared/infrastructure/http/routes/infrastructure-routes';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function createApp(): Promise<{ app: Express }> {
  const app = express();
  const recorder = new HttpRequestMetricsRecorder();
  applyGlobalMiddleware(app, recorder);

  const auth = createAuthMiddleware({
    resolveNodePrincipal: async (headers: Record<string, unknown>) => {
      if (headers.authorization === 'Bearer valid-token') {
        return {
          identityId: 'identity-smoke-1',
          sessionId: 'session-smoke-1',
          email: 'smoke@example.com',
          emailVerified: true,
        };
      }
      return null;
    },
  } as never);

  app.get(
    '/api/echo',
    auth,
    expressAdapter(() => Promise.resolve(ok({ message: 'echo' }))),
  );
  app.get('/api/goals/:id', auth, (req, res) => {
    res.json({ id: (req.params as { id: string }).id });
  });
  app.use('/', createInfrastructureRouter(recorder));

  applyErrorHandlers(app);
  return { app };
}

describe('Request Context smoke', () => {
  afterEach(() => vi.restoreAllMocks());

  it('echoes a client-supplied X-Request-Id on a JSON route and in the envelope traceId', async () => {
    const { app } = await createApp();
    const res = await request(app)
      .get('/api/echo')
      .set('Authorization', 'Bearer valid-token')
      .set('X-Request-Id', 'client-abc-123');

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toBe('client-abc-123');
    expect(res.body.ok).toBe(true);
    expect(res.body.traceId).toBe('client-abc-123');
  });

  it('generates a UUID when no X-Request-Id is sent and uses it everywhere', async () => {
    const { app } = await createApp();
    const res = await request(app).get('/api/echo').set('Authorization', 'Bearer valid-token');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_PATTERN);
    expect(res.body.traceId).toBe(res.headers['x-request-id']);
  });

  it('falls back to a UUID for an invalid X-Request-Id', async () => {
    const { app } = await createApp();
    const res = await request(app)
      .get('/api/echo')
      .set('Authorization', 'Bearer valid-token')
      .set('X-Request-Id', 'bad header value with spaces');
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(UUID_PATTERN);
    expect(res.body.traceId).toBe(res.headers['x-request-id']);
  });

  it('auth failure and 404 preserve the entry request correlation envelope', async () => {
    const { app } = await createApp();
    const authFailure = await request(app).get('/api/echo').set('X-Request-Id', 'auth-fail-1');
    expect(authFailure.status).toBe(401);
    expect(authFailure.headers['x-request-id']).toBe('auth-fail-1');
    expect(authFailure.body.traceId).toBe('auth-fail-1');

    const notFound = await request(app).get('/api/not-a-route');
    expect(notFound.status).toBe(404);
    expect(notFound.headers['x-request-id']).toMatch(UUID_PATTERN);
    expect(notFound.body.traceId).toBe(notFound.headers['x-request-id']);
  });
});
