import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { cp, readFile, mkdtemp, mkdir, rm, stat } from 'node:fs/promises';

import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// The test runner is outside the isolated T3 server and its managed ACP child.
// Give the SDK only the loopback URL. No desktop cookies, bootstrap data or OAuth provider.
async function checkIndependentClient(httpBaseUrl) {
  const client = new Client({ name: 'independent-fixture', version: '1.0.0' });
  let responseStatus;
  let challenge;
  const endpoint = new URL('/mcp', httpBaseUrl);
  assert.equal(endpoint.hostname, '127.0.0.1');
  const transport = new StreamableHTTPClientTransport(endpoint, {
    async fetch(url, init) {
      const response = await fetch(url, {
        ...init,
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      responseStatus = response.status;
      challenge = response.headers.get('www-authenticate');
      return response;
    },
  });
  try {
    await assert.rejects(client.connect(transport));
    assert.equal(responseStatus, 401);
    assert.match(challenge ?? '', /^Bearer\b/i);
    console.log('Independent MCP client stopped at authentication before tool discovery.');
  } finally {
    await client.close();
  }
}

export async function smoke(source, businessTools) {
  let openProfile;

  const root = await mkdtemp(path.join(tmpdir(), 'memoflow-t3-'));
  let visitCount = 0;
  const threadId = crypto.randomUUID();
  const stage = path.join(root, 'runtime');
  async function visit(name, create = false) {
    const profileDir = path.join(root, name);
    await mkdir(profileDir, { recursive: true });
    const env = {
      HOME: profileDir,
      USERPROFILE: profileDir,
      APPDATA: profileDir,
      LOCALAPPDATA: profileDir,
      XDG_CONFIG_HOME: profileDir,
      XDG_DATA_HOME: profileDir,
      XDG_CACHE_HOME: profileDir,
      TEMP: profileDir,
      TMP: profileDir,
      TMPDIR: profileDir,
      PATH:
        process.platform === 'win32'
          ? [stage, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter)
          : stage,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT,
    };
    const runtime = await openProfile({
      profileDir,
      env,
      shellEnvironmentPrepared: true,
      testClient: true,
      businessTools: create ? businessTools : undefined,
      executable: path.join(stage, process.platform === 'win32' ? 'node.exe' : 'node'),
      entry: path.join(stage, 'server/bin.mjs'),
      signal: new AbortController().signal,
      // Numbered so a multi-visit failure (a, b, a) names the visit that stalled.
      visit: ++visitCount,
    });
    try {
      if (create && businessTools) await checkIndependentClient(runtime.httpBaseUrl);
      const { initial } = runtime;
      assert.ok(initial.environmentId);
      assert.equal(initial.shell.kind, 'snapshot');
      assert.equal(initial.config.environment.environmentId, initial.environmentId);
      assert.ok((await stat(path.join(profileDir, 't3code/userdata/statev2.sqlite'))).size > 0);
      const existing = initial.shell.snapshot.threads.find((thread) => thread.id === threadId);
      if (create) {
        const instanceId = 'acpRegistry_memoflow';
        const discovery = AbortSignal.timeout(60000);
        const found = Promise.withResolvers();
        const listed = Promise.withResolvers();
        const monitor = new AbortController();
        const watchSignal = AbortSignal.any([discovery, monitor.signal]);
        const providerStream = runtime
          .subscribeProviders((rows) => {
            assert.ok(rows.every((row) => !('environment' in row) && !('config' in row)));
            if (rows.some((row) => row.instanceId === instanceId)) found.resolve();
          }, watchSignal)
          .catch(found.reject);
        const shellStream = runtime
          .subscribeProjection(
            undefined,
            (shell) => {
              if (shell.threads.some((row) => row.id === threadId)) listed.resolve();
            },
            watchSignal,
          )
          .catch(listed.reject);
        const observed = Promise.all([found.promise, listed.promise]);
        void observed.catch(() => {});
        try {
          await runtime.updateSettings({
            patch: {},
            providerInstanceMutation: {
              operation: 'create',
              instanceId,
              instance: {
                driver: 'acpRegistry',
                enabled: true,
                displayName: 'Isolated ACP test',
                // The v2 fixture acknowledges the user message before publishing idle.
                environment: [
                  ...(businessTools
                    ? [
                        {
                          name: 'MEMOFLOW_PROBE_TOOLS',
                          value: JSON.stringify(businessTools.definitions.map(({ name }) => name)),
                          sensitive: false,
                        },
                        {
                          name: 'MEMOFLOW_PROBE_RESULT',
                          value: path.join(root, 'result'),
                          sensitive: false,
                        },
                      ]
                    : []),
                  { name: 'T3_ACP_EMIT_V2_FIDELITY', value: '1', sensitive: false },
                ],
                config: {
                  source: 'local',
                  commandPath: path.join(stage, process.platform === 'win32' ? 'node.exe' : 'node'),
                  commandArgs: [
                    ...(businessTools
                      ? ['--import', new URL('./business-probe.mjs', import.meta.url).href]
                      : []),
                    path.resolve(
                      import.meta.dirname,
                      '../../../vendor/t3code/apps/server/scripts/acp-mock-agent.ts',
                    ),
                  ],
                },
              },
            },
          });
          await found.promise;
          const { projectId } = await runtime.ensureScratch();
          await runtime.dispatch({
            type: 'thread.create',
            commandId: crypto.randomUUID(),
            threadId,
            projectId,
            title: 'MemoFlow smoke',
            modelSelection: { instanceId, model: 'default' },
            runtimeMode: 'approval-required',
            interactionMode: 'default',
            branch: null,
            worktreePath: null,
            createdBy: 'user',
            creationSource: 'web',
          });
          await observed;
        } finally {
          monitor.abort();
          await Promise.all([providerStream, shellStream]);
        }
        const subscription = new AbortController();
        const ready = Promise.withResolvers();
        const completed = Promise.withResolvers();
        const deadline = AbortSignal.timeout(60000);
        const live = runtime.subscribeProjection(
          threadId,
          (projection) => {
            const wire = structuredClone(projection);
            assert.equal(wire.thread.id, threadId);
            assert.ok(Array.isArray(wire.queue.rows));
            assert.ok(Array.isArray(wire.pending.userInputs));
            ready.resolve();
            const status = wire.runs.at(-1)?.status;
            if (
              status === 'completed' &&
              wire.messages.some(
                (m) => m.role === 'assistant' && m.text === 'authoritative answer' && !m.streaming,
              )
            )
              completed.resolve();
            if (['failed', 'cancelled', 'interrupted'].includes(status))
              completed.reject(new Error('Test ACP run ' + status));
          },
          AbortSignal.any([subscription.signal, deadline]),
        );
        try {
          await Promise.race([ready.promise, live]);
          await runtime.dispatch({
            type: 'message.dispatch',
            commandId: crypto.randomUUID(),
            threadId,
            messageId: crypto.randomUUID(),
            text: 'MemoFlow smoke',
            modelSelection: { instanceId, model: 'default' },
            deliveryIntent: 'auto',
            attachments: [],
            createdBy: 'user',
            creationSource: 'web',
            dispatchMode: { type: 'start_immediately' },
          });
          try {
            await Promise.race([completed.promise, live]);
          } finally {
            if (businessTools)
              assert.equal(
                await readFile(path.join(root, 'result'), 'utf8').catch(() => 'no probe output'),
                'passed',
              );
          }
        } finally {
          subscription.abort();
          await live.catch(() => {});
        }
        const archiveStop = new AbortController();
        const archiveSignal = AbortSignal.any([archiveStop.signal, AbortSignal.timeout(30000)]);
        const opened = Promise.withResolvers();
        const archived = Promise.withResolvers();
        const restored = Promise.withResolvers();
        let sawArchive = false;
        const watchArchive = runtime.subscribeProjection(
          undefined,
          (shell) => {
            const active = shell.threads.some((row) => row.id === threadId);
            const hidden = shell.archivedThreads.some((row) => row.id === threadId);
            assert.ok(!(active && hidden));
            if (hidden) {
              sawArchive = true;
              archived.resolve();
            }
            if (active) (sawArchive ? restored : opened).resolve();
          },
          archiveSignal,
        );
        try {
          await Promise.race([opened.promise, watchArchive]);
          await runtime.dispatch({
            type: 'thread.archive',
            commandId: crypto.randomUUID(),
            threadId,
          });
          await Promise.race([archived.promise, watchArchive]);
          assert.ok(
            (await runtime.wireProjection()).archivedThreads.some((row) => row.id === threadId),
          );
          await runtime.dispatch({
            type: 'thread.unarchive',
            commandId: crypto.randomUUID(),
            threadId,
          });
          await Promise.race([restored.promise, watchArchive]);
        } finally {
          archiveStop.abort();
          await watchArchive.catch(() => {});
        }
      } else if (name === 'b') assert.equal(existing, undefined);
      else assert.equal(existing?.title, 'MemoFlow smoke');
      if (name === 'a') {
        const projection = await runtime.projection(threadId);
        assert.equal(projection.runs.at(-1)?.status, 'completed');
        assert.equal(projection.messages.find((m) => m.role === 'assistant')?.streaming, false);
        const wire = structuredClone(await runtime.wireProjection(threadId));
        assert.equal(wire.thread.title, 'MemoFlow smoke');
        assert.ok((await runtime.wireProjection()).threads.some((row) => row.id === threadId));
        assert.equal(projection.thread.title, 'MemoFlow smoke');
        assert.equal(
          projection.messages.find((m) => m.role === 'assistant')?.text,
          'authoritative answer',
        );
      }
      return initial.environmentId;
    } finally {
      await runtime.close();
    }
  }
  try {
    await cp(source, stage, { recursive: true });
    ({ openProfile } = await import(pathToFileURL(path.join(stage, 'adapter.mjs')).href));
    const first = await visit('a', true);
    assert.notEqual(await visit('b'), first);
    assert.equal(await visit('a'), first);
    console.log('T3 authenticated, completed an ACP turn, switched profiles and reopened SQLite.');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
if (import.meta.main)
  await smoke(path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '../../../dist/t3')));
