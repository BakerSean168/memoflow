// MemoFlow-controlled LAN entry for paired phones (#1690 C-a-3a).
//
// The upstream T3 server stays bound to loopback and the paired phone only
// talks to this relay. The relay exposes the fixed pairing/auth surface and a
// whitelisted subset of the RPC WebSocket, so `orchestration:operate` never
// reaches the general `dispatchCommand` or management RPCs on the LAN.
//
// HTTP (fixed method + path, no generic proxy):
//   GET  /.well-known/t3/environment
//   POST /oauth/token
//   GET  /api/auth/session
//   POST /api/auth/websocket-ticket/rpc
//   POST /api/auth/clients/revoke           (body-less, fixed purpose)
// The last route answers 405/403 directly: mobile access tokens never carry
// `access:write`, so revocation goes through the desktop's own admin bearer
// (the desktop confirms the phone's exchanged session id out-of-band and
// calls `/api/auth/clients/revoke` itself). A LAN caller cannot name a client.
//
// WebSocket (/ws): frames are Effect RPC JSON-RPC 2.0 envelopes:
//   request  { jsonrpc: "2.0", method: <tag>, params, id?, headers?, discard? }
//   control  { jsonrpc: "2.0", method: "@effect/rpc/<Tag>", params? }
//   response { jsonrpc: "2.0", id, result? | error? | chunk?: true, result? }
// The relay forwards the single-use `wsTicket`, `orchestrationProtocol` and
// `clientCapabilities` query parameters untouched, keeps Stream/Ping/Ack
// framing intact, and only forwards:
//   - subscribeServerConfig / subscribeAuthAccess
//   - orchestration.subscribeShell / orchestration.subscribeThread
//   - orchestration.dispatchCommand with message.dispatch / runtime-request.respond
//     and nothing else (no extra fields, no management fields/actions).
// Unknown methods, unknown command types, extra fields, management actions
// (thread.delete, runtime-mode change, server.updateSettings, provider
// changes, terminal/preview/filesystem/vcs, ...) are answered with a fixed
// JSON-RPC error before anything reaches upstream. Errors and logs never carry
// a credential, token, ticket, full URL or query string.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

export const MOBILE_RELAY_ERROR = Object.freeze({
  forbidden: 'MOBILE_RELAY_FORBIDDEN',
  method: 'MOBILE_RELAY_METHOD_REJECTED',
  command: 'MOBILE_RELAY_COMMAND_REJECTED',
  payload: 'MOBILE_RELAY_PAYLOAD_REJECTED',
  upstream: 'MOBILE_RELAY_UPSTREAM_ERROR',
});

const RELAY_HTTP_ROUTES = Object.freeze([
  Object.freeze({ method: 'GET', path: '/.well-known/t3/environment' }),
  Object.freeze({ method: 'POST', path: '/oauth/token' }),
  Object.freeze({ method: 'GET', path: '/api/auth/session' }),
  Object.freeze({ method: 'POST', path: '/api/auth/websocket-ticket/rpc' }),
  Object.freeze({ method: 'POST', path: '/api/auth/clients/revoke' }),
]);
const RELAY_ROUTE_SET = new Set(RELAY_HTTP_ROUTES.map((route) => `${route.method} ${route.path}`));
const RELAY_WS_PATH = '/ws';

/** RPC methods the relay forwards to upstream (never management methods). */
export const RELAY_ALLOWED_RPC_METHODS = Object.freeze([
  'subscribeServerConfig',
  'subscribeAuthAccess',
  'orchestration.subscribeShell',
  'orchestration.subscribeThread',
  'orchestration.dispatchCommand',
]);
const RELAY_ALLOWED_RPC_SET = new Set(RELAY_ALLOWED_RPC_METHODS);

/** The only two write commands a paired phone may dispatch. */
export const RELAY_ALLOWED_COMMANDS = Object.freeze([
  'message.dispatch',
  'runtime-request.respond',
]);
const RELAY_ALLOWED_COMMAND_SET = new Set(RELAY_ALLOWED_COMMANDS);

/** Exact allowed keys per command; anything else is rejected (no runtime mode, no settings). */
const EXACT_KEYS = Object.freeze({
  'message.dispatch': Object.freeze([
    'type',
    'commandId',
    'threadId',
    'messageId',
    'text',
    'attachments',
    'createdBy',
    'creationSource',
    'deliveryIntent',
    'dispatchMode',
    'modelSelection',
  ]),
  'runtime-request.respond': Object.freeze([
    'type',
    'commandId',
    'threadId',
    'requestId',
    'decision',
    'feedback',
    'createdBy',
    'creationSource',
  ]),
});

