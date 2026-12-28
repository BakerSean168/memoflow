import { createServer } from 'node:http';
import { createGrants } from '../web/local-fixture.ts';
import { failure } from '../web/src/local/protocol.ts';
import { knowledgeTargets } from './config.js';
import { endpoint, profiles, request, type Capture, type Result } from './protocol.ts';

// The fixture simulates one active Profile per listener. Switching invalidates every previous grant.
export function createAdapter(options: { origin?: string } = {}) {
  const grants = createGrants();
  const records = new Map<string, Map<string, Capture>>();
  let current: string = profiles[0];
  let lockedUntil = 0;
  const defaultOrigin = options.origin ?? new URL(endpoint).origin;
  const linkFor = (key: string, origin: string) =>
    `${origin}/extension/fixture/result/${encodeURIComponent(key)}`;

  const dispatch = (input: unknown, context: { origin?: string } = {}): Result => {
    const parsed = request.safeParse(input);
    if (!parsed.success) return failure(crypto.randomUUID(), 'invalid');
    const req = parsed.data;
    const { requestId, profile } = req;
    if (req.version !== 1) return failure(requestId, 'incompatible');
    const now = Date.now();
    if (now < lockedUntil) return failure(requestId, 'locked');
    if (profile !== current) {
      if (req.method !== 'confirm') return failure(requestId, 'denied');
      grants.revoke();
      current = profile;
    }
    const grant = grants.authorize(req, now);
    if (grant) return grant;
    if (!('session' in req)) return failure(requestId, 'denied');
    const items = records.get(current) ?? new Map<string, Capture>();
    records.set(current, items);
    const knowledge = knowledgeTargets[current] ?? [];
    const linkOf = (key: string) => linkFor(key, context.origin ?? defaultOrigin);
    switch (req.method) {
      case 'disconnect':
        grants.disconnect(req.session);
        return { kind: 'disconnected', requestId };
      case 'fixture.fail':
        grants.revoke();
        if (req.fault === 'locked') lockedUntil = now + 10000;
        return failure(requestId, req.fault);
      case 'captures.list':
        return {
          kind: 'index',
          requestId,
          knowledge: [...knowledge],
          items: Array.from(items, ([key, data]) => ({
            key,
            type: data.type,
            project: data.project,
            name: data.name,
            ...(data.type === 'group' ? {} : { source: data.source }),
          })),
        };
      case 'captures.get': {
        const data = items.get(req.key) ?? null;
        return {
          kind: 'receipt',
          requestId,
          key: req.key,
          data,
          link: data ? linkOf(req.key) : null,
        };
      }
      case 'captures.create': {
        const { key, data } = req;
        if (data.type === 'knowledge' && !knowledge.includes(data.project)) {
          return failure(requestId, 'denied');
        }
        const prior = items.get(key);
        if (prior && !sameCapture(prior, data)) return failure(requestId, 'conflict');
        items.set(key, data);
        return { kind: 'receipt', requestId, key, data, link: linkOf(key) };
      }
    }
  };

  return Object.assign(dispatch, {
    read(key: string): Capture | null {
      for (const items of records.values()) {
        const data = items.get(key);
        if (data) return data;
      }
      return null;
    },
    readProfile(profile: string, key: string): Capture | null {
      return records.get(profile)?.get(key) ?? null;
    },
  });
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameCapture(left: unknown, right: unknown) {
  return canonical(left) === canonical(right);
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function resultPage(capture: Capture, key: string) {
  const pages =
    capture.type === 'group'
      ? `<h2>页面（${capture.pages.length}）</h2><ol>${capture.pages
          .map((page) => `<li>${escapeHtml(page.name)} — ${escapeHtml(page.source)}</li>`)
          .join('')}</ol>`
      : `<dt>来源</dt><dd>${escapeHtml(capture.source)}</dd><dt>内容</dt><dd>${escapeHtml(
          capture.description,
        )}</dd>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
<title>MemoFlow 演示回执</title>
</head>
<body>
<p>隔离 fixture 回执（内存示例，不连接真实 Profile）</p>
<h1>${escapeHtml(capture.name)}</h1>
<dl>
<dt>类型</dt><dd>${escapeHtml(capture.type)}</dd>
<dt>项目</dt><dd>${escapeHtml(capture.project)}</dd>
${pages}
</dl>
<p>操作标识：${escapeHtml(key)}</p>
</body>
</html>`;
}

export function listener(extensionId: string, options: { origin?: string } = {}) {
  if (!/^[a-p]{32}$/.test(extensionId)) {
    throw new Error('请提供 chrome://extensions 显示的扩展 ID');
  }
  const dispatch = createAdapter(options);
  const allowedOrigin = 'chrome-extension://' + extensionId;
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const host = '127.0.0.1:' + req.socket.localPort;
    const localOk = req.socket.localAddress === '127.0.0.1' && req.headers.host === host;
    if (req.method === 'GET') {
      const match = /^\/extension\/fixture\/result\/([0-9a-f-]{36})$/i.exec(req.url ?? '');
      if (match) {
        if (!localOk) {
          res.statusCode = 403;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(failure(crypto.randomUUID(), 'denied')));
          return;
        }
        const data = dispatch.read(match[1]);
        if (!data) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'text/plain; charset=utf-8');
          res.end('未找到记录');
          return;
        }
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(resultPage(data, match[1]));
        return;
      }
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(failure(crypto.randomUUID(), 'denied')));
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (
      !localOk ||
      req.headers.origin !== allowedOrigin ||
      req.method !== 'POST' ||
      req.url !== new URL(endpoint).pathname ||
      req.headers['content-type'] !== 'application/json'
    ) {
      res.statusCode = 403;
      res.end(JSON.stringify(failure(crypto.randomUUID(), 'denied')));
      return;
    }
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 150000) throw new Error();
      }
      res.end(
        JSON.stringify(
          dispatch(JSON.parse(body), {
            origin: 'http://127.0.0.1:' + req.socket.localPort,
          }),
        ),
      );
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify(failure(crypto.randomUUID(), 'invalid')));
    }
  });
}

if (import.meta.main) {
  listener(process.argv[2] ?? '').listen(Number(new URL(endpoint).port), '127.0.0.1', () => {
    console.log(
      'MemoFlow 扩展内存演示已启动（仅隔离 fixture，Ctrl+C 停止并清空）。扩展请求地址：' + endpoint,
    );
  });
}
