/**
 * Ported from pingdotgg/t3code at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5:
 * packages/effect-acp/src/errors.ts.
 *
 * Effect Schema/SchemaIssue diagnostics are replaced with plain TypeScript
 * error shapes; provider diagnostics are classified into bounded public
 * LocalAgentError codes so raw provider text and secrets are never surfaced.
 */
import { RequestError } from '@agentclientprotocol/sdk';
import type { LocalAgentDriver } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { nativeFailure } from '../native-failure';

export type AcpRequestId = string | number;

export interface AcpProtocolError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export class AcpTransportError extends Error {
  readonly _tag = 'AcpTransportError';
  constructor(
    readonly operation: string,
    readonly cause?: unknown,
  ) {
    super(`ACP transport failed during ${operation}`);
    this.name = 'AcpTransportError';
  }
}

export class AcpProcessExitedError extends Error {
  readonly _tag = 'AcpProcessExitedError';
  constructor(
    readonly code?: number,
    readonly signal?: string,
  ) {
    super(
      code !== undefined
        ? `ACP process exited with code ${code}`
        : `ACP process exited with signal ${signal ?? 'unknown'}`,
    );
    this.name = 'AcpProcessExitedError';
  }
}

/** Error message/data extraction used only for classification, never UI text. */
export function acpFailureDetail(error: unknown): string {
  if (typeof error === 'string') return error;
  if (!error || typeof error !== 'object') return '';
  const record = error as { message?: unknown; data?: unknown };
  const parts: string[] = [];
  if (typeof record.message === 'string') parts.push(record.message);
  if (typeof record.data === 'string') parts.push(record.data);
  else if (record.data && typeof record.data === 'object') {
    const data = record.data as Record<string, unknown>;
    for (const key of ['details', 'message', 'error']) {
      const value = data[key];
      if (typeof value === 'string') parts.push(value);
      else if (value && typeof value === 'object') {
        const nested = (value as { message?: unknown }).message;
        if (typeof nested === 'string') parts.push(nested);
      }
    }
  }
  return parts.join(' ');
}

export function toAcpLocalAgentError(error: unknown, driver?: LocalAgentDriver): LocalAgentError {
  if (error instanceof LocalAgentError)
    return driver ? new LocalAgentError(error.code, driver) : error;
  return new LocalAgentError(nativeFailure(acpFailureDetail(error)).code, driver);
}

/** ACP error code -32000 is auth_required. */
export function isAcpAuthRequiredError(error: unknown): boolean {
  return error instanceof RequestError && error.code === -32000;
}
