import type { GatewayToolCheckpoint } from '@memoflow/agent-gateway';
import { ExternalMutationError } from '@memoflow/database/transaction';
import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { composeAgentGatewayModule } from './module';
import { createRequestContextMiddleware } from '../../shared/infrastructure/http/middlewares/request-context.middleware';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function fixture(oauthEnabled = false, trustProxyHops = 0, enabled = true) {
  const app = express();
  app.set('trust proxy', trustProxyHops);
  app.use(createRequestContextMiddleware());
  app.use(express.json({ limit: '256kb' }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('address');
  const base = `http://127.0.0.1:${address.port}`;
  const pats = {
    create: vi.fn().mockResolvedValue({ secret: 'one-time' }),
    list: vi.fn().mockResolvedValue([]),
    revoke: vi.fn().mockResolvedValue(true),
    authenticate: vi.fn().mockResolvedValue(null),
    consumeReadQuota: vi.fn().mockResolvedValue(true),
  };
  const audit = vi.fn();
  const auditQuery = { list: vi.fn().mockResolvedValue({ items: [], hasMore: false }) };
  const consumeIp = vi.fn().mockResolvedValue(true);
  const start = vi.fn(async () => {});
  const oauth = {
    list: vi.fn().mockResolvedValue([]),
    revoke: vi.fn().mockResolvedValue(undefined),
    authenticate: vi.fn().mockResolvedValue(null),
    consumeReadQuota: vi.fn().mockResolvedValue(true),
  };
  const module = composeAgentGatewayModule({
    admission: {
      start,
      destroy: async () => {},
      consumeIp,
      consumeOwner: async () => true,
    },
    enabled,
    toolCheckpoint: (async (_principal, _tool, work) => work()) satisfies GatewayToolCheckpoint,
    audience: `${base}/mcp`,
    cursorSecret: 'test-only-secret-'.repeat(3),
    trustedOrigins: ['https://memo.test'],
    pats,
    oauth: oauthEnabled ? oauth : undefined,
    goals: { getGoal: vi.fn(), searchGoalPage: vi.fn() },
    audit,
    auditQuery,
  });
  const router = express.Router();
  await module.register({
    app,
    router,
    middleware: {
      auth: (req, res, next) => {
        if (req.headers.authorization !== 'Bearer firstparty') {
          res.sendStatus(401);
          return;
        }
        Object.assign(req, { user: { identityId: 'owner-a', emailVerified: true } });
        next();
      },
      requireEmailVerified: (_req, _res, next) => next(),
      requireRole: () => (_req, _res, next) => next(),
    },
  } as never);
  app.use('/api/v1', router);
  return { base, pats, oauth, audit, auditQuery, consumeIp, start };
}
describe('Gateway API host admission', () => {
  it('mounts neither /mcp nor PAT management while the pilot switch is off', async () => {
    const f = await fixture(false, 0, false);
    const mcp = await fetch(`${f.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer firstparty' },
      body: '{}',
    });
    expect(mcp.status).toBe(404);
    const pats = await fetch(`${f.base}/api/v1/agent-connections/pats`, {
      headers: { authorization: 'Bearer firstparty' },
    });
    expect(pats.status).toBe(404);
    expect(f.audit).not.toHaveBeenCalled();
    expect(f.start).not.toHaveBeenCalled();
  });
  it('requires a first-party session, trusted Origin and strict input to mint a PAT', async () => {
    const f = await fixture();
    const url = `${f.base}/api/v1/agent-connections/pats`;
    const create = (authorization: string, origin?: string, body = { name: 'read pilot' }) =>
      fetch(url, {
        method: 'POST',
        headers: {
          authorization,
          'content-type': 'application/json',
          ...(origin ? { origin } : {}),
        },
        body: JSON.stringify(body),
      });
    expect((await create('Bearer pat', 'https://memo.test')).status).toBe(401);
    expect((await create('Bearer firstparty')).status).toBe(403);
    expect((await create('Bearer firstparty', 'https://evil.test')).status).toBe(403);
    expect(
      (
        await create('Bearer firstparty', 'https://memo.test', {
          name: 'read pilot',
          identityId: 'owner-b',
        } as never)
      ).status,
    ).toBe(400);
    expect(f.pats.create).not.toHaveBeenCalled();
    const created = await create('Bearer firstparty', 'https://memo.test');
    expect(created.status).toBe(201);
    expect(created.headers.get('cache-control')).toBe('no-store');
    expect(f.pats.create).toHaveBeenCalledWith(
      'owner-a',
      { name: 'read pilot', expiresInDays: 90, scopes: ['goals:read'] },
      expect.objectContaining({ source: 'http' }),
    );
    expect(f.audit).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'pat_create', outcome: 'OK', identityId: 'owner-a' }),
    );
  });
  it('requires a browser cookie session to state the acting identity', async () => {
    const f = await fixture();
    const url = `${f.base}/api/v1/agent-connections/pats`;
    const browser = (expectedIdentity?: string) =>
      fetch(url, {
        headers: {
          authorization: 'Bearer firstparty',
          cookie: 'better-auth.session_token=session-b',
          ...(expectedIdentity ? { 'x-memoflow-expected-identity': expectedIdentity } : {}),
        },
      });

    expect((await browser()).status).toBe(409);
    expect((await browser('owner-b')).status).toBe(409);
    expect(f.pats.list).not.toHaveBeenCalled();

    const accepted = await browser('owner-a');
    expect(accepted.status).toBe(200);
    expect(f.pats.list).toHaveBeenCalledWith(
      'owner-a',
      expect.objectContaining({ source: 'http' }),
    );
  });

  it('forwards the idempotency key and maps receipt conflicts to 409', async () => {
    const f = await fixture();
    const url = `${f.base}/api/v1/agent-connections/pats`;
    const create = (body: Record<string, unknown>) =>
      fetch(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer firstparty',
          origin: 'https://memo.test',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    expect(
      (
        await create({
          name: 'read pilot',
          scopes: ['goals:read'],
          idempotencyKey: 'web-click-1',
        })
      ).status,
    ).toBe(201);
    expect(f.pats.create).toHaveBeenCalledWith(
      'owner-a',
      {
        name: 'read pilot',
        expiresInDays: 90,
        scopes: ['goals:read'],
        idempotencyKey: 'web-click-1',
      },
      expect.objectContaining({ source: 'http' }),
    );

    f.pats.create.mockRejectedValueOnce(new ExternalMutationError('IDEMPOTENCY_CONFLICT'));
    const conflict = await create({
      name: 'read pilot',
      scopes: ['goals:read'],
      idempotencyKey: 'web-click-1',
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'IDEMPOTENCY_CONFLICT' });
    expect(f.audit).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'pat_create', outcome: 'HTTP_409' }),
    );
  });
  it('mounts root /mcp with independent credential verification and host checks', async () => {
    const f = await fixture();
    const denied = await fetch(`${f.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer firstparty' },
      body: '{}',
    });
    expect(denied.status).toBe(401);
    expect(denied.headers.get('x-request-id')).toBeTruthy();
    expect(f.pats.authenticate).not.toHaveBeenCalled();
    const badHost = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        `${f.base}/mcp`,
        { method: 'POST', headers: { host: 'evil.test', 'content-type': 'application/json' } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(badHost).toBe(403);
    expect(f.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'HOST_DENIED',
        scopeDecision: 'denied',
        requestId: expect.any(String),
      }),
    );
  });
  it('protects OAuth management with the first-party lane and audits its credential type', async () => {
    const f = await fixture(true);
    const id = '00000000-0000-4000-8000-000000000001';
    const url = `${f.base}/api/v1/agent-connections/oauth/${id}`;
    expect(
      (
        await fetch(url, {
          method: 'DELETE',
          headers: { authorization: 'Bearer oauth', origin: 'https://memo.test' },
        })
      ).status,
    ).toBe(401);
    expect(
      (await fetch(url, { method: 'DELETE', headers: { authorization: 'Bearer firstparty' } }))
        .status,
    ).toBe(403);
    expect(f.oauth.revoke).not.toHaveBeenCalled();
    const response = await fetch(url, {
      method: 'DELETE',
      headers: { authorization: 'Bearer firstparty', origin: 'https://memo.test' },
    });
    expect(response.status).toBe(204);
    expect(f.oauth.revoke).toHaveBeenCalledWith('owner-a', id);
    expect(f.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'oauth_revoke',
        credentialId: id,
        identityId: 'owner-a',
        outcome: 'OK',
      }),
    );
    const challenge = await fetch(`${f.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toContain(
      '/.well-known/oauth-protected-resource/mcp',
    );
  });
});

it('isolates proxy clients and ignores spoofed left-hand forwarded addresses', async () => {
  const f = await fixture(false, 1);
  for (const ip of ['198.51.100.1', '198.51.100.2']) {
    await fetch(`${f.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `203.0.113.99, ${ip}` },
      body: '{}',
    });
  }
  expect(f.consumeIp.mock.calls).toEqual([['198.51.100.1'], ['198.51.100.2']]);
});
it('ignores client-supplied forwarding headers without trusted proxy configuration', async () => {
  const f = await fixture();
  await fetch(`${f.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.99' },
    body: '{}',
  });
  expect(f.consumeIp).toHaveBeenCalledWith('127.0.0.1');
});

describe('Audit query API', () => {
  it('reads the session owner lane and forwards bounded filters', async () => {
    const f = await fixture();
    f.auditQuery.list.mockResolvedValueOnce({
      items: [
        {
          identityId: 'owner-a',
          credentialId: 'credential-a',
          effect: 'write',
          tool: 'goal_create',
          outcome: 'OK',
          scopeDecision: 'allowed',
          requestId: 'request-a',
          traceId: 'trace-a',
          receiptId: 'receipt-a',
          replayed: false,
          durationMs: 12,
          createdAt: new Date('2026-11-19T10:00:00.000Z'),
        },
      ],
      hasMore: false,
    });
    const response = await fetch(
      `${f.base}/api/v1/agent-connections/audit-events?credentialId=credential-a&requestId=request-a&from=2026-11-01T00:00:00Z&to=2026-11-19T23:59:59Z&limit=10&identityId=owner-b`,
      { headers: { authorization: 'Bearer firstparty' } },
    );
    expect(response.status).toBe(200);
    expect(f.auditQuery.list).toHaveBeenCalledWith('owner-a', {
      credentialId: 'credential-a',
      requestId: 'request-a',
      from: new Date('2026-11-01T00:00:00Z'),
      to: new Date('2026-11-19T23:59:59Z'),
      limit: 10,
    });
    expect(await response.json()).toEqual({
      data: {
        items: [
          {
            credentialId: 'credential-a',
            effect: 'write',
            tool: 'goal_create',
            outcome: 'OK',
            scopeDecision: 'allowed',
            requestId: 'request-a',
            traceId: 'trace-a',
            receiptId: 'receipt-a',
            replayed: false,
            durationMs: 12,
            createdAt: '2026-11-19T10:00:00.000Z',
          },
        ],
        hasMore: false,
      },
    });
    // Reading audit facts is not a credential mutation lane.
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('rejects an inverted time range without querying the store', async () => {
    const f = await fixture();
    const response = await fetch(
      `${f.base}/api/v1/agent-connections/audit-events?from=2026-11-19T00:00:00Z&to=2026-11-18T00:00:00Z`,
      { headers: { authorization: 'Bearer firstparty' } },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'INVALID_INPUT' });
    expect(f.auditQuery.list).not.toHaveBeenCalled();
  });
});