const COMMAND_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const THREAD_ID_PATTERN = /^[A-Za-z0-9:_.-]{1,256}$/;
const ATTACHMENT_ID_PATTERN = /^[a-z0-9_-]{1,128}$/i;
const CREATION_SOURCES = new Set(['web', 'mobile', 'mcp', 'provider', 'server']);
const DECISIONS = new Set(['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Fixed, secret-free relay error. Never embeds a URL, query, token or ticket. */
export class MobileRelayError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MobileRelayError';
    this.code = code;
  }
}

export function isValidRelayHttpRoute(method, path) {
  return RELAY_ROUTE_SET.has(`${String(method ?? '').toUpperCase()} ${path}`);
}

export function isAllowedRelayRpcMethod(method) {
  return typeof method === 'string' && RELAY_ALLOWED_RPC_SET.has(method);
}

/** Runtime whitelist for one `orchestration.dispatchCommand` payload. */
export function validateRelayCommand(command) {
  if (!isRecord(command) || typeof command.type !== 'string') {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay command is invalid');
  }
  if (!RELAY_ALLOWED_COMMAND_SET.has(command.type)) {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay command is not allowed');
  }
  const allowedKeys = EXACT_KEYS[command.type];
  if (Object.keys(command).some((key) => !allowedKeys.includes(key))) {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay command carries extra fields');
  }
  if (
    typeof command.commandId !== 'string' ||
    !COMMAND_ID_PATTERN.test(command.commandId) ||
    command.commandId.length > 128
  ) {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay command id is invalid');
  }
  if (typeof command.threadId !== 'string' || !THREAD_ID_PATTERN.test(command.threadId)) {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay thread id is invalid');
  }
  if (command.createdBy !== undefined && command.createdBy !== 'user') {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay command actor is invalid');
  }
  if (command.creationSource !== undefined && !CREATION_SOURCES.has(command.creationSource)) {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay creation source is invalid');
  }
  if (command.type === 'message.dispatch') {
    if (typeof command.messageId !== 'string' || !COMMAND_ID_PATTERN.test(command.messageId)) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay message id is invalid');
    }
    if (typeof command.text !== 'string' || command.text.length > 200_000) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay message text is invalid');
    }
    if (!Array.isArray(command.attachments) || command.attachments.length > 100) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay attachments are invalid');
    }
    for (const attachment of command.attachments) {
      if (
        !isRecord(attachment) ||
        (attachment.type !== 'image' && attachment.type !== 'file') ||
        typeof attachment.id !== 'string' ||
        !ATTACHMENT_ID_PATTERN.test(attachment.id) ||
        typeof attachment.name !== 'string' ||
        attachment.name.length === 0 ||
        attachment.name.length > 255 ||
        typeof attachment.mimeType !== 'string' ||
        attachment.mimeType.length === 0 ||
        attachment.mimeType.length > 100 ||
        !Number.isInteger(attachment.sizeBytes) ||
        attachment.sizeBytes < 0 ||
        Object.keys(attachment).some(
          (key) => !['type', 'id', 'name', 'mimeType', 'sizeBytes'].includes(key),
        )
      ) {
        throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay attachment is invalid');
      }
    }
    if (
      command.deliveryIntent !== undefined &&
      !['auto', 'steer', 'restart'].includes(command.deliveryIntent)
    ) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay delivery intent is invalid');
    }
    if (command.modelSelection !== undefined && !isRecord(command.modelSelection)) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay model selection is invalid');
    }
  } else {
    if (typeof command.requestId !== 'string' || !COMMAND_ID_PATTERN.test(command.requestId)) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay request id is invalid');
    }
    if (command.decision === undefined || !DECISIONS.has(command.decision)) {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay decision is invalid');
    }
    if (command.feedback !== undefined && typeof command.feedback !== 'string') {
      throw new MobileRelayError(MOBILE_RELAY_ERROR.command, 'Relay feedback is invalid');
    }
  }
  return command;
}

/**
 * Validate one decoded JSON-RPC wire message.
 * Returns `{ kind: 'request' | 'allowed' | 'control' | 'malformed', method?, command? }`.
 * `malformed` messages are dropped; `forbidden` must be answered with `rpcError`.
 */
