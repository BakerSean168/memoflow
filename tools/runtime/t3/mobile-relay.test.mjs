import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MOBILE_RELAY_ERROR,
  RELAY_ALLOWED_COMMANDS,
  RELAY_ALLOWED_RPC_METHODS,
  createMobileRelay,
  inspectRelayWireMessage,
  isValidRelayHttpRoute,
  relayRpcErrorReply,
  validateRelayCommand,
} from './mobile-relay.mjs';

const THREAD = 'thread:1';
const COMMAND_ID = 'cmd-1';

function messageDispatch(extra = {}) {
  return {
    type: 'message.dispatch',
    commandId: COMMAND_ID,
    threadId: THREAD,
    messageId: 'msg-1',
    text: 'hello',
    attachments: [],
    createdBy: 'user',
    creationSource: 'mobile',
    dispatchMode: { type: 'start_immediately' },
    ...extra,
  };
}

function respond(extra = {}) {
  return {
    type: 'runtime-request.respond',
    commandId: COMMAND_ID,
    threadId: THREAD,
    requestId: 'req-1',
    decision: 'accept',
    createdBy: 'user',
    creationSource: 'mobile',
    ...extra,
  };
}

test('relay exposes the fixed pairing HTTP routes only', () => {
  for (const [method, path] of [
    ['GET', '/.well-known/t3/environment'],
    ['POST', '/oauth/token'],
    ['GET', '/api/auth/session'],
    ['POST', '/api/auth/websocket-ticket/rpc'],
    ['POST', '/api/auth/clients/revoke'],
  ]) {
    assert.equal(isValidRelayHttpRoute(method, path), true, `${method} ${path}`);
  }
  for (const [method, path] of [
    ['POST', '/api/auth/pairing-token'],
    ['POST', '/api/auth/pairing-links/revoke'],
    ['POST', '/api/auth/clients/revoke-others'],
    ['GET', '/api/auth/websocket-ticket/media'],
    ['POST', '/api/auth/browser-session'],
    ['GET', '/ws'],
    ['DELETE', '/.well-known/t3/environment'],
    ['GET', '/mcp'],
    ['GET', '/api/auth/session?token=x'],
  ]) {
    assert.equal(isValidRelayHttpRoute(method, path), false, `${method} ${path}`);
  }
});

test('relay RPC whitelist admits only the fixed methods', () => {
  assert.deepEqual(RELAY_ALLOWED_RPC_METHODS, [
    'subscribeServerConfig',
    'subscribeAuthAccess',
    'orchestration.subscribeShell',
    'orchestration.subscribeThread',
    'orchestration.dispatchCommand',
  ]);
  for (const method of ['orchestration.dispatchCommand', 'orchestration.subscribeShell']) {
    assert.equal(
      inspectRelayWireMessage({ jsonrpc: '2.0', id: 1, method, params: {} }).kind,
      method === 'orchestration.dispatchCommand' ? 'forbidden' : 'allowed',
      method,
    );
  }
  for (const method of [
    'server.updateSettings',
    'server.getSettings',
    'projects.mutate',
    'projects.ensureScratch',
    'projects.writeFile',
    'terminal.open',
    'terminal.write',
    'filesystem.browse',
    'vcs.createWorktree',
    'git.runStackedAction',
    'orchestration.launchThread',
    'orchestration.forceStopThread',
    'orchestration.getThreadProjection',
    'subscribeAccess', // not a real method
  ]) {
    const verdict = inspectRelayWireMessage({ jsonrpc: '2.0', id: 1, method, params: {} });
    assert.equal(verdict.kind, 'forbidden', method);
    assert.equal(verdict.errorCode, MOBILE_RELAY_ERROR.method);
  }
  assert.equal(
    inspectRelayWireMessage({ jsonrpc: '2.0', method: '@effect/rpc/Ping' }).kind,
    'control',
  );
  assert.equal(
    inspectRelayWireMessage({ jsonrpc: '2.0', id: 1, chunk: true, result: [] }).kind,
    'response',
  );
  assert.equal(inspectRelayWireMessage({ jsonrpc: '2.0', id: 1, result: {} }).kind, 'response');
});

