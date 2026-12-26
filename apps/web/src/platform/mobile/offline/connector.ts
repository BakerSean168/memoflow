/**
 * Mobile PowerSync backend connector (#1688 M1-B).
 *
 * Mirrors the desktop connector protocol on the Capacitor WebView runtime:
 * - credentials: GET <apiBaseUrl>/powersync/token with the Bearer session token
 *   from #1687 secure storage (via WebRuntime tokenProvider)
 * - uploads: batched whole local transactions PUT <apiBaseUrl>/powersync/crud
 * - downloads: owned by the PowerSync SDK sync stream; this module only keeps
 *   the connector attached while the app is foreground + online
 *
 * Server, schema and conflict rules are shared with Desktop: the same
 * `/powersync/*` contract, `@memoflow/powersync-schema` and ADR-125 guarded
 * tables. Browser-only differences: use Web Crypto SHA-256 and WebView fetch
 * instead of Node crypto/undici.
 */
import { sha256Hex } from '@memoflow/shared-primitives';
import type {
  AbstractPowerSyncDatabase,
  CrudTransaction,
  PowerSyncBackendConnector,
  PowerSyncCredentials,
} from '@powersync/web';

export const UPLOAD_BATCH_MAX_OPS = 50;
export const UPLOAD_BATCH_MAX_BYTES = 512 * 1024;

/**
 * Explicit session-invalid signal raised by the mobile PowerSync connector
 * when the server rejects the Bearer session (HTTP 401). Only 401 is treated
 * as session invalidation: offline failures, timeouts and 5xx stay retryable
 * and must never log the user out.
 */
export class MobilePowerSyncSessionInvalid extends Error {
  readonly status = 401;
  readonly operation: 'fetch-credentials' | 'upload';

  constructor(operation: 'fetch-credentials' | 'upload', detail: string) {
    super(`[PowerSync] Session invalid during ${operation}: ${detail}`);
    this.name = 'MobilePowerSyncSessionInvalid';
    this.operation = operation;
  }
}

export function isMobilePowerSyncSessionInvalid(
  value: unknown,
): value is MobilePowerSyncSessionInvalid {
  return value instanceof MobilePowerSyncSessionInvalid;
}

export interface MobilePowerSyncSessionInvalidEvent {
  readonly operation: 'fetch-credentials' | 'upload';
  readonly identityId?: string | null;
  readonly observedAt: number;
}

export interface SerializedCrudOperation extends Record<string, unknown> {
  op: 'PUT' | 'PATCH' | 'DELETE';
  type: string;
  id: string;
  op_id?: number | string;
  tx_id?: number | null;
}

export interface CrudUploadTransaction {
  readonly transaction: CrudTransaction;
  readonly transactionId: string;
  readonly ops: SerializedCrudOperation[];
}

export interface CrudUploadBatch {
  readonly transactions: CrudUploadTransaction[];
  readonly ops: SerializedCrudOperation[];
}

export interface MobilePowerSyncConnectorOptions {
  readonly apiBaseUrl: string;
  getAccessToken: () => Promise<string | null>;
  /** ADR-125 guarded tables loaded from the shared schema module at boot. */
  readonly guardedTables: ReadonlySet<string>;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  /**
   * Called only when the server explicitly rejects the session (HTTP 401).
   * Network failures, timeouts and 5xx never invoke it.
   */
  readonly onSessionInvalid?: (event: MobilePowerSyncSessionInvalidEvent) => void;
  /** Identity the connector is bound to; stamped on invalidation events. */
  readonly getIdentityId?: () => string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]),
      )
    );
  }
  return false;
}

function assertSerializedCrudOperation(value: unknown): asserts value is SerializedCrudOperation {
  if (!isRecord(value)) throw new Error('PowerSync CRUD entry serialized to a non-object value');
  if (value.op !== 'PUT' && value.op !== 'PATCH' && value.op !== 'DELETE') {
    throw new Error('PowerSync CRUD entry serialized with an unsupported operation');
  }
  if (typeof value.type !== 'string' || value.type.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a table type');
  }
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new Error('PowerSync CRUD entry serialized without a row id');
  }
}

function serializeCrudTransaction(transaction: CrudTransaction): SerializedCrudOperation[] {
  return transaction.crud.map((entry) => {
    const value = entry.toJSON();
    assertSerializedCrudOperation(value);
    return value;
  });
}

