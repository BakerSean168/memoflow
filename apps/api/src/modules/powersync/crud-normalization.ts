/**
 * PowerSync CRUD value normalization
 *
 * PowerSync clients send CRUD operations with string-encoded JSON and
 * string/number booleans. These helpers normalize values to their proper
 * Prisma-compatible types before upsert.
 * Residual 1091 keep-boundary: parseJsonLikeString only parses brace/bracket
 * JSON-looking strings and leaves other strings as-is; outer try/catch keeps
 * malformed JSON unchanged. Intentionally not utils parseJson/parseJsonSafe
 * (null/undefined + fallback) and not account PowerSync throw-on-invalid parseJson.
 * Soft residual 1095: data-portability parseJsonField keep-boundary (no force-merge).
 */

import { parsePersistedTaskPlanSchedule, TaskPlanOutcome } from '@memoflow/task-contracts';
import {
  POWERSYNC_TIME_FIELDS_BY_TABLE,
  type PowerSyncTimeFieldSemantic,
} from '@memoflow/powersync-schema';
import { requireYmd } from '@memoflow/shared-primitives';
import { decodeIsoInstant, encodeIsoInstant } from '@memoflow/time';

/**
 * Mirrors the Account nickname invariant (2-20 chars) and the createDefault
 * fallback. The API must enforce it before a raw PowerSync upload reaches
 * Prisma, because this path bypasses the domain repository.
 */
const ACCOUNT_NICKNAME_MIN_LENGTH = 2;
const ACCOUNT_NICKNAME_MAX_LENGTH = 20;
const DEFAULT_ACCOUNT_NICKNAME = 'User';

function normalizeAccountNickname(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_ACCOUNT_NICKNAME;
  if (value.length > ACCOUNT_NICKNAME_MAX_LENGTH) {
    return value.slice(0, ACCOUNT_NICKNAME_MAX_LENGTH);
  }
  if (value.length < ACCOUNT_NICKNAME_MIN_LENGTH) return DEFAULT_ACCOUNT_NICKNAME;
  return value;
}

/**
 * JSON columns on tables that flow through the generic PowerSync CRUD upload.
 * Desktop SQLite stores them as TEXT (JSON.stringify in the PowerSync mappers),
 * so uploads arrive as JSON strings; without decoding, Prisma persists a JSON
 * string into the Json column and cloud readers (e.g. scheduler handlers
 * reading `payload`) see double-encoded text instead of the value (audit
 * zone 3 finding 06). Every Json column that a PowerSync-writable table
 * exposes must be listed here; keep this in sync with
 * `packages/database/prisma/schema/*.prisma`. `source_revision` is excluded:
 * the client stores it as a plain string and the Prisma mapper accepts the
 * string form.
 */
export const JSON_FIELDS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  accounts: new Set(['profile']),
  user_preference_records: new Set(['payload']),
  goals: new Set(['tags']),
  scheduled_invocations: new Set(['payload', 'tags']),
  invocation_attempts: new Set(['result']),
  ai_knowledge_index_entries: new Set(['keywords', 'embedding', 'chunks', 'metadata']),
};

/**
 * Boolean columns on tables that flow through the generic PowerSync CRUD
 * upload. Desktop SQLite stores booleans as INTEGER and sends 1/0, which Prisma
 * rejects for a `Boolean` column with a validation error that is not isolatable
 * per row — the whole upload batch fails (#1142). Every Boolean column that a
 * PowerSync-writable table exposes must be listed here; keep this in sync with
 * `packages/database/prisma/schema/*.prisma`.
 */
export const BOOLEAN_FIELDS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  routine_definitions: new Set(['enabled']),
  routine_preferences: new Set(['global_enabled']),
  routine_profiles: new Set(['enabled']),
  routine_profile_memberships: new Set(['enabled']),
  scheduling_reconcile_operations: new Set(['failure_retryable']),
  notifications: new Set(['is_read']),
  scheduled_invocations: new Set(['retry_enabled']),
  invocation_attempts: new Set(['failure_retryable']),
};

function snakeToCamel(key: string): string {
  return key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/**
 * 64-bit duration columns that Prisma exposes as BigInt. PowerSync/SQLite
 * transport them as JSON numbers; the PostgreSQL write boundary must widen them
 * without leaking BigInt into JSON responses.
 */
const BIGINT_FIELDS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  routine_interactions: new Set(['response_latency_ms', 'snooze_duration_ms']),
};

