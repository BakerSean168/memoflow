/**
 * Single-address server discovery (issue #1687, M1-A).
 *
 * The user enters one host (or full URL); we resolve `GET /api/v1/server-info`
 * and return the discovered API/auth/PowerSync facts. First version is HTTPS
 * only and reports a precise, actionable reason on every failure — never a
 * generic message.
 */
import {
  SERVER_INFO_PATH,
  ServerInfoSchema,
  type ServerInfo,
} from '@memoflow/cloud-auth-contracts';
import { fail, ok, type Result, type ResultError } from '@memoflow/transport-contracts/result';

export type DiscoveryResult = { baseUrl: string; info: ServerInfo };

export interface DiscoveryOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function discoveryError(
  code: string,
  message: string,
  context: Record<string, unknown> = {},
): ResultError {
  return { code, message, context };
}

/**
 * Normalize user input into an HTTPS origin.
 * - bare hosts get `https://` prepended
 * - `http://` is rejected with an explicit upgrade hint (first version is HTTPS only)
 */
export function normalizeServerUrl(input: string): Result<string> {
  const trimmed = input.trim();
  if (!trimmed) {
    return fail(discoveryError('DISCOVERY_INVALID_URL', '请输入服务器地址'));
  }

  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return fail(discoveryError('DISCOVERY_INVALID_URL', `无法解析服务器地址：${input}`, { input }));
  }

  if (url.protocol === 'http:') {
    return fail(
      discoveryError(
        'DISCOVERY_HTTP_REQUIRED',
        `首版仅支持 https；请把 ${url.origin} 改为 https://${url.host} 后重试`,
        { url: url.origin },
      ),
    );
  }
  if (url.protocol !== 'https:') {
    return fail(
      discoveryError('DISCOVERY_HTTP_REQUIRED', `不支持的协议 ${url.protocol}，请使用 https://`, {
        url: url.origin,
      }),
    );
  }
  return ok(url.origin);
}

/** Read the discovery payload from either a Result envelope or a raw body. */
function extractServerInfoPayload(json: unknown): unknown {
  if (json && typeof json === 'object' && 'ok' in json && 'data' in json) {
    return (json as { data: unknown }).data;
  }
  return json;
}

/** Map a fetch failure to a safe, actionable reason without leaking raw messages. */
function unreachableReason(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return '请求超时（8 秒内无响应）';
    }
    if (error.name === 'TypeError') {
      return '网络不可达或 TLS 证书无效';
    }
  }
  return '网络请求失败';
}

export async function discoverServer(
  input: string,
  options: DiscoveryOptions = {},
): Promise<Result<DiscoveryResult>> {
  const normalized = normalizeServerUrl(input);
  if (!normalized.ok) return normalized;
  const baseUrl = normalized.data;

  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}${SERVER_INFO_PATH}`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (error) {
    return fail(
      discoveryError('DISCOVERY_UNREACHABLE', `无法连接 ${baseUrl}：${unreachableReason(error)}`, {
        url: baseUrl,
      }),
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    return fail(
      discoveryError('DISCOVERY_HTTP_STATUS', `${baseUrl} 返回 HTTP ${response.status}`, {
        url: baseUrl,
        status: response.status,
      }),
    );
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return fail(
      discoveryError('DISCOVERY_BAD_RESPONSE', `${baseUrl} 的响应不是合法 JSON`, { url: baseUrl }),
    );
  }

  const parsed = ServerInfoSchema.safeParse(extractServerInfoPayload(json));
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.') || '<root>').join(', ');
    return fail(
      discoveryError(
        'DISCOVERY_BAD_RESPONSE',
        `${baseUrl} 的 server-info 契约不合法（字段：${fields}）`,
        { url: baseUrl, fields },
      ),
    );
  }

  return ok({ baseUrl, info: parsed.data });
}