/**
 * Collects whole local transactions into one upload batch. Mirrors the desktop
 * batching rules: never split a local transaction, always take at least one,
 * and bound total ops/bytes.
 */
export async function collectMobileCrudUploadBatch(
  database: Pick<AbstractPowerSyncDatabase, 'getCrudTransactions' | 'getClientId'>,
  maxOps: number = UPLOAD_BATCH_MAX_OPS,
  maxBytes: number = UPLOAD_BATCH_MAX_BYTES,
): Promise<CrudUploadBatch | null> {
  const transactions: CrudUploadTransaction[] = [];
  const ops: SerializedCrudOperation[] = [];
  let bytes = utf8Bytes('{"transactions":[]}');
  const databaseId = await database.getClientId();
  for await (const transaction of database.getCrudTransactions()) {
    const transactionOps = serializeCrudTransaction(transaction);
    if (transactionOps.length === 0) continue;
    const transactionId = await sha256Hex(
      JSON.stringify([
        databaseId,
        transaction.transactionId ?? null,
        transaction.crud[0]!.clientId,
        transactionOps,
      ]),
    );
    const transactionBytes = utf8Bytes(JSON.stringify({ transactionId, ops: transactionOps }));
    if (transactions.length > 0) {
      bytes += 1;
      if (ops.length + transactionOps.length > maxOps || bytes + transactionBytes > maxBytes) break;
    }
    transactions.push({ transaction, transactionId, ops: transactionOps });
    ops.push(...transactionOps);
    bytes += transactionBytes;
    if (ops.length >= maxOps) break;
  }
  return transactions.length ? { transactions, ops } : null;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const parent = init.signal;
  const onParentAbort = () => controller.abort();
  parent?.addEventListener('abort', onParentAbort, { once: true });
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onParentAbort);
  }
}

export class MobilePowerSyncConnector implements PowerSyncBackendConnector {
  private readonly apiBaseUrl: string;
  private readonly getAccessToken: () => Promise<string | null>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly guardedTables: ReadonlySet<string>;
  private readonly onSessionInvalid?: (event: MobilePowerSyncSessionInvalidEvent) => void;
  private readonly getIdentityId?: () => string | null;

  constructor(options: MobilePowerSyncConnectorOptions) {
    this.apiBaseUrl = options.apiBaseUrl;
    this.getAccessToken = options.getAccessToken;
    this.guardedTables = options.guardedTables;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.onSessionInvalid = options.onSessionInvalid;
    this.getIdentityId = options.getIdentityId;
  }

  private assertOwner(owner: string | null | undefined): void {
    if (this.getIdentityId && (!owner || this.getIdentityId() !== owner))
      throw new Error('PowerSync identity changed');
  }

  private reportSessionInvalid(operation: MobilePowerSyncSessionInvalidEvent['operation']): void {
    const identityId = this.getIdentityId?.() ?? null;
    try {
      this.onSessionInvalid?.({ operation, identityId, observedAt: Date.now() });
    } catch {
      // A listener failure must never mask the session-invalid error itself.
    }
  }