function normalizeBigIntFieldValue(tableName: string, key: string, value: unknown): unknown {
  if (!BIGINT_FIELDS_BY_TABLE[tableName]?.has(key) || value == null) return value;
  const numeric =
    typeof value === 'bigint'
      ? Number(value)
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : value;
  if (typeof numeric !== 'number' || !Number.isSafeInteger(numeric) || numeric < 0) {
    throw new TypeError(`Invalid 64-bit duration for ${tableName}.${key}`);
  }
  return BigInt(numeric);
}

// Residual 1091 keep-boundary: JSON-looking strings only; non-JSON text stays string.
function parseJsonLikeString(value: string): unknown {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return JSON.parse(trimmed);
  }

  return value;
}

function normalizeBooleanLikeValue(value: unknown): unknown {
  if (typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '1' || trimmed === 'true') return true;
    if (trimmed === '0' || trimmed === 'false') return false;
  }

  return value;
}

/**
 * Server-side write fence for `accounts.profile` uploads.
 *
 * A PowerSync upload bypasses the domain repository, so a client row created by
 * an older build (or any malformed payload) could persist `nickname: null` and
 * make every later domain read throw. Coerce the invariant at this boundary
 * instead of trusting the client; valid values pass through unchanged.
 */
function normalizeAccountProfile(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { nickname: DEFAULT_ACCOUNT_NICKNAME };
  }
  const profile = value as Record<string, unknown>;
  return { ...profile, nickname: normalizeAccountNickname(profile.nickname) };
}

const TIME_FIELDS_BY_TABLE: Record<
  string,
  Readonly<Record<string, PowerSyncTimeFieldSemantic>>
> = POWERSYNC_TIME_FIELDS_BY_TABLE;

function normalizeTimeFieldValue(tableName: string, key: string, value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  const semantic = TIME_FIELDS_BY_TABLE[tableName]?.[key];
  if (!semantic) {
    return value;
  }
  if (semantic === 'instant') {
    if (value instanceof Date || typeof value === 'number') {
      return encodeIsoInstant(value);
    }
    if (typeof value === 'string') {
      return encodeIsoInstant(decodeIsoInstant(value));
    }
    throw new TypeError(`Invalid instant value for ${tableName}.${key}`);
  }
  if (typeof value === 'string') {
    return requireYmd(value);
  }
  throw new TypeError(`Invalid Ymd value for ${tableName}.${key}`);
}

function normalizeCrudValue(tableName: string, key: string, value: unknown): unknown {
  // Normalize before Prisma writes to its JSON column, including uploads from
  // a Desktop that has already downloaded a historically wrapped schedule.
  if (tableName === 'task_plans' && key === 'schedule') {
    return parsePersistedTaskPlanSchedule(value);
  }

  let normalized = value;

  if (JSON_FIELDS_BY_TABLE[tableName]?.has(key) && typeof value === 'string') {
    try {
      normalized = parseJsonLikeString(value);
    } catch {
      // Malformed JSON stays untouched for every other table; the account
      // profile branch below still coerces it into a usable object.
    }
  }

  if (tableName === 'accounts' && key === 'profile') {
    return normalizeAccountProfile(normalized);
  }

  if (BOOLEAN_FIELDS_BY_TABLE[tableName]?.has(key)) {
    return normalizeBooleanLikeValue(normalized);
  }

  normalized = normalizeBigIntFieldValue(tableName, key, normalized);

  return normalizeTimeFieldValue(tableName, key, normalized);
}

/**
 * Derived projection caches (ADR-128). Clients keep them locally for reads,
 * but an uploaded absolute value is never authoritative: the server strips
 * these columns and recomputes them from the merged fact set.
 */
const DERIVED_FIELDS_BY_TABLE: Record<string, ReadonlySet<string>> = {
  key_results: new Set(['current_value']),
  task_plans: new Set(['outcome']),
};

export function normalizeCrudData(
  tableName: string,
  data: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!data) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(data)
      .filter(
        ([key, value]) =>
          // Explicit abandonment is a user decision, never an evaluator result.
          (tableName === 'task_plans' &&
            key === 'outcome' &&
            value === TaskPlanOutcome.Abandoned) ||
          !DERIVED_FIELDS_BY_TABLE[tableName]?.has(key),
      )
      .map(([key, value]) => [snakeToCamel(key), normalizeCrudValue(tableName, key, value)]),
  );
}