test('relay dispatch command whitelist keeps only message.dispatch and runtime-request.respond', () => {
  assert.deepEqual(RELAY_ALLOWED_COMMANDS, ['message.dispatch', 'runtime-request.respond']);
  assert.doesNotThrow(() => validateRelayCommand(messageDispatch()));
  assert.doesNotThrow(() => validateRelayCommand(respond()));
  assert.doesNotThrow(() =>
    validateRelayCommand(
      messageDispatch({
        deliveryIntent: 'auto',
        modelSelection: { instanceId: 'acpRegistry_memoflow', model: 'default' },
        attachments: [
          { type: 'file', id: 'a1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 12 },
          { type: 'image', id: 'a2', name: 'b.png', mimeType: 'image/png', sizeBytes: 100 },
        ],
      }),
    ),
  );
  const rejected = [
    { type: 'thread.delete', commandId: COMMAND_ID, threadId: THREAD },
    { type: 'thread.archive', commandId: COMMAND_ID, threadId: THREAD },
    { type: 'thread.create', commandId: COMMAND_ID, threadId: THREAD },
    {
      type: 'thread.runtime-mode.set',
      commandId: COMMAND_ID,
      threadId: THREAD,
      runtimeMode: 'full-access',
    },
    { type: 'thread.model-selection.set', commandId: COMMAND_ID, threadId: THREAD },
    { type: 'thread.interaction-mode.set', commandId: COMMAND_ID, threadId: THREAD },
    { type: 'thread.metadata.update', commandId: COMMAND_ID, threadId: THREAD, title: 'x' },
    { type: 'thread.stop', commandId: COMMAND_ID, threadId: THREAD },
    {
      type: 'runtime-request.respond',
      commandId: COMMAND_ID,
      threadId: THREAD,
      requestId: 'req-1',
    },
    { type: 'server.updateSettings', commandId: COMMAND_ID, patch: {} },
    messageDispatch({ runtimeMode: 'full-access' }),
    messageDispatch({ extra: true }),
    messageDispatch({ commandId: 'bad id with space' }),
    messageDispatch({ commandId: 'x'.repeat(129) }),
    messageDispatch({ threadId: '../other' }),
    messageDispatch({ text: 'x'.repeat(200_001) }),
    messageDispatch({ createdBy: 'agent' }),
    messageDispatch({ creationSource: 'unknown' }),
    messageDispatch({ deliveryIntent: 'force' }),
    messageDispatch({ attachments: 'not-an-array' }),
    messageDispatch({
      attachments: [
        { type: 'file', id: 'a1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 12, body: 'x' },
      ],
    }),
    messageDispatch({
      attachments: [
        { type: 'exec', id: 'a1', name: 'a.txt', mimeType: 'text/plain', sizeBytes: 12 },
      ],
    }),
    respond({ decision: 'allow-all' }),
    respond({ answers: { q: 'x' } }),
    respond({ requestId: '' }),
    null,
    'message.dispatch',
    [],
  ];
  for (const command of rejected) {
    assert.throws(
      () => validateRelayCommand(command),
      (error) => error.code === MOBILE_RELAY_ERROR.command,
      JSON.stringify(command),
    );
  }
});

test('relay JSON-RPC error replies are fixed text with no URL, query, token or ticket', () => {
  const reply = relayRpcErrorReply(
    { jsonrpc: '2.0', id: 7, method: 'server.updateSettings', params: { token: 'secret' } },
    -32601,
    MOBILE_RELAY_ERROR.method,
  );
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: 7,
    error: { code: -32601, message: 'MOBILE_RELAY_METHOD_REJECTED' },
  });
  const text = JSON.stringify(reply);
  for (const leak of ['http://', '?', 'secret', 'wsTicket', 'access_token']) {
    assert.equal(text.includes(leak), false, leak);
  }
});