  async fetchCredentials(): Promise<PowerSyncCredentials> {
    const owner = this.getIdentityId?.();
    this.assertOwner(owner);
    const accessToken = await this.getAccessToken();
    this.assertOwner(owner);
    if (!accessToken) {
      throw new Error(
        '[PowerSync] No cloud-eligible access token — guest/offline profiles stay local',
      );
    }
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBaseUrl}/powersync/token`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
      },
      5_000,
    );
    this.assertOwner(owner);
    if (response.status === 401) {
      this.reportSessionInvalid('fetch-credentials');
      throw new MobilePowerSyncSessionInvalid('fetch-credentials', 'HTTP 401');
    }
    if (!response.ok) {
      throw new Error(`[PowerSync] Credential request rejected (HTTP ${response.status})`);
    }
    const payload = (await response.json()) as {
      ok: boolean;
      data?: { token?: string; endpoint?: string; expiresIn?: number };
    };
    this.assertOwner(owner);
    if (
      !payload?.ok ||
      !payload.data?.token ||
      !payload.data?.endpoint ||
      !payload.data?.expiresIn
    ) {
      throw new Error('[PowerSync] Invalid credentials response contract from API');
    }
    return {
      endpoint: payload.data.endpoint,
      token: payload.data.token,
      expiresAt: new Date(Date.now() + payload.data.expiresIn * 1000),
    };
  }

  async uploadData(database: AbstractPowerSyncDatabase): Promise<void> {
    const owner = this.getIdentityId?.();
    this.assertOwner(owner);
    const accessToken = await this.getAccessToken();
    this.assertOwner(owner);
    if (!accessToken) {
      throw new Error('[PowerSync] No cloud-eligible access token — cannot upload data');
    }
    let maxOps = UPLOAD_BATCH_MAX_OPS;
    while (true) {
      const batch = await collectMobileCrudUploadBatch(database, maxOps);
      this.assertOwner(owner);
      if (!batch) return;
      const { ops } = batch;
      const response = await fetchWithTimeout(
        this.fetchImpl,
        `${this.apiBaseUrl}/powersync/crud`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            transactions: batch.transactions.map(({ transactionId, ops: txOps }) => ({
              transactionId,
              ops: txOps,
            })),
          }),
        },
        this.timeoutMs,
      );

      this.assertOwner(owner);
      if (response.status === 413 && batch.transactions.length > 1) {
        await response.body?.cancel();
        maxOps = Math.max(1, Math.floor(ops.length / 2));
        continue;
      }
      if (response.status === 409) {
        const conflict: unknown = await response.json().catch(() => null);
        this.assertOwner(owner);
        if (await resolveMobileRowVersionConflict(database, ops, conflict, this.guardedTables))
          continue;
        throw Object.assign(
          new Error('[PowerSync] CRUD conflict requires resolution; queued edits retained'),
          { name: 'PowerSyncError', status: 409 },
        );
      }
      if (response.status === 401) {
        this.reportSessionInvalid('upload');
        throw new MobilePowerSyncSessionInvalid('upload', 'HTTP 401');
      }
      if (!response.ok) {
        throw Object.assign(new Error(`[PowerSync] CRUD upload failed: ${response.status}`), {
          name: 'PowerSyncError',
          status: response.status,
        });
      }
      const receipt = (await response.json()) as {
        ok?: boolean;
        data?: { transactionIds?: unknown };
      };
      const accepted = receipt?.data?.transactionIds;
      if (
        receipt?.ok !== true ||
        !Array.isArray(accepted) ||
        !accepted.length ||
        accepted.some((id, index) => id !== batch.transactions[index]?.transactionId)
      ) {
        throw new Error('[PowerSync] Invalid CRUD transaction receipt; queued edits retained');
      }
      const prefix = batch.transactions.slice(0, accepted.length);
      this.assertOwner(owner);
      await prefix[prefix.length - 1]!.transaction.complete();
    }
  }
}

interface RowVersionConflict {
  readonly table: string;
  readonly rowId: string;
  readonly identityId: string;
  readonly operation: 'PUT' | 'PATCH' | 'DELETE';
  readonly incomingVersion: number | null;
  readonly currentVersion: number | null;
  readonly reason: 'stale_version' | 'row_missing';
}

function versionOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function readConflict(
  body: unknown,
  guardedTables: ReadonlySet<string>,
): RowVersionConflict | null {
  if (!record(body) || body.ok !== false || body.code !== 409 || !record(body.error)) return null;
  if (body.error.code !== 'CONFLICT') return null;
  const context = body.error.context;
  if (!record(context) || context.code !== 'row_version_conflict') return null;
  const { table, rowId, identityId, operation, incomingVersion, currentVersion, reason } = context;
  if (typeof table !== 'string' || !guardedTables.has(table)) return null;
  if (typeof rowId !== 'string' || !rowId) return null;
  if (typeof identityId !== 'string' || !identityId) return null;
  if (operation !== 'PUT' && operation !== 'PATCH' && operation !== 'DELETE') return null;
  if (reason !== 'stale_version' && reason !== 'row_missing') return null;
  const incoming = incomingVersion === null ? null : versionOf(incomingVersion);
  const current = currentVersion === null ? null : versionOf(currentVersion);
  if (incomingVersion !== null && incoming === null) return null;
  if (currentVersion !== null && current === null) return null;
  return {
    table,
    rowId,
    identityId,
    operation,
    incomingVersion: incoming,
    currentVersion: current,
    reason,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

interface QueueRow {
  id: number;
  tx_id: number | null;
  data: string;
}

interface LocalRow {
  id: string;
  data: string;
}

function queuedData(row: QueueRow): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(row.data);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function queuedVersion(entry: Record<string, unknown>): number | null {
  const payload = entry.op === 'DELETE' ? entry.old : entry.data;
  return record(payload) ? versionOf(payload.version) : null;
}

async function convergeConflict(
  tx: {
    getOptional<T>(sql: string, params?: unknown[]): Promise<T | null>;
    getAll<T>(sql: string, params?: unknown[]): Promise<T[]>;
  },
  head: QueueRow,
  conflict: RowVersionConflict,
  batchOpIds: ReadonlySet<number>,
  batchTxIds: ReadonlySet<number>,
): Promise<QueueRow[] | null> {
  const local = await tx.getOptional<LocalRow>(
    `SELECT id, data FROM ps_data__${conflict.table} WHERE id = ?`,
    [conflict.rowId],
  );
  let localVersion: number | null = null;
  if (local) {
    let localData: unknown;
    try {
      localData = JSON.parse(local.data);
    } catch {
      return null;
    }
    if (!record(localData) || localData.identity_id !== conflict.identityId) return null;
    localVersion = versionOf(localData.version);
  }

  if (
    conflict.table === 'task_occurrences' &&
    (conflict.operation === 'PUT' || conflict.operation === 'PATCH')
  ) {
    const entry = queuedData(head);
    if (
      !entry ||
      entry.op !== conflict.operation ||
      queuedVersion(entry) !== conflict.incomingVersion
    ) {
      return null;
    }
    const owner = entry.op === 'PUT' ? entry.data : entry.old;
    if (!local && !(record(owner) && owner.identity_id === conflict.identityId)) return null;
    if (
      conflict.reason === 'row_missing'
        ? conflict.currentVersion !== null
        : conflict.currentVersion === null ||
          conflict.incomingVersion === null ||
          conflict.currentVersion < conflict.incomingVersion
    ) {
      return null;
    }
    return batchOpIds.has(head.id) ? [head] : null;
  }

  const queued = await tx.getAll<QueueRow>(
    `SELECT id, tx_id, data FROM ps_crud
     WHERE json_extract(data, '$.type') = ? AND json_extract(data, '$.id') = ?
     ORDER BY id`,
    [conflict.table, conflict.rowId],
  );
  const exactTransaction = conflict.operation === 'DELETE';
  if (queued.length === 0 || (!exactTransaction && queued[0]!.id !== head.id)) return null;
  const parsed: { row: QueueRow; entry: Record<string, unknown> }[] = [];
  for (const row of queued) {
    const entry = queuedData(row);
    if (!entry || entry.type !== conflict.table || entry.id !== conflict.rowId) return null;
    parsed.push({ row, entry });
  }

  const selectedTxIds = new Set<number>();
  const selectedRowIds = new Set<number>();
  const selectRow = (row: QueueRow): void => {
    if (row.tx_id === null) {
      if (batchOpIds.has(row.id)) selectedRowIds.add(row.id);
      return;
    }
    if (batchTxIds.has(row.tx_id)) selectedTxIds.add(row.tx_id);
  };

  const headEntry = parsed[0]!.entry;
  if (exactTransaction) {
    const rejected = parsed.find(({ row }) => row.id === head.id)?.entry;
    if (
      !rejected ||
      conflict.incomingVersion === null ||
      queuedVersion(rejected) !== conflict.incomingVersion
    ) {
      return null;
    }
    const owner = rejected.op === 'PUT' ? rejected.data : rejected.old;
    if (!record(owner) || owner.identity_id !== conflict.identityId) return null;
    selectRow(head);
  } else if (conflict.incomingVersion === null) {
    selectRow(head);
  } else {
    if (queuedVersion(headEntry) !== conflict.incomingVersion) return null;
    let previous = conflict.incomingVersion;
    let sawVersion = false;
    for (const { row, entry } of parsed) {
      if (entry.op !== 'PUT' && entry.op !== 'PATCH') continue;
      const version = queuedVersion(entry);
      if (version === null) continue;
      if (!sawVersion) {
        if (version !== conflict.incomingVersion) return null;
        sawVersion = true;
      } else if (version <= previous) {
        return null;
      }
      previous = version;
      if (version <= (conflict.currentVersion ?? conflict.incomingVersion)) selectRow(row);
    }
    if (!sawVersion) return null;
    if (local && localVersion !== previous) return null;
  }

  if (selectedTxIds.size === 0 && selectedRowIds.size === 0) return null;
  const removed = new Map<number, QueueRow>();
  if (selectedTxIds.size > 0) {
    const txIds = [...selectedTxIds];
    const placeholders = txIds.map(() => '?').join(', ');
    for (const row of await tx.getAll<QueueRow>(
      `SELECT id, tx_id, data FROM ps_crud WHERE tx_id IN (${placeholders}) ORDER BY id`,
      txIds,
    )) {
      removed.set(row.id, row);
    }
  }
  if (selectedRowIds.size > 0) {
    const rowIds = [...selectedRowIds];
    const placeholders = rowIds.map(() => '?').join(', ');
    for (const row of await tx.getAll<QueueRow>(
      `SELECT id, tx_id, data FROM ps_crud WHERE id IN (${placeholders}) ORDER BY id`,
      rowIds,
    )) {
      removed.set(row.id, row);
    }
  }
  const rows = [...removed.values()].sort((left, right) => left.id - right.id);
  return rows.some((row) => row.id === head.id) ? rows : null;
}

/**
 * Resolve the server's ADR-125 row-version conflict on the mobile uplink:
 * journal rejected payloads locally and drop only the converged queued ops so
 * the winning server revision can be downloaded. Returns null when the
 * response is not an authorised conflict for this queued batch (queue stays).
 */
export async function resolveMobileRowVersionConflict(
  database: AbstractPowerSyncDatabase,
  ops: SerializedCrudOperation[],
  body: unknown,
  guardedTables: ReadonlySet<string>,
): Promise<RowVersionConflict | null> {
  const conflict = readConflict(body, guardedTables);
  if (!conflict) return null;
  const headOp = ops.find(
    (op) =>
      op.type === conflict.table &&
      op.id === conflict.rowId &&
      op.op === conflict.operation &&
      queuedVersion(op) === conflict.incomingVersion,
  );
  if (!headOp || !Number.isSafeInteger(Number(headOp.op_id))) return null;
  const headOpId = Number(headOp.op_id);
  const batchOpIds = new Set<number>();
  const batchTxIds = new Set<number>();
  for (const op of ops) {
    const opId = Number(op.op_id);
    if (Number.isSafeInteger(opId)) batchOpIds.add(opId);
    const txId = op.tx_id === null || op.tx_id === undefined ? NaN : Number(op.tx_id);
    if (Number.isSafeInteger(txId)) batchTxIds.add(txId);
  }
  const resolved = await database.writeTransaction(async (tx) => {
    const head = await tx.getOptional<QueueRow>(
      'SELECT id, tx_id, data FROM ps_crud WHERE id = ?',
      [headOpId],
    );
    if (!head || head.tx_id !== (headOp.tx_id ?? null)) return false;
    const original = queuedData(head);
    if (
      !original ||
      original.id !== conflict.rowId ||
      original.type !== conflict.table ||
      original.op !== conflict.operation ||
      !deepEqual(original.old, headOp.old) ||
      !deepEqual(original.data, headOp.data)
    ) {
      return false;
    }
    const removed = await convergeConflict(tx, head, conflict, batchOpIds, batchTxIds);
    if (!removed || removed.length === 0) return false;
    await tx.execute(`CREATE TABLE IF NOT EXISTS mobile_sync_row_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      identity_id TEXT NOT NULL,
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      incoming_version INTEGER,
      current_version INTEGER,
      reason TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`);
    await tx.execute(
      `INSERT INTO mobile_sync_row_conflicts
        (identity_id, table_name, row_id, incoming_version, current_version, reason, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conflict.identityId,
        conflict.table,
        conflict.rowId,
        conflict.incomingVersion,
        conflict.currentVersion,
        conflict.reason,
        JSON.stringify({ ops: removed.map((row) => JSON.parse(row.data) as unknown) }),
        new Date().toISOString(),
      ],
    );
    const removedIds = removed.map((row) => row.id);
    for (let offset = 0; offset < removedIds.length; offset += 500) {
      const chunk = removedIds.slice(offset, offset + 500);
      await tx.execute(
        `DELETE FROM ps_crud WHERE id IN (${chunk.map(() => '?').join(', ')})`,
        chunk,
      );
    }
    return true;
  });
  return resolved ? conflict : null;
}