export function inspectRelayWireMessage(message) {
  if (!isRecord(message)) return { kind: 'malformed' };
  if (message.jsonrpc !== '2.0') return { kind: 'malformed' };
  // Control frames (Ping/Pong/Ack/Interrupt/Eof) are forwarded untouched.
  if (typeof message.method === 'string' && message.method.startsWith('@effect/rpc/')) {
    return { kind: 'control', method: message.method };
  }
  if (typeof message.method !== 'string') {
    // Responses from the client (stream chunks / exits to server-originated
    // requests) are forwarded untouched.
    return { kind: 'response' };
  }
  // Client-originated requests are the only thing the server originates
  // requests for on this socket; a client sending a request-shaped message
  // with an unknown method is denied.
  if (!isAllowedRelayRpcMethod(message.method)) {
    return { kind: 'forbidden', code: -32601, errorCode: MOBILE_RELAY_ERROR.method };
  }
  if (message.method === 'orchestration.dispatchCommand') {
    try {
      validateRelayCommand(message.params);
    } catch {
      return { kind: 'forbidden', code: -32602, errorCode: MOBILE_RELAY_ERROR.command };
    }
  }
  return { kind: 'allowed', method: message.method };
}

/** JSON-RPC error body answered by the relay itself (fixed, secret-free). */
export function relayRpcErrorReply(message, code, errorCode) {
  const id = typeof message?.id === 'string' || typeof message?.id === 'number' ? message.id : null;
  return {
    jsonrpc: '2.0',
    ...(id === null ? {} : { id }),
    error: { code, message: errorCode },
  };
}

