import type { Instant } from '@memoflow/shared-primitives';

import type { OnInvalid } from '../types';
import { asInstant } from './brand';

/**
 * Options for strict persistence ISO instant decoding.
 * 严格持久化 ISO 瞬间解码选项。
 */
export interface PersistenceDecodeOptions {
  /** Behavior when input fails strict validation (`'throw'` by default). / 非法输入处理策略（默认抛错）。 */
  readonly onInvalid?: OnInvalid;
}

const STRICT_ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/;

function failOrNull(options: PersistenceDecodeOptions | undefined, message: string): null {
  if ((options?.onInvalid ?? 'throw') === 'null') {
    return null;
  }
  throw new TypeError(message);
}

/**
 * Strictly decode a persisted ISO-8601 instant string with an explicit timezone
 * designator (`Z` or `[+-]HH:MM`). Rejects timezone-less timestamps and bare `Ymd`
 * dates so host timezones never silently shift persisted instants.
 *
 * 严格解码带显式时区标识（`Z` 或 `[+-]HH:MM`）的持久化 ISO-8601 瞬间字符串。
 */
export function decodeIsoInstant(value: string): Instant;
export function decodeIsoInstant(
  value: string,
  options: { readonly onInvalid: 'throw' },
): Instant;
export function decodeIsoInstant(
  value: string,
  options: { readonly onInvalid: 'null' },
): Instant | null;
export function decodeIsoInstant(
  value: string,
  options?: PersistenceDecodeOptions,
): Instant | null;
export function decodeIsoInstant(
  value: string,
  options?: PersistenceDecodeOptions,
): Instant | null {
  if (typeof value !== 'string') {
    return failOrNull(options, `Expected ISO instant string, got ${typeof value}`);
  }
  const trimmed = value.trim();
  const match = STRICT_ISO_INSTANT_RE.exec(trimmed);
  if (!match) {
    return failOrNull(
      options,
      `Invalid persisted ISO instant (explicit timezone required): ${JSON.stringify(value)}`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? '';
  const tz = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return failOrNull(options, `Out-of-range calendar/clock component in ISO instant: ${value}`);
  }

  // Truncate sub-millisecond digits so JS decoding matches millisecond Instant precision.
  const ms = Number((fraction + '000').slice(0, 3));
  const utcWallMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const probe = new Date(utcWallMs);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return failOrNull(options, `Invalid calendar date in ISO instant: ${value}`);
  }

  let offsetMs = 0;
  if (tz !== 'Z' && tz !== 'z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMinutes = Number(digits.slice(2, 4));
    offsetMs = sign * (offsetHours * 60 + offsetMinutes) * 60_000;
  }

  const instantMs = utcWallMs - offsetMs;
  if (!Number.isFinite(instantMs)) {
    return failOrNull(options, `Non-finite epoch ms from ISO instant: ${value}`);
  }
  return asInstant(instantMs);
}

/**
 * Strictly decode a nullable persisted ISO-8601 instant string.
 * `null` and `undefined` map to `null`; non-null strings must satisfy `decodeIsoInstant`.
 *
 * 严格解码可空持久化 ISO-8601 瞬间字符串。
 */
export function decodeNullableIsoInstant(
  value: string | null | undefined,
  options?: PersistenceDecodeOptions,
): Instant | null {
  if (value == null) return null;
  return decodeIsoInstant(value, options);
}

/**
 * Encode an `Instant`, `Date`, or finite epoch ms into canonical UTC ISO-8601
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`) for persistence and SQLite storage.
 *
 * 将 `Instant`、`Date` 或有限毫秒数编码为规范 UTC ISO-8601 字符串。
 */
export function encodeIsoInstant(value: Instant | Date | number): string {
  const ms = value instanceof Date ? value.getTime() : value;
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new TypeError(`Cannot encode non-finite instant: ${String(value)}`);
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`Instant out of Date range: ${String(value)}`);
  }
  return date.toISOString();
}

/**
 * Encode a nullable `Instant`, `Date`, or finite epoch ms into canonical UTC ISO-8601.
 *
 * 将可空瞬间编码为规范 UTC ISO-8601 字符串。
 */
export function encodeNullableIsoInstant(
  value: Instant | Date | number | null | undefined,
): string | null {
  if (value == null) return null;
  return encodeIsoInstant(value);
}

/**
 * Build a SQLite SQL expression evaluating an ISO-8601 `TEXT` timestamp column
 * to integer UTC epoch milliseconds, normalizing `Z`, offsets, and fractional digits.
 *
 * 构造用于 SQLite 比较与排序的整数 UTC 毫秒表达式（统一处理 `Z`、时区偏移与小数位差异）。
 */
export function sqliteIsoInstantMsExpr(columnSql: string): string {
  return `CAST(ROUND(unixepoch(${columnSql}, 'subsec') * 1000) AS INTEGER)`;
}
