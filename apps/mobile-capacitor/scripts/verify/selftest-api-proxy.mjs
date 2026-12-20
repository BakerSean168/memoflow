#!/usr/bin/env node
// Observe the real API's preflight and registration responses without synthesizing
// CORS headers or recording credentials, request bodies or query strings.
import { createServer, request } from 'node:http';

const port = Number(process.argv[2] ?? 3000);
const upstreamPort = Number(process.argv[3] ?? 3002);
createServer((incoming, outgoing) => {
  const upstream = request(
    {
      hostname: '127.0.0.1',
      port: upstreamPort,
      path: incoming.url,
      method: incoming.method,
      headers: incoming.headers,
    },
    (response) => {
      console.log(
        `${incoming.method} ${incoming.url.split('?')[0]} ${incoming.headers.origin} ${response.statusCode}`,
      );
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.on('error', () => {
    outgoing.writeHead(502);
    outgoing.end();
  });
  incoming.pipe(upstream);
}).listen(port, '127.0.0.1');
