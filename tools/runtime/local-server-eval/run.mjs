import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

const workspace = resolve(import.meta.dirname, '../../..');
const dist = join(workspace, 'dist');
await mkdir(dist, { recursive: true });
const bundle = await mkdtemp(join(dist, 'probe-'));
const outfile = join(bundle, 'owner.mjs');
const root = await mkdtemp(join(tmpdir(), 'memoflow-eval-'));
const live = new Set();

async function fixture() {
  return {
    cwd: await mkdtemp(join(root, 'profile-')),
    profile: 'IdentityId_' + crypto.randomUUID(),
    password: crypto.randomUUID(),
  };
}

async function launch({ cwd, profile, password }, port = 0) {
  const bootstrap = crypto.randomUUID();
  const child = fork(outfile, [], { cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH } });
  live.add(child);
  const exit = once(child, 'exit').then(([code, signal]) => {
    live.delete(child);
    return signal ?? code;
  });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(30000) });
  child.send({ profile, password, bootstrap, port });
  const [message] = await Promise.race([
    ready,
    exit.then(() => {
      throw new Error('Owner failed to start');
    }),
  ]);
  if (message.error) {
    assert.equal(await exit, 0);
    return message;
  }
  const origin = 'http://127.0.0.1:' + message.port;
  function call(path, token, status = 200, extra = {}) {
    return new Promise((accept, reject) => {
      const req = request(
        origin + '/' + path,
        {
          agent: false,
          method: 'POST',
          signal: AbortSignal.timeout(15000),
          headers: {
            Origin: origin,
            'X-Profile': profile,
            'X-Version': '1',
            Authorization: 'Bearer ' + token,
            ...extra,
          },
        },
        (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('error', reject);
          res.on('end', () => {
            if (res.statusCode !== status)
              reject(new Error(path + ' returned ' + res.statusCode + ': ' + body));
            else accept(JSON.parse(body));
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
  }
  async function stop(mode) {
    if (mode === 'crash') child.kill('SIGKILL');
    else if (mode === 'orphan') child.disconnect();
    else child.send('stop');
    assert.equal(
      await Promise.race([exit, delay(10000, 'timeout', { ref: false })]),
      mode === 'crash' ? 'SIGKILL' : 0,
    );
    await assert.rejects(call('read', 'expired'), { code: 'ECONNREFUSED' });
  }
  return {
    child,
    origin,
    profile,
    port: message.port,
    call,
    unlock: (status) => call('unlock', bootstrap, status),
    stop,
  };
}

async function exercise() {
  const a = await fixture();
  const b = await fixture();
  const race = await Promise.all([launch(a), launch(a)]);
  assert.equal(race.filter((o) => o.error === 'busy').length, 1);
  const first = race.find((o) => !o.error);
  assert.deepEqual(await launch(b, first.port), { error: 'port' });
  const { writer, reader } = await first.unlock();
  await first.call('read', reader, 403, { Host: 'wrong.invalid' });
  await first.call('read', reader, 403, { Origin: 'null' });
  await first.call('read', reader, 403, { 'X-Profile': b.profile });
  await first.call('read', reader, 409, { 'X-Version': '2' });
  await first.call('create', reader, 403);
  await first.call('read', 'unknown', 401);
  await first.call('unknown', writer, 404);
  const [id, retry] = await Promise.all([
    first.call('create', writer),
    first.call('create', writer),
  ]);
  assert.equal(retry, id);
  // Every call uses a fresh TCP connection. Leave no client connected at due time.
  await delay(600);
  const expected = {
    total: 1,
    id,
    name: 'Local probe',
    jobs: [{ status: 'succeeded' }],
    attempts: [{ outcome: 'succeeded' }],
    calls: [{ plan: id }],
  };
  assert.deepEqual(await first.call('read', reader), expected);
  const other = await launch(b);
  const keys = await other.unlock();
  await other.call('read', reader, 401);
  assert.deepEqual(await other.call('read', keys.reader), {
    total: 0,
    jobs: [],
    attempts: [],
    calls: [],
  });
  await other.stop('orphan');
  await first.stop('crash');
  const recovered = await launch(a);
  const next = await recovered.unlock();
  await recovered.call('read', reader, 401);
  assert.equal(await recovered.call('create', next.writer), id);
  await delay(400);
  assert.deepEqual(await recovered.call('read', next.reader), expected);
  await recovered.call('lock', next.writer);
  await recovered.unlock(401);
  await recovered.call('read', next.reader, 401);
  await recovered.call('create', next.writer, 401);
  await recovered.stop();
  const final = await launch(a);
  const fresh = await final.unlock();
  assert.deepEqual(await final.call('read', fresh.reader), expected);
  await final.stop();
  console.log(
    'PASS: one owner, task, invocation, attempt and handler call. Isolation, crash, restart, lock and shutdown verified.',
  );
}

try {
  await build({
    absWorkingDir: workspace,
    entryPoints: [join(import.meta.dirname, 'owner.mjs')],
    outfile,
    tsconfig: 'tsconfig.workspace-paths.json',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['@powersync/node', 'argon2'],
    banner: {
      js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });
  if (process.argv.includes('--measure')) {
    const { measure } = await import('./measure.mjs');
    await measure({ fixture, launch, root });
  } else await exercise();
  assert.equal(live.size, 0);
} finally {
  await Promise.all(
    [...live].map(async (child) => {
      const closed = once(child, 'exit');
      child.kill('SIGKILL');
      await closed;
    }),
  );
  await rm(root, { recursive: true, force: true });
  await rm(bundle, { recursive: true, force: true });
}