/** RFC 6455 Sec-WebSocket-Accept for the relay's own 101 response. */
function webSocketAccept(key) {
  return createHash('sha1')
    .update(String(key ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}

/**
 * Small incremental RFC 6455 client-frame decoder (masked frames from the
 * phone). Returns decoded frames; handles fragmentation by buffering until
 * FIN. Binary frames are ignored. This keeps the relay dependency-free.
 */
export function createClientFrameDecoder() {
  let buffer = Buffer.alloc(0);
  let fragments = null;
  return {
    push(chunk) {
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
      const frames = [];
      for (;;) {
        if (buffer.length < 2) return frames;
        const first = buffer[0];
        const second = buffer[1];
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < offset + 2) return frames;
          length = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (length === 127) {
          if (buffer.length < offset + 8) return frames;
          length = Number(buffer.readBigUInt64BE(offset));
          offset += 8;
        }
        if (length > 16 * 1024 * 1024) return frames;
        const maskBytes = masked ? 4 : 0;
        if (buffer.length < offset + maskBytes + length) return frames;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        offset += maskBytes;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        offset += length;
        buffer = buffer.subarray(offset);
        if (mask) {
          for (let index = 0; index < payload.length; index += 1) {
            payload[index] ^= mask[index % 4];
          }
        }
        if (opcode === 0x0) {
          if (fragments === null) continue;
          fragments.push(payload);
          if (fin) {
            frames.push({
              opcode: fragments.opcode,
              text: Buffer.concat(fragments).toString('utf8'),
              payload: Buffer.alloc(0),
            });
            fragments = null;
          }
          continue;
        }
        if (opcode === 0x1 && !fin) {
          fragments = [payload];
          fragments.opcode = 0x1;
          continue;
        }
        frames.push({
          opcode,
          text: opcode === 0x1 ? payload.toString('utf8') : '',
          payload,
        });
      }
    },
  };
}

/**
 * Create the LAN relay for one Profile. `upstreamHttpOrigin` is the loopback
 * origin (`http://127.0.0.1:<port>`). WebSocket and HTTP implementations are
 * injected so the module can run in tests without upstream internals.
 */
export function createMobileRelay({
  upstreamHttpOrigin,
  listenHost,
  listenPort = 0,
  fetchImpl = globalThis.fetch,
  createUpstreamWebSocket,
  httpServerFactory = createServer,
}) {
  const upstream = new URL(upstreamHttpOrigin);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new MobileRelayError(MOBILE_RELAY_ERROR.forbidden, 'Relay upstream must be HTTP');
  }
  const controller = new AbortController();
  let closed = false;
  const sockets = new Set();

  async function forwardHttp(request, response) {
    const url = new URL(request.url ?? '/', 'http://relay.invalid');
    if (!isValidRelayHttpRoute(request.method, url.pathname)) {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: MOBILE_RELAY_ERROR.forbidden }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/clients/revoke') {
      // Fixed-purpose revoke: body-less and answered by the desktop itself
      // (mobile tokens lack access:write); the LAN caller never names a client.
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: MOBILE_RELAY_ERROR.forbidden }));
      return;
    }
    const chunks = [];
    let total = 0;
    if (request.method === 'POST') {
      for await (const chunk of request) {
        total += chunk.length;
        if (total > 512 * 1024) {
          response.writeHead(413, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: MOBILE_RELAY_ERROR.payload }));
          return;
        }
        chunks.push(chunk);
      }
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const headers = { accept: 'application/json' };
    if (typeof request.headers.authorization === 'string') {
      headers.authorization = request.headers.authorization;
    }
    if (body !== undefined) {
      headers['content-type'] = request.headers['content-type'] ?? 'application/octet-stream';
    }
    let upstreamResponse;
    try {
      upstreamResponse = await fetchImpl(new URL(url.pathname, upstream).toString(), {
        method: request.method,
        redirect: 'error',
        headers,
        body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
      });
    } catch {
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: MOBILE_RELAY_ERROR.upstream }));
      return;
    }
    const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json';
    response.writeHead(upstreamResponse.status, { 'content-type': contentType });
    response.end(Buffer.from(await upstreamResponse.arrayBuffer()));
  }

  const server = httpServerFactory((request, response) => {
    void forwardHttp(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: MOBILE_RELAY_ERROR.upstream }));
    });
  });

  // Minimal RFC 6455 framing for the relay's own control/error replies.
  const encodeControlFrame = (opcode, payload) =>
    Buffer.from([0x80 | opcode, payload.length, ...payload]);
  const encodeTextFrame = (text) => {
    const payload = Buffer.from(text, 'utf8');
    let header;
    if (payload.length < 126) {
      header = Buffer.from([0x81, payload.length]);
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    return Buffer.concat([header, payload]);
  };

  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://relay.invalid');
    if (url.pathname !== RELAY_WS_PATH) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    let upstreamSocket;
    try {
      upstreamSocket = createUpstreamWebSocket(
        new URL(url.pathname + url.search, upstream).toString(),
        { headers: request.headers },
      );
    } catch {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    sockets.add(socket);
    sockets.add(upstreamSocket);
    const closeAll = () => {
      sockets.delete(socket);
      sockets.delete(upstreamSocket);
      try {
        socket.destroy();
      } catch {}
      try {
        upstreamSocket.terminate?.();
        upstreamSocket.close?.();
      } catch {}
    };
    socket.on('error', closeAll);
    upstreamSocket.on('error', closeAll);
    upstreamSocket.on('close', closeAll);
    socket.on('close', closeAll);
    const rejectFrame = (message, code, errorCode) => {
      socket.write(encodeTextFrame(JSON.stringify(relayRpcErrorReply(message, code, errorCode))));
    };
    upstreamSocket.on('open', () => {
      // Accept the client's upgrade only after upstream accepted it; the
      // phone's existing query parameters (wsTicket, orchestrationProtocol,
      // clientCapabilities) were forwarded untouched.
      const accept = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${webSocketAccept(request.headers['sec-websocket-key'])}`,
      ].join('\r\n');
      socket.write(accept + '\r\n\r\n');
    });
    upstreamSocket.on('message', (data, isBinary) => {
      if (isBinary) return;
      const text = typeof data === 'string' ? data : data.toString('utf8');
      socket.write(encodeTextFrame(text));
    });
    const decoder = createClientFrameDecoder();
    const handleClientFrame = (text) => {
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (isRecord(message) && message.id === 'relay-probe' && message.method === 'relay.probe') {
        // Ignored test/capability probe is not forwarded.
        return;
      }
      const verdict = inspectRelayWireMessage(message);
      if (verdict.kind === 'forbidden') {
        rejectFrame(message, verdict.code, verdict.errorCode);
        return;
      }
      if (verdict.kind === 'malformed') return;
      // `allowed`, `control` and `response` frames are forwarded untouched.
      upstreamSocket.send(text);
    };
    const feed = (chunk) => {
      for (const frame of decoder.push(chunk)) {
        if (frame === null) return;
        if (frame.opcode === 0x1) handleClientFrame(frame.text);
        else if (frame.opcode === 0x8) closeAll();
        else if (frame.opcode === 0x9) socket.write(encodeControlFrame(0xa, frame.payload));
        else if (frame.opcode === 0xa) {
          // Pong from client: nothing to forward.
        }
      }
    };
    if (head && head.length > 0) feed(head);
    socket.on('data', feed);
  });

  return {
    server,
    get listening() {
      return server.listening;
    },
    get address() {
      return server.address();
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(listenPort, listenHost, () => {
          server.off('error', reject);
          resolve(server.address());
        });
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      controller.abort();
      for (const socket of sockets) {
        try {
          socket.destroy?.();
          socket.terminate?.();
        } catch {}
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** Extract the relay base URL the phone should target for a loopback server origin. */
export function relayUpstreamFromHttpBase(httpBaseUrl) {
  return new URL(httpBaseUrl).origin;
}

/** True when a LAN/Pairing relay can be constructed for this runtime. */
export function relaySupportsWebSocket(createUpstreamWebSocket) {
  return typeof createUpstreamWebSocket === 'function';
}

export { createHash };

export default createMobileRelay;
