import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ProfilePasswordStore } from '../../../apps/desktop/src/main/profile/profile-password-store';
import { openBusiness } from './business.mjs';

// No CLI path or persistent profile discovery. The runner supplies a private temporary cwd.
if (!process.send) throw new Error('Use run.mjs');
let [{ profile, password, bootstrap, port }] = await once(process, 'message');
const root = process.cwd();
const guard = new DatabaseSync(join(root, 'owner.sqlite'));
try {
  guard.exec('BEGIN EXCLUSIVE');
} catch (error) {
  if (error.errcode !== 5) throw error;
  process.send({ error: 'busy' });
  guard.close();
  process.disconnect();
  process.exit(0);
}

const store = new ProfilePasswordStore(root);
let key, business, writer, reader;
let tail = Promise.resolve();
let stopping = false;

async function lock() {
  writer = reader = undefined;
  await business?.close();
  business = undefined;
  key?.fill(0);
  key = undefined;
}

async function dispatch(req, res) {
  const reply = (status, body) => {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(JSON.stringify(body));
  };
  const headers = req.headers;
  const host = '127.0.0.1:' + req.socket.localPort;
  if (stopping || headers.host !== host) return reply(403, 'host');
  // A same-origin document for the optional Chromium read probe. No embedded credentials.
  if (req.method === 'GET' && req.url === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html',
      'Content-Security-Policy': "default-src 'none'; connect-src 'self'; frame-ancestors 'none'",
    });
    return res.end('<title>Probe</title><output></output>');
  }
  if (
    req.method !== 'POST' ||
    headers.origin !== 'http://' + host ||
    headers['x-profile'] !== profile ||
    headers['transfer-encoding'] ||
    headers['content-length'] !== '0'
  )
    return reply(403, 'denied');
  if (headers['x-version'] !== '1') return reply(409, 'version');
  const authorized = (token) => token && headers.authorization === 'Bearer ' + token;
  if (req.url === '/unlock' && authorized(bootstrap) && !key) {
    bootstrap = undefined;
    key = await store.unlock(profile, password);
    password = undefined;
    business = await openBusiness(root, profile);
    writer = crypto.randomUUID();
    reader = crypto.randomUUID();
    return reply(200, { writer, reader });
  }
  if (!authorized(writer) && !authorized(reader)) return reply(401, 'unauthorized');
  if (req.url === '/read') return reply(200, await business.read());
  if (!authorized(writer)) return reply(403, 'scope');
  if (req.url === '/create') return reply(200, await business.create());
  if (req.url === '/lock') {
    await lock();
    return reply(200, 'locked');
  }
  return reply(404, 'unknown');
}

const server = createServer({ requestTimeout: 5000, maxHeaderSize: 4096 }, (req, res) => {
  tail = tail
    .then(() => dispatch(req, res))
    .catch((error) => {
      console.error(error);
      res.destroy();
      void stop();
    });
});
server.maxConnections = 8;
async function stop() {
  if (stopping) return;
  stopping = true;
  const closed = new Promise((resolve) => server.close(resolve));
  server.closeAllConnections();
  await tail;
  await closed;
  await lock();
  guard.close();
  if (process.connected) process.disconnect();
}

try {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  if (!(await store.hasCredential(profile))) {
    const initial = randomBytes(32);
    await store.setCredential(profile, password, initial);
    initial.fill(0);
  }
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  process.once('message', stop);
  if (process.connected) process.send({ port: server.address().port });
  else await stop();
} catch (error) {
  if (error.code !== 'EADDRINUSE') throw error;
  process.send({ error: 'port' });
  await stop();
}