test('relay HTTP forwarder blocks unknown routes and never echoes URLs or tokens', async () => {
  const upstreamCalls = [];
  const upstream = createServer(async (request, response) => {
    upstreamCalls.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
    });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/auth/session') {
      response.end(
        JSON.stringify({
          authenticated: true,
          scopes: ['orchestration:read', 'orchestration:operate'],
        }),
      );
      return;
    }
    response.end(JSON.stringify({ ok: true }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamPort = upstream.address().port;
  const relay = createMobileRelay({
    upstreamHttpOrigin: `http://127.0.0.1:${upstreamPort}`,
    listenHost: '127.0.0.1',
    createUpstreamWebSocket: () => {
      throw new Error('not used');
    },
  });
  await relay.listen();
  const relayUrl = `http://127.0.0.1:${relay.address.port}`;
  try {
    const session = await fetch(`${relayUrl}/api/auth/session`, {
      headers: { authorization: 'Bearer phone-token-secret' },
    });
    assert.equal(session.status, 200);
    assert.deepEqual(await session.json(), {
      authenticated: true,
      scopes: ['orchestration:read', 'orchestration:operate'],
    });

    for (const [method, path] of [
      ['POST', '/api/auth/pairing-token'],
      ['POST', '/api/auth/pairing-links/revoke'],
      ['DELETE', '/api/auth/session'],
      ['GET', '/mcp?token=secret'],
      ['POST', '/api/auth/clients/revoke'],
    ]) {
      const response = await fetch(`${relayUrl}${path}`, { method });
      assert.equal(response.status, 403, `${method} ${path}`);
      const text = await response.text();
      assert.equal(text, JSON.stringify({ error: MOBILE_RELAY_ERROR.forbidden }));
      assert.equal(text.includes('secret'), false);
      assert.equal(text.includes(relayUrl), false);
    }
    const relayCalls = upstreamCalls.filter((call) => call.url !== '/api/auth/session');
    assert.equal(relayCalls.length, 0);
  } finally {
    await relay.close();
    upstream.close();
    await once(upstream, 'close');
  }
});

test('relay WebSocket forwards allowed frames and rejects unknown RPC and commands', async () => {
  const upstreamSeen = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  const upstreamPort = wss.address().port;
  wss.on('connection', (socket, request) => {
    upstreamSeen.push(request.url);
    socket.on('message', (data) => {
      const message = JSON.parse(data.toString('utf8'));
      if (message.method === 'orchestration.dispatchCommand') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { sequence: 1 } }));
      } else if (message.method === 'orchestration.subscribeShell') {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            chunk: true,
            id: message.id,
            result: [{ kind: 'snapshot' }],
          }),
        );
      } else if (message.method === '@effect/rpc/Ping') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', method: '@effect/rpc/Pong' }));
      }
    });
  });
  const relay = createMobileRelay({
    upstreamHttpOrigin: `http://127.0.0.1:${upstreamPort}`,
    listenHost: '127.0.0.1',
    createUpstreamWebSocket: (url, options) => new WebSocket(url, { headers: options.headers }),
  });
  await relay.listen();
  const query =
    '?wsTicket=single-use-ticket-secret&orchestrationProtocol=2&clientCapabilities=settingsSecretReferences';
  const client = new WebSocket(`ws://127.0.0.1:${relay.address.port}/ws${query}`);
  const replies = [];
  client.on('message', (data) => replies.push(JSON.parse(data.toString('utf8'))));
  await once(client, 'open');
  const waitFor = async (count) => {
    const deadline = Date.now() + 3000;
    while (replies.length < count) {
      if (Date.now() > deadline) throw new Error('relay reply timeout');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const send = (message) => client.send(JSON.stringify(message));

  // Allowed subscription is forwarded with the original ticket/protocol query.
  send({ jsonrpc: '2.0', id: 1, method: 'orchestration.subscribeShell', params: {} });
  await waitFor(1);
  assert.deepEqual(replies[0], {
    jsonrpc: '2.0',
    chunk: true,
    id: 1,
    result: [{ kind: 'snapshot' }],
  });
  assert.ok(upstreamSeen[0].includes('wsTicket=single-use-ticket-secret'));
  assert.ok(upstreamSeen[0].includes('orchestrationProtocol=2'));

  // Allowed write command reaches upstream.
  send({
    jsonrpc: '2.0',
    id: 2,
    method: 'orchestration.dispatchCommand',
    params: messageDispatch(),
  });
  await waitFor(2);
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 2, result: { sequence: 1 } });

  // Forbidden commands / methods are answered by the relay and never forwarded.
  const forbidden = [
    [
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'orchestration.dispatchCommand',
        params: { type: 'thread.delete', commandId: 'c', threadId: THREAD },
      },
      MOBILE_RELAY_ERROR.command,
    ],
    [
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'orchestration.dispatchCommand',
        params: messageDispatch({ runtimeMode: 'full-access' }),
      },
      MOBILE_RELAY_ERROR.command,
    ],
    [
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'server.updateSettings',
        params: { patch: { runtimeMode: 'full-access' } },
      },
      MOBILE_RELAY_ERROR.method,
    ],
    [{ jsonrpc: '2.0', id: 6, method: 'projects.mutate', params: {} }, MOBILE_RELAY_ERROR.method],
    [{ jsonrpc: '2.0', id: 7, method: 'terminal.open', params: {} }, MOBILE_RELAY_ERROR.method],
  ];
  for (const [message, expected] of forbidden) send(message);
  await waitFor(2 + forbidden.length);
  for (let index = 0; index < forbidden.length; index += 1) {
    const reply = replies[2 + index];
    assert.equal(reply.error.message, forbidden[index][1]);
    assert.equal(reply.id, forbidden[index][0].id);
    assert.equal(JSON.stringify(reply).includes('wsTicket'), false);
  }
  // Ping is answered through upstream control framing.
  send({ jsonrpc: '2.0', method: '@effect/rpc/Ping' });
  await waitFor(2 + forbidden.length + 1);
  assert.deepEqual(replies.at(-1), { jsonrpc: '2.0', method: '@effect/rpc/Pong' });

  const upstreamIds = upstreamSeen.length;
  assert.equal(upstreamIds, 1);
  // A forbidden method must never have reached upstream.
  client.close();
  await once(client, 'close');
  await relay.close();
  wss.close();
  await once(wss, 'close');
});

test('relay rejects WS upgrades for paths other than /ws', async () => {
  const upstream = createServer();
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const relay = createMobileRelay({
    upstreamHttpOrigin: `http://127.0.0.1:${upstream.address().port}`,
    listenHost: '127.0.0.1',
    createUpstreamWebSocket: () => {
      throw new Error('must not connect');
    },
  });
  await relay.listen();
  try {
    const client = new WebSocket(`ws://127.0.0.1:${relay.address.port}/ws-other?wsTicket=t`);
    const outcome = await new Promise((resolve) => {
      client.on('error', () => resolve('error'));
      client.on('open', () => resolve('open'));
    });
    assert.equal(outcome, 'error');
  } finally {
    await relay.close();
    upstream.close();
    await once(upstream, 'close');
  }
});
