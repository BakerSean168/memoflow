/**
 * Result Error Presentation
 *
 * Framework-free error normalization and message derivation for presentation
 * layers (Web / Desktop / React Native). Pure functions and types only — no
 * HTTP/IPC runtime, no i18n host required.
 *
 * Issue #1677 Phase 1 moved this surface out of `@memoflow/http-client` so UI
 * packages no longer depend on a transport implementation package for pure
 * error helpers.
 *
 * @module @memoflow/transport-contracts/result/error-presentation
 */

import { ResultCode } from './codes';
import type { ResultError } from './core';
import { isPublicFailure, type JsonObject } from './public-failure';

export type ResultErrorMessageKey =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION_ERROR'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE'
  | 'TIMEOUT'
  | 'CANCELED'
  | 'UNKNOWN';

export type ResultErrorTranslateFn = (key: string, params?: Record<string, unknown>) => string;

export interface TranslateResultErrorOptions {
  scope?: string;
  fallbackKey?: string;
}

const RESULT_ERROR_MESSAGES: Record<ResultErrorMessageKey, string> = {
  BAD_REQUEST: '请求参数错误',
  UNAUTHORIZED: '未授权，请登录',
  FORBIDDEN: '拒绝访问',
  NOT_FOUND: '资源不存在',
  CONFLICT: '资源冲突',
  VALIDATION_ERROR: '参数验证失败',
  RATE_LIMITED: '请求过于频繁',
  INTERNAL_ERROR: '服务器内部错误',
  SERVICE_UNAVAILABLE: '服务不可用',
  TIMEOUT: '请求超时',
  CANCELED: '请求已取消',
  UNKNOWN: '操作失败',
};

const RESULT_ERROR_CODE_FALLBACKS: Record<string, string> = {
  USER_ALREADY_EXISTS: ResultCode.CONFLICT,
  AUTH_REQUIRED: ResultCode.UNAUTHORIZED,
  ACCESS_DENIED: ResultCode.FORBIDDEN,
  ENTITY_NOT_FOUND: ResultCode.NOT_FOUND,
  VALIDATION_FAILED: ResultCode.VALIDATION_ERROR,
  REQUEST_TIMEOUT: ResultCode.TIMEOUT,
};

function isResultErrorMessageKey(value: string): value is ResultErrorMessageKey {
  return value in RESULT_ERROR_MESSAGES;
}

/** Default user-facing message for a Result error code. */
export function getDefaultResultErrorMessage(code: string): string {
  return isResultErrorMessageKey(code)
    ? RESULT_ERROR_MESSAGES[code]
    : RESULT_ERROR_MESSAGES.UNKNOWN;
}

/**
 * Resolve a legacy/domain error code to its canonical Result code.
 * Returns null when the code has no canonical projection.
 */
export function resolveResultErrorCodeFallback(code: string): string | null {
  return RESULT_ERROR_CODE_FALLBACKS[code] ?? null;
}

/** Normalize an arbitrary thrown value into a Result-shaped error. */
export function normalizeResultError(error: unknown): ResultError | null {
  if (!error || typeof error !== 'object') {
    return null;
  }

  const candidate = error as Partial<ResultError>;
  const failure = isPublicFailure(candidate.failure) ? candidate.failure : undefined;
  return {
    code:
      failure?.code ?? (typeof candidate.code === 'string' ? candidate.code : ResultCode.UNKNOWN),
    message: typeof candidate.message === 'string' ? candidate.message : '',
    details: Array.isArray(candidate.details) ? candidate.details : undefined,
    context:
      candidate.context && typeof candidate.context === 'object' ? candidate.context : undefined,
    failure,
    cause: candidate.cause,
  };
}

function publicFailureTranslationParams(
  error: ResultError | null,
): Record<string, unknown> | undefined {
  const details = error?.failure?.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    return details as JsonObject as Record<string, unknown>;
  }
  return error?.context;
}

function translateByKey(
  t: ResultErrorTranslateFn,
  key: string | null | undefined,
  params?: Record<string, unknown>,
): string | null {
  if (!key) {
    return null;
  }

  const translated = t(key, params);
  return translated !== key ? translated : null;
}

/**
 * Translate a Result error into a localized message using the host i18n
 * function. Falls back to the error message, then to the generic failure key.
 */
export function translateResultErrorMessage(
  error: unknown,
  t: ResultErrorTranslateFn,
  options: TranslateResultErrorOptions = {},
): string {
  const normalized = normalizeResultError(error);
  const params = publicFailureTranslationParams(normalized);
  const code = normalized?.code ?? ResultCode.UNKNOWN;
  const fallbackCode = resolveResultErrorCodeFallback(code);
  const candidates = [
    options.scope ? `${options.scope}.errors.${code}` : null,
    options.scope && fallbackCode ? `${options.scope}.errors.${fallbackCode}` : null,
    `errors.${code}`,
    fallbackCode ? `errors.${fallbackCode}` : null,
  ];

  for (const key of candidates) {
    const translated = translateByKey(t, key, params);
    if (translated) {
      return translated;
    }
  }

  if (normalized?.message) {
    return normalized.message;
  }

  return (
    translateByKey(t, options.fallbackKey, params) ??
    translateByKey(t, 'common.operationFailed') ??
    'Operation failed'
  );
}

/**
 * Framework-free safe message for presentation layers without an i18n host
 * (e.g. React Native / Expo). Resolves a STABLE code-derived message and NEVER
 * surfaces an arbitrary provider/raw message as the primary user-visible text.
 */
export function presentErrorMessage(error: unknown, fallbackMessage?: string): string {
  const normalized = normalizeResultError(error);
  const code =
    resolveResultErrorCodeFallback(normalized?.code ?? ResultCode.UNKNOWN) ??
    normalized?.code ??
    ResultCode.UNKNOWN;
  if (isResultErrorMessageKey(code)) {
    return getDefaultResultErrorMessage(code);
  }
  return fallbackMessage ?? getDefaultResultErrorMessage(ResultCode.UNKNOWN);
}
