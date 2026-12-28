import { randomUUID } from 'node:crypto';
import type { Plugin } from 'vite';
import { endpoint, failure, requestSchema, type Reply, type Task } from './src/local/protocol.ts';

type Grant = { client: string; expires: number };

// Each listener and Profile generation owns a separate set of short-lived grants.
export function createGrants() {
  const tickets = new Map<string, Grant>();
  const sessions = new Map<string, Grant>();

  return {
    authorize(
      req: { requestId: string; client: string } & (
        | { method: 'confirm' }
        | { method: 'exchange'; ticket: string }
        | { method: string; session: string }
      ),
      now: number,
    ) {
      const { client, requestId } = req;
      for (const grants of [tickets, sessions]) {
        for (const [key, grant] of grants) if (grant.expires <= now) grants.delete(key);
      }

      if (!('session' in req) && req.method === 'confirm') {
        const ticket = randomUUID();
        tickets.set(ticket, { client, expires: now + 15000 });
        return { kind: 'ticket', requestId, ticket } as const;
      }
      if ('ticket' in req) {
        const grant = tickets.get(req.ticket);
        tickets.delete(req.ticket);
        if (grant?.client !== client) return failure(requestId, 'denied');
        const session = randomUUID();
        sessions.set(session, { client, expires: now + 15 * 60_000 });
        return { kind: 'session', requestId, session } as const;
      }

      if (sessions.get(req.session)?.client !== client) return failure(requestId, 'denied');

      return null;
    },
    disconnect(session: string) {
      sessions.delete(session);
    },
    revoke() {
      tickets.clear();
      sessions.clear();
    },
  };
}

// One instance, one synthetic Profile, fixed list/rename scopes. No desktop or cloud credentials.
export function createFixture() {
  const grants = createGrants();
  const writes = new Map<string, string>();
  const tasks: Task[] = ['确认周末的火车时刻', '整理徒步路线', '预订山间小屋'].map((name) => ({
    id: randomUUID(),
    name,
    version: 1,
  }));
  let lockedUntil = 0;

  function dispatch(input: unknown): Reply {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) return failure(randomUUID(), 'invalid');
    const req = parsed.data;
    const { requestId } = req;
    const now = Date.now();
    if (req.version !== 1) return failure(requestId, 'incompatible');
    if (now < lockedUntil) return failure(requestId, 'locked');
    const reply = grants.authorize(req, now);
    if (reply) return reply;
    if (!('session' in req)) return failure(requestId, 'denied');
    const snapshot = (committed: boolean): Reply => ({
      kind: 'snapshot',
      requestId,
      tasks: structuredClone(tasks),
      committed,
    });
    switch (req.method) {
      case 'disconnect':
        grants.disconnect(req.session);
        return { kind: 'disconnected', requestId };
      case 'fixture.fail':
        if (req.fault === 'locked' || req.fault === 'denied') {
          grants.revoke();
          if (req.fault === 'locked') lockedUntil = now + 10000;
        } else grants.disconnect(req.session);
        return failure(requestId, req.fault);
      case 'tasks.list':
        return snapshot(!!req.receipt && writes.has(req.receipt));
      case 'tasks.rename': {
        // Synchronous compare + commit. Receipt survives tab reauthorization, never a restart.
        const fingerprint = JSON.stringify([req.task, req.name, req.expectedVersion]);
        const prior = writes.get(req.key);
        if (prior) return prior === fingerprint ? snapshot(true) : failure(requestId, 'conflict');
        const task = tasks.find((item) => item.id === req.task);
        if (!task || task.version !== req.expectedVersion) return failure(requestId, 'conflict');
        task.name = req.name;
        task.version++;
        writes.set(req.key, fingerprint);
        return snapshot(true);
      }
    }
  }
  return dispatch;
}

export function localFixturePlugin(): Plugin {
  return {
    name: 'memoflow-local-fixture',
    apply: 'serve',
    configureServer(server) {
      const dispatch = createFixture();
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== endpoint) return next();
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json');
        const host = '127.0.0.1:' + req.socket.localPort;
        if (
          req.socket.localAddress !== '127.0.0.1' ||
          req.headers.host !== host ||
          req.headers.origin !== 'http://' + host ||
          req.method !== 'POST' ||
          req.headers['content-type'] !== 'application/json'
        ) {
          res.statusCode = 403;
          res.end(JSON.stringify(failure(randomUUID(), 'denied')));
          return;
        }
        try {
          let body = '';
          req.setEncoding('utf8');
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 4096) throw new Error();
          }
          res.end(JSON.stringify(dispatch(JSON.parse(body))));
        } catch {
          res.statusCode = 400;
          res.end(JSON.stringify(failure(randomUUID(), 'invalid')));
        }
      });
    },
  };
}
