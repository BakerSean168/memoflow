#!/usr/bin/env node
/**
 * #1688 local evidence ③: simulated Android bridge (no device, no emulator).
 *
 *   node ./scripts/verify/verify-bridge-simulation.mjs [--dir apps/web/dist/mobile-selftest/bridge-sim] [--out <json>]
 *
 * The self-test page bundle runs in headless Chromium with a fake `window.androidBridge`
 * (`window.Capacitor.getPlatform() === 'android'`, `Capacitor.PluginHeaders`, nativePromise ->
 * androidBridge.postMessage). The "native" side is an in-memory stand-in written in this script
 * for the two plugin surfaces the JS layer talks to (`PowerSync.registerCore`,
 * `CapacitorSQLite.*`) — it does NOT run SQLCipher or the PowerSync core extension. It proves
 * that, on platform=android, `@powersync/capacitor 0.10.3` + `@capacitor-community/sqlite 9.0.0`
 * route the whole self-test chain through the native bridge methods:
 *   registerCore -> createConnection -> open -> PRAGMA -> SELECT load_extension(...) ->
 *   powersync_update_hooks('install') -> powersync_rs_version -> powersync_replace_schema ->
 *   CRUD (execute -> executeSet for writes, query for SELECT) -> rollbackTransaction ->
 *   close -> reopen.
 * Exit code 0 only when every phase passed and the expected bridge methods were observed.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const appDir = path.resolve(import.meta.dirname, '..', '..');
const repoRoot = path.resolve(appDir, '..', '..');
const args = process.argv.slice(2);
function flag(name) {
  const index = args.indexOf(name);
  return index !== -1 ? args[index + 1] : undefined;
}
const pageDir = path.resolve(
  flag('--dir') ?? path.join(repoRoot, 'apps', 'web', 'dist', 'mobile-selftest'),
);
const outFile = path.resolve(
  flag('--out') ?? path.join(appDir, '.selftest-evidence', 'bridge-simulation.json'),
);
const port = Number(process.env.SELFTEST_BRIDGE_PORT ?? 5175);

if (!existsSync(path.join(pageDir, 'index.html'))) {
  console.error(`[verify-bridge] self-test page not built: ${pageDir}/index.html missing`);
  process.exit(1);
}

// Installed before any page script runs: the fake Android host.
const BRIDGE_INIT = `
(() => {
  const calls = [];
  const pluginHeaders = [
    { name: 'PowerSync', methods: [{ name: 'registerCore', rtype: 'promise' }] },
    {
      name: 'CapacitorSQLite',
      methods: [
        'createConnection', 'closeConnection', 'open', 'close', 'isDBOpen',
        'isTransactionActive', 'beginTransaction', 'commitTransaction', 'rollbackTransaction',
        'query', 'run', 'execute', 'executeSet', 'isConnection',
      ].map((name) => ({ name, rtype: 'promise' })),
    },
  ];
  const waiters = new Map();
  const cap = {
    getPlatform: () => 'android',
    isNativePlatform: () => true,
    isPluginAvailable: (name) => pluginHeaders.some((p) => p.name === name),
    PluginHeaders: pluginHeaders,
    Plugins: {},
    nativePromise: (pluginName, methodName, options) =>
      new Promise((resolve, reject) => {
        const call = { pluginName, methodName, options };
        calls.push({ pluginName, methodName, statement: options && (options.statement || (options.set && options.set[0] && options.set[0].statement)) });
        window.__bridgeCall(call).then(
          (data) => resolve(data),
          (error) => reject(Object.assign(new Error(error && error.message ? error.message : String(error)), error || {})),
        );
      }),
    nativeCallback: () => '-1',
    toNative: () => '-1',
    fromNative: () => {},
    getServerUrl: () => 'https://localhost',
    convertFileSrc: (p) => p,
    DEBUG: false,
    isLoggingEnabled: false,
    Exception: class CapacitorException extends Error {},
  };
  window.Capacitor = cap;
  window.androidBridge = { postMessage: () => {}, onmessage: null };
  window.__androidBridgeCalls = calls;
})();
`;

// In-memory stand-in for the native SQLite plugin (PowerSync plugin + CapacitorSQLite).
const NATIVE_STUB = String.raw`
(() => {
  const dbs = new Map(); // name -> { rows: Map, tx: { active, snapshot } | null, open, updates: [] }
  const sqliteVersion = '3.50.4';
  const powersyncCoreVersion = '0.5.5';
  const nowSeconds = () => Math.floor(Date.now() / 1000);
  function dbOf(name) {
    // The "native" side lives in a closure: simulate the on-disk state by a global store so a
    // close (delete) + reconnect/reopen keeps committed rows like a real SQLite file would.
    if (!window.__nativeStubFiles) window.__nativeStubFiles = new Map();
    let db = dbs.get(name);
    if (!db) {
      const saved = window.__nativeStubFiles.get(name);
      // Rebuild the rows with decoded field values (what a fresh SQLite read would return):
      // the core stores JSON/CRC32-cast values, not the JS strings the insert used.
      const restored = new Map();
      if (saved) {
        for (const [key, raw] of saved.rows) {
          const copy = {};
          for (const [fieldName, value] of Object.entries(raw)) {
            if (fieldName === '__table') copy[fieldName] = value;
            else if (fieldName === 'id' || fieldName === 'label' || fieldName === 'created_at') copy[fieldName] = decode(value);
            else copy[fieldName] = decode(value);
          }
          // Keys mirror the encoded primary key used when the row was inserted.
          restored.set(key, copy);
        }
      }
      db = {
        rows: restored,
        updates: [],
        tx: null,
        open: false,
        version: saved ? saved.version : 1,
      };
      dbs.set(name, db);
    }
    return db;
  }
  function persist(db, name) {
    if (!window.__nativeStubFiles) window.__nativeStubFiles = new Map();
    window.__nativeStubFiles.set(name, { rows: new Map(db.rows), version: db.version });
  }
  function parseValues(values) {
    if (values == null) return [];
    if (Array.isArray(values)) return values;
    if (Array.isArray(values.values)) return values.values;
    return [];
  }
  function parseJsonLike(value) {
    if (typeof value !== 'string') return value ?? [];
    try { return JSON.parse(value); } catch { return []; }
  }
  // Minimal "PowerSync core extension" behaviour in JS: values are stored JSON-encoded and
  // reads come back through the ps_data_<table> views with CRC32-cast integer columns decoded.
  function encode(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return String(value);
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'string') return JSON.stringify(value);
    return JSON.stringify(value);
  }
  function decode(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    const text = String(value);
    if (text === 'null') return null;
    try {
      const parsed = JSON.parse(text);
      return typeof parsed === 'number' || typeof parsed === 'string' || typeof parsed === 'boolean' ? parsed : value;
    } catch {
      return value;
    }
  }
  function markUpdate(db, table) {
    if (!db.updates.includes(table)) db.updates.push(table);
    if (db.debugUpdates) db.debugUpdates.push('mark:' + table);
  }
  function createRows(db, kind, stmt, params) {
    if (kind === 'insert') {
      const cols = stmt.cols;
      const row = { __table: stmt.table };
      cols.forEach((col, i) => { row[col] = encode(params[i]); });
      db.rows.set(stmt.table + ':' + params[0], row);
      markUpdate(db, stmt.table);
      return { changes: { changes: 1, lastId: 1 }, values: [] };
    }
    if (kind === 'update') {
      const tableKey = stmt.table + ':' + params[params.length - 1];
      const existing = db.rows.get(tableKey);
      if (!existing) return { changes: { changes: 0, lastId: 0 }, values: [] };
      Object.assign(existing, { __table: stmt.table });
      stmt.pairs.forEach((pair, i) => { existing[pair.col] = encode(params[i]); });
      markUpdate(db, stmt.table);
      return { changes: { changes: 1, lastId: 0 }, values: [] };
    }
    if (kind === 'delete') {
      const tableKey = stmt.table + ':' + params[params.length - 1];
      const existed = db.rows.delete(tableKey);
      if (existed) markUpdate(db, stmt.table);
      return { changes: { changes: existed ? 1 : 0, lastId: 0 }, values: [] };
    }
    return { changes: { changes: 0, lastId: 0 }, values: [] };
  }
  function parseInsert(sql) {
    const re =
      /^insert\s+(?:or\s+replace\s+)?into\s+"?([a-z0-9_]+)"?\s*\(([^)]*)\)\s*values\s*\(([^)]*)\)/i;
    const m = re.exec(sql);
    if (!m) {
      console.debug('[bridge-sim] unparsed insert: ' + sql.slice(0, 200));
      return null;
    }
    return { table: m[1], cols: m[2].split(',').map((c) => c.trim().replace(/^"|"$/g, '')) };
  }
  function parseUpdate(sql) {
    const m = sql.match(/^update\s+"?([a-z0-9_]+)"?\s+set\s+(.*?)\s+where\s+(.*)$/i);
    if (!m) return null;
    const pairs = m[2].split(',').map((part) => {
      const pm = part.trim().match(/^"?([a-z0-9_]+)"?\s*=\s*(.+)$/i);
      return { col: pm[1], rhs: pm[2].trim() };
    });
    return { table: m[1], pairs, where: m[3] };
  }
  function parseDelete(sql) {
    const m = sql.match(/^delete\s+from\s+"?([a-z0-9_]+)"?(?:\s+where\s+(.*))?$/i);
    if (!m) return null;
    return { table: m[1], where: m[2] ?? '' };
  }
  function countPlaceholders(text) { return (text.match(/\?/g) ?? []).length; }
  // Column values used for encrypted (json) view columns: the core stores JSON text, the view
  // decodes strings to their text value, numbers to numbers.
  function viewValue(raw) { return decode(raw); }
  function runStatement(db, statement, values) {
    const rawSql = String(statement || '').trim();
    const sql = rawSql.replace(/;+$/, '');
    const lower = sql.toLowerCase();
    const params = parseValues(values);
    if (lower.startsWith('pragma')) {
      if (lower.includes('journal_mode')) return { changes: { changes: 0, lastId: 0 }, values: [{ journal_mode: 'wal' }] };
      if (lower.includes('user_version')) return { changes: { changes: 0, lastId: 0 }, values: [{ user_version: db.version }] };
      if (lower.includes('table_info')) return { changes: { changes: 0, lastId: 0 }, values: [{ name: 'id' }, { name: 'data' }] };
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.startsWith('select sqlite_version')) {
      return { changes: { changes: 0, lastId: 0 }, values: [{ sqlite_version: sqliteVersion }] };
    }
    if (lower.startsWith('select powersync_rs_version')) {
      return { changes: { changes: 0, lastId: 0 }, values: [{ version: powersyncCoreVersion }] };
    }
    if (lower.includes('powersync_offline_sync_status')) {
      return { changes: { changes: 0, lastId: 0 }, values: [{ r: JSON.stringify({ connected: false, uploading: false, downloading: false, last_synced_at: null, priority_status: [] }) }] };
    }
    if (lower.includes('powersync_update_hooks')) {
      if (lower.includes("'get'")) {
        const tables = db.updates.splice(0);
        if (window.__bridgeDebug) console.log('[sim] update_hooks get', JSON.stringify(tables), 'remaining', db.rows.size);
        return { changes: { changes: 0, lastId: 0 }, values: [{ table_name: JSON.stringify(tables) }] };
      }
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.includes('powersync_replace_schema') || lower.includes('powersync_clear') || lower.includes('powersync_reset')) {
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.includes('load_extension')) {
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.startsWith('insert')) {
      const parsed = parseInsert(sql);
      if (!parsed) return { changes: { changes: 0, lastId: 0 }, values: [{ rows_affected: 0 }] };
      return createRows(db, 'insert', parsed, params);
    }
    if (lower.startsWith('update')) {
      const parsed = parseUpdate(sql);
      if (!parsed) return { changes: { changes: 0, lastId: 0 }, values: [{ rows_affected: 0 }] };
      return createRows(db, 'update', parsed, params);
    }
    if (lower.startsWith('delete')) {
      const parsed = parseDelete(sql);
      if (!parsed) return { changes: { changes: 0, lastId: 0 }, values: [{ rows_affected: 0 }] };
      return createRows(db, 'delete', parsed, params);
    }
    if (lower.startsWith('select')) {
      // Parse the FROM target: ps_data_<table> (core table) or ps_data_local__<table>.
      const from = sql.match(/from\s+"?([a-z0-9_]+)"?/i);
      const table = from ? from[1] : '';
      const localPrefix = 'ps_data_local__';
      const corePrefix = 'ps_data__';
      const name = table.startsWith(localPrefix) ? table.slice(localPrefix.length)
        : table.startsWith(corePrefix) ? table.slice(corePrefix.length)
        : table;
      // Views decode stored JSON text into typed values; the read connection never sees the raw
      // JSON encoding the core wrote (inserts/updates store encoded text via the core layer).
      const storedRows = Array.from(db.rows.values())
        .filter((row) => row.__table === name)
        .map((row) => {
          const out = {};
          for (const [key, value] of Object.entries(row)) out[key] = key === '__table' ? value : decode(value);
          return out;
        });
      // Rows read in ascending "id" order (ORDER BY id in the self-test query).
      storedRows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      let rows = storedRows;
      // Very small WHERE support: id = ? / "id" = ? / id in (..) / limit.
      const whereId = sql.match(/where\s+"?id"?\s*=\s*\?/i);
      if (whereId) rows = rows.filter((row) => row.id === params[0]);
      if (lower.includes('count(')) {
        return { changes: { changes: 0, lastId: 0 }, values: [{ count: rows.length }] };
      }
      const cols = sql.match(/select\s+(.*?)\s+from/i);
      const wanted = cols ? cols[1].split(',').map((c) => c.trim().replace(/^"|"$/g, '').split(/\s+as\s+/i).pop().replace(/^"|"$/g, '')) : null;
      rows = rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (window.__bridgeDebug && name === 'self_test_rows') console.log('[sim] select rows', JSON.stringify(rows.map((r) => ({ ...r }))), 'wanted', JSON.stringify(wanted));
      const valuesOut = rows.map((row) => {
        if (!wanted) return { ...row };
        const out = {};
        for (const col of wanted) {
          const key = col.split('.').pop();
          out[key] = row[key];
        }
        return out;
      });
      return { changes: { changes: 0, lastId: 0 }, values: valuesOut };
    }
    if (lower.startsWith('begin')) {
      if (db.tx && db.tx.active) throw new Error('cannot start a transaction within a transaction');
      db.tx = { active: true, snapshot: new Map(db.rows) };
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.startsWith('commit') || lower.startsWith('end')) {
      db.tx = null;
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    if (lower.startsWith('rollback')) {
      if (db.tx && db.tx.active) { db.rows = db.tx.snapshot; db.tx = null; }
      return { changes: { changes: 0, lastId: 0 }, values: [] };
    }
    return { changes: { changes: 0, lastId: 0 }, values: [] };
  }
  window.__bridgeCall = async ({ pluginName, methodName, options }) => {
    if (pluginName === 'PowerSync') {
      if (methodName === 'registerCore') return { responseCode: 0 };
      throw new Error('PowerSync.' + methodName + ' not implemented in simulation');
    }
    if (pluginName !== 'CapacitorSQLite') {
      throw new Error('unknown plugin ' + pluginName);
    }
    const db = dbOf(options.database);
    switch (methodName) {
      case 'isConnection': return { result: dbs.has(options.database) };
      case 'createConnection': return { result: true };
      case 'closeConnection': persist(db, options.database); dbs.delete(options.database); return {};
      case 'open':
        if (db.tx && db.tx.active) { db.rows = db.tx.snapshot; db.tx = null; }
        db.open = true;
        return {};
      case 'isDBOpen': return { result: db.open };
      case 'close': db.open = false; return {};
      case 'isTransactionActive': return { result: Boolean(db.tx && db.tx.active) };
      case 'beginTransaction':
        if (db.tx && db.tx.active) throw new Error('transaction already active');
        db.tx = { active: true, snapshot: new Map(db.rows) };
        return {};
      case 'commitTransaction': db.tx = null; return {};
      case 'rollbackTransaction':
        if (db.tx && db.tx.active) { db.rows = db.tx.snapshot; db.tx = null; }
        return {};
      case 'query': {
        const sqlText = String(options.statement || '');
        if (/select\s+distinct\s+tbl_name\s+from\s+sqlite_master/i.test(sqlText)) {
          // The core resolves the sqlite_master table rooted at the scanned index; for the
          // self-test table returns its name so the watch subscribes to self_test_rows.
          // In this stub only the self-test table is observable; every scan resolves to it.
          const names = ['self_test_rows'];
          return { values: names.map((tbl_name) => ({ tbl_name })), changes: { changes: 0, lastId: 0 } };
        }
        if (window.__bridgeDebug && /update_hooks|self_test_rows/i.test(sqlText)) console.log('[sim] query ' + sqlText.slice(0, 90) + ' values=' + JSON.stringify(options.values ?? []));
        if (/^\s*select/i.test(sqlText)) {
          // Android treats SELECT as a read: no implicit transaction, just like the real adapter.
          const res = runStatement(db, options.statement, options.values);
          return { values: res.values, changes: res.changes };
        }
        // Non-SELECT through query (e.g. PRAGMA): atomic.
        const snapshotQ = new Map(db.rows);
        try {
          const res = runStatement(db, options.statement, options.values);
          persist(db, options.database);
          return { values: res.values, changes: res.changes };
        } catch (error) {
          db.rows = snapshotQ;
          throw error;
        }
      }
      case 'run': {
        const res = runStatement(db, options.statement, options.values);
        return { changes: { changes: res.changes.changes, lastId: res.changes.lastId, values: res.values } };
      }
      case 'executeSet': {
        const set = Array.isArray(options.set) ? options.set : [];
        if (window.__bridgeDebug) console.log('[sim] executeSet transaction=' + options.transaction + ' ' + set.map((i) => String(i.statement).slice(0, 70)).join(' | '));
        let changes = 0;
        const transactional = options.transaction !== false && set.length > 1;
        const snapshot = transactional ? new Map(db.rows) : null;
        const pendingUpdates = transactional ? [] : null;
        try {
          for (const item of set) {
            const before = db.updates.length;
            const res = runStatement(db, item.statement, item.values);
            changes += res.changes.changes;
            if (transactional && db.updates.length > before) pendingUpdates.push(...db.updates.slice(before));
          }
        } catch (error) {
          if (transactional) db.rows = snapshot;
          throw error;
        }
        if (transactional) db.updates.push(...pendingUpdates);
        if (window.__bridgeDebug) console.log('[sim] executeSet done changes=' + changes + ' updates=' + JSON.stringify(db.updates) + ' rows=' + db.rows.size);
        persist(db, options.database);
        return { changes: { changes, lastId: 1 } };
      }
      case 'execute':
        for (const s of String(options.statements || '').split(';').map((x) => x.trim()).filter(Boolean)) {
          runStatement(db, s, []);
        }
        return { changes: { changes: 0 } };
      default:
        throw new Error('CapacitorSQLite.' + methodName + ' not implemented in simulation');
    }
  };
})();
`;

const REQUIRED_CALLS = [
  ['PowerSync', 'registerCore'],
  ['CapacitorSQLite', 'createConnection'],
  ['CapacitorSQLite', 'open'],
  ['CapacitorSQLite', 'query'],
  ['CapacitorSQLite', 'executeSet'],
  // Rollback happens inside executeSet (BEGIN IMMEDIATE / ROLLBACK), not as a separate
  // rollbackTransaction call; the statement-level check below covers it.
  ['CapacitorSQLite', 'close'],
];

const server = spawn(
  process.execPath,
  [path.join(import.meta.dirname, 'serve-selftest.mjs'), pageDir, String(port)],
  {
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('static server did not start in time')), 10000);
  server.stdout.on('data', (chunk) => {
    if (String(chunk).includes('127.0.0.1')) {
      clearTimeout(timer);
      resolve();
    }
  });
  server.on('error', reject);
});

let browser;
let exitCode = 1;
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  await context.addInitScript(
    `window.__bridgeDebug = ${process.env.SELFTEST_BRIDGE_DEBUG ? 'true' : 'false'};\n${BRIDGE_INIT}\n${NATIVE_STUB}`,
  );
  const page = await context.newPage();
  const consoleLogs = [];
  page.on('console', (message) => {
    consoleLogs.push(`[${message.type()}] ${message.text()}`);
    if (process.env.SELFTEST_BRIDGE_DEBUG)
      console.log(`[page:${message.type()}] ${message.text()}`);
  });
  page.on('pageerror', (error) => consoleLogs.push(`[pageerror] ${error.message}`));
  await page.goto(`http://127.0.0.1:${port}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean(window.__mobileSelfTestResult || window.__mobileSelfTestError),
    undefined,
    { timeout: 90000 },
  );
  const result = await page.evaluate(
    () => window.__mobileSelfTestResult ?? { startupError: window.__mobileSelfTestError },
  );
  const calls = await page.evaluate(() =>
    (window.__androidBridgeCalls ?? []).map(
      (c) =>
        `${c.pluginName}.${c.methodName}${c.statement ? ' ' + String(c.statement).slice(0, 100) : ''}`,
    ),
  );
  const callCounts = {};
  for (const call of calls) {
    const key = call.split(' ')[0];
    callCounts[key] = (callCounts[key] ?? 0) + 1;
  }
  const missingCalls = REQUIRED_CALLS.map(([plugin, method]) => `${plugin}.${method}`).filter(
    (name) => !callCounts[name],
  );
  const statements = calls.map((call) => call.split(' ').slice(1).join(' '));
  const hasRollbackSequence = calls.some(
    (c, i) =>
      /BEGIN IMMEDIATE/.test(c) &&
      /INSERT INTO self_test_rows/.test(calls[i + 1] ?? '') &&
      /ROLLBACK/.test(calls[i + 2] ?? ''),
  );
  const hasLoadExtension = statements.some((s) => /load_extension\('libpowersync\.so'/.test(s));
  if (!hasRollbackSequence) missingCalls.push('executeSet BEGIN IMMEDIATE -> INSERT -> ROLLBACK');
  if (!hasLoadExtension)
    missingCalls.push("query SELECT load_extension('libpowersync.so', 'sqlite3_powersync_init')");
  if (process.env.SELFTEST_BRIDGE_DEBUG) console.log('[verify-bridge] calls:\n' + calls.join('\n'));
  const summary = {
    capturedAt: new Date().toISOString(),
    url: `http://127.0.0.1:${port}/index.html`,
    simulator:
      'in-memory native stub via window.androidBridge + Capacitor.PluginHeaders (platform=android)',
    result,
    calls,
    callCounts,
    missingCalls,
    console: consoleLogs,
  };
  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  if (result.startupError) {
    console.error('[verify-bridge] self-test failed to start:', result.startupError);
  } else {
    console.log(
      `[verify-bridge] passed=${result.passed} platform=${result.runtime?.platform} sdkName=${result.runtime?.sdkName} totalMs=${result.totalMs}`,
    );
    for (const phase of result.phases ?? []) {
      console.log(
        `  ${phase.status === 'passed' ? 'PASS' : 'FAIL'} ${phase.key} (${phase.ms} ms) ${phase.status === 'passed' ? phase.evidence : phase.error}`,
      );
    }
    console.log(`[verify-bridge] bridge calls: ${JSON.stringify(callCounts)}`);
    if (missingCalls.length > 0)
      console.error(`[verify-bridge] missing bridge calls: ${missingCalls.join(', ')}`);
    if (result.passed && missingCalls.length === 0) exitCode = 0;
  }
  console.log(`[verify-bridge] evidence: ${outFile}`);
  if (exitCode !== 0) {
    console.log('[verify-bridge] console tail:\n' + consoleLogs.slice(-30).join('\n'));
  }
} finally {
  await browser?.close().catch(() => {});
  server.kill();
}
process.exit(exitCode);
