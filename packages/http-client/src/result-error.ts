/**
 * HTTP Result Error Mapping
 *
 * HTTP-specific error projection only: status → Result code and network
 * failure classification.
 *
 * Issue #1677 Phase 1 moved the framework-free error presentation surface
 * (`normalizeResultError`, `presentErrorMessage`, `translateResultErrorMessage`
 * and their types) to `@memoflow/transport-contracts/result`, so UI packages no
 * longer depend on this transport implementation package for pure helpers.
 *
 * @module @memoflow/http-client/result-error
 */

import type { ResultError } from '@memoflow/transport-contracts/result';
import { ResultCode, getDefaultResultErrorMessage } from '@memoflow/transport-contracts/result';

const HTTP_STATUS_TO_RESULT_CODE: Record<number, string> = {
  400: ResultCode.BAD_REQUEST,
  401: ResultCode.UNAUTHORIZED,
  403: ResultCode.FORBIDDEN,
  404: ResultCode.NOT_FOUND,
  408: ResultCode.TIMEOUT,
  409: ResultCode.CONFLICT,
  422: ResultCode.VALIDATION_ERROR,
  429: ResultCode.RATE_LIMITED,
  500: ResultCode.INTERNAL_ERROR,
  502: ResultCode.SERVICE_UNAVAILABLE,
  503: ResultCode.SERVICE_UNAVAILABLE,
  504: ResultCode.TIMEOUT,
};

export function statusToResultCode(status: number): string {
  return HTTP_STATUS_TO_RESULT_CODE[status] ?? ResultCode.UNKNOWN;
}

export function statusToResultError(status: number, fallbackMessage?: string): ResultError {
  const code = statusToResultCode(status);
  return {
    code,
    message: fallbackMessage ?? getDefaultResultErrorMessage(code),
  };
}

export function classifyNetworkError(error: unknown): ResultError {
  const candidate =
    error && typeof error === 'object'
      ? (error as { code?: unknown; name?: unknown; __timeout?: unknown })
      : undefined;
  const code = typeof candidate?.code === 'string' ? candidate.code : undefined;
  const name = typeof candidate?.name === 'string' ? candidate.name : undefined;

  if (name === 'AbortError' || code === 'ERR_CANCELED') {
    return { code: 'CANCELED', message: '请求已取消' };
  }
  if (candidate?.__timeout === true || code === 'ECONNABORTED' || code === 'ETIMEDOUT') {
    return { code: ResultCode.TIMEOUT, message: '网络请求超时' };
  }
  if (
    code === 'ERR_NETWORK' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH'
  ) {
    return { code: ResultCode.SERVICE_UNAVAILABLE, message: '网络连接断开' };
  }
  return { code: ResultCode.SERVICE_UNAVAILABLE, message: '网络连接异常' };
}
