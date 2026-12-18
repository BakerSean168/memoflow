/**
 * PowerSync Client-Side Schema
 *
 * Defines the SQLite column types for every synced table.
 * This is the single source of truth for the client-side schema,
 * shared by both Desktop (@powersync/node) and Web (@powersync/web).
 *
 * Column type mapping from Prisma/Postgres:
 *   String / DateTime / Json / Enum → column.text
 *   Int / Boolean                    → column.integer
 *   Float                            → column.real
 *   BigInt                           → column.integer
 *   String[]                         → column.text  (JSON-serialised array)
 *
 * Notes:
 *   - PowerSync auto-provides the `id` column (TEXT PRIMARY KEY) — do NOT define it.
 *   - Relation fields are omitted — only scalar/FK columns are defined.
 *   - `@@map` names are used as table keys (snake_case SQL names).
 *
 * This module is the public facade of the schema package. Importers keep this
 * one stable entry point; the definition is split by domain next to it:
 *
 * - `table-factory.ts` — `versionedTable` (previous-value tracking)
 * - `account-tables.ts` — Account and Settings
 * - `goal-tables.ts` — Goal: Core vNext Direction + Measurement
 * - `task-tables.ts` — Task
 * - `label-relation-tables.ts` — Shared Labels (ADR-054) and Shared Relations (ADR-069 / ADR-090)
 * - `schedule-tables.ts` — Schedule
 * - `routine-tables.ts` — Routine Coach vNext
 * - `notification-tables.ts` — Notification
 * - `ai-tables.ts` — AI, Agent state, and the shared Agent draft factory
 * - `outbox-tables.ts` — Desktop-local goal-progress dispatch queue
 * - `plugin-tables.ts` — Plugin host tables
 * - `version-guard-contract.ts` — `POWERSYNC_VERSION_GUARDED_TABLES` (ADR-125)
 * - `time-fields-contract.ts` — `POWERSYNC_TIME_FIELDS_BY_TABLE` temporal semantics
 * - `schema.ts` — `PowerSyncAppSchema` assembly
 */
export { PowerSyncAppSchema, type PowerSyncDatabase } from './schema';
export {
  POWERSYNC_VERSION_GUARDED_TABLES,
  type PowerSyncVersionGuardedTable,
} from './version-guard-contract';
export {
  POWERSYNC_TIME_FIELDS_BY_TABLE,
  type PowerSyncTimeFieldSemantic,
} from './time-fields-contract';
