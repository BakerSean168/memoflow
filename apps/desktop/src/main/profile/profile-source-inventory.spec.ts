import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { readProfileSqliteSnapshot } from './profile-sqlite-snapshot';
import { inspectProfileSource } from './profile-source-inventory';

it('blocks unhandled data and detects changed content even with unchanged size and timestamps', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-inventory-'));
  const dbPath = path.join(dir, 'test.sqlite');
  const writer = new Database(dbPath);
  try {
    writer.exec(
      "CREATE TABLE future_owner (id TEXT, value TEXT); INSERT INTO future_owner VALUES ('one', 'abc')",
    );
    const file = path.join(dir, 'note.txt');
    writeFileSync(file, 'abc');
    utimesSync(file, 1, 1);
    const inspect = () => readProfileSqliteSnapshot(dbPath, (db) => inspectProfileSource(db, dir));
    const first = await inspect();
    expect(first.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'future_owner',
          reason: 'unsupported_user_data',
        }),
        expect.objectContaining({
          field: 'note.txt',
          reason: 'unsupported_user_data',
        }),
      ]),
    );
    writeFileSync(file, 'xyz');
    utimesSync(file, 1, 1);
    expect((await inspect()).digest).not.toBe(first.digest);
    writer.exec("UPDATE future_owner SET value = 'xyz'");
    expect((await inspect()).digest).not.toBe(first.digest);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores a retired transcript sidecar without reading, blocking, or changing the proof', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-mastra-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  mkdirSync(path.join(dir, 'storage'));
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  const sidecar = new Database(path.join(dir, 'storage/mastra.db'));
  try {
    sidecar.pragma('journal_mode = WAL');
    sidecar.exec('CREATE TABLE messages (id TEXT, body BLOB)');
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    const before = await inspect();
    expect(before.blockers).toEqual([]);
    sidecar
      .prepare('INSERT INTO messages VALUES (?, ?)')
      .run('one', Buffer.from('private message'));
    const after = await inspect();
    expect(after.blockers).toEqual([]);
    expect(after.digest).toBe(before.digest);
  } finally {
    writer.close();
    sidecar.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('treats local AI permission policy and audit tables as technical profile data', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-permission-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    writer.exec(`
      CREATE TABLE ai_permission_settings_local (id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE ai_permission_rules_local (id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE ai_permission_audit_local (id TEXT PRIMARY KEY, record_json TEXT);
      INSERT INTO ai_permission_settings_local VALUES ('settings', '{"preset":"on_demand"}');
      INSERT INTO ai_permission_rules_local VALUES ('rule', '{"effect":"allow"}');
      INSERT INTO ai_permission_audit_local VALUES ('audit', '{"decision":"allow"}');
    `);
    const result = await readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect(result.blockers).toEqual([]);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('retains symbolic links without following external directories or cycles', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-link-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    symlinkSync(dir, path.join(dir, 'linked-vault'), 'dir');
    const result = await readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect(result.blockers).toContainEqual({
      capability: 'local-source',
      field: 'linked-vault',
      reason: 'unsupported_user_data',
    });
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not follow a linked external storage directory', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'profile-linked-storage-'));
  const dir = path.join(root, 'profile');
  const external = path.join(root, 'external');
  mkdirSync(path.join(dir, 'db'), { recursive: true });
  mkdirSync(external);
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    writeFileSync(
      path.join(external, 'mastra.db'),
      'external content must not be opened as SQLite',
    );
    symlinkSync(external, path.join(dir, 'storage'), 'dir');
    const result = await readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect(result.blockers).toContainEqual({
      capability: 'local-source',
      field: 'storage',
      reason: 'unsupported_user_data',
    });
  } finally {
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not block the model catalog cache', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-used-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  mkdirSync(path.join(dir, 'storage/local-agents/model-catalog'), {
    recursive: true,
  });
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    writeFileSync(
      path.join(dir, 'storage/local-agents/model-catalog', 'a'.repeat(64) + '.json'),
      '{"revision":1,"status":{"status":"ready"}}',
    );
    const result = await readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect(result.blockers).toEqual([]);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores only exact catalog cache names and keeps unknown files and symlinks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-catalog-'));
  mkdirSync(path.join(dir, 'db'));
  const catalog = path.join(dir, 'storage/local-agents/model-catalog');
  mkdirSync(catalog, { recursive: true });
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    const cache = 'a'.repeat(64) + '.json';
    writeFileSync(path.join(catalog, cache), '{}');
    writeFileSync(path.join(catalog, cache + '.00000000-0000-4000-8000-000000000865.tmp'), '{}');
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    const before = await inspect();
    expect(before.blockers).toEqual([]);
    writeFileSync(path.join(catalog, cache), '{"revision":2}');
    expect((await inspect()).digest).toBe(before.digest);
    for (const name of [cache + '.tmp', 'catalog.json', 'B'.repeat(64) + '.json']) {
      writeFileSync(path.join(catalog, name), '{}');
      expect((await inspect()).blockers).toContainEqual(
        expect.objectContaining({ field: 'storage/local-agents/model-catalog/' + name }),
      );
    }
    rmSync(path.join(catalog, cache));
    symlinkSync(filename, path.join(catalog, cache));
    expect((await inspect()).blockers).toContainEqual(
      expect.objectContaining({ field: 'storage/local-agents/model-catalog/' + cache }),
    );
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('treats local MCP runtime metadata as technical data without discarding adjacent files', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-mcp-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  mkdirSync(path.join(dir, 'storage/local-mcp'), { recursive: true });
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    writeFileSync(path.join(dir, 'storage/local-mcp/host.json'), '{"version":1,"port":37731}');
    writeFileSync(path.join(dir, 'storage/local-mcp/endpoint.json'), '{"version":1,"pid":1234}');
    for (const name of ['host', 'endpoint']) {
      writeFileSync(
        path.join(dir, `storage/local-mcp/${name}.json.12345678-1234-1234-1234-123456789abc.tmp`),
        '{}',
      );
    }
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect((await inspect()).blockers).toEqual([]);
    writeFileSync(path.join(dir, 'storage/local-mcp/notes.txt'), 'keep this user data');
    writeFileSync(path.join(dir, 'storage/local-mcp/host.json.notes.tmp'), 'keep this too');
    expect((await inspect()).blockers).toContainEqual({
      capability: 'local-source',
      field: 'storage/local-mcp/host.json.notes.tmp',
      reason: 'unsupported_user_data',
    });
    expect((await inspect()).blockers).toContainEqual({
      capability: 'local-source',
      field: 'storage/local-mcp/notes.txt',
      reason: 'unsupported_user_data',
    });
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('ignores exact context technical databases but retains Markdown user data', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-context-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  const context = path.join(dir, 'storage/context');
  mkdirSync(context, { recursive: true });
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    for (const name of ['.context-lock.db', 'context-index.db']) {
      writeFileSync(path.join(context, name), 'technical database');
    }
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    const before = await inspect();
    expect(before.blockers).toEqual([]);
    for (const name of ['.context-lock.db', 'context-index.db']) {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        writeFileSync(path.join(context, name + suffix), 'technical sidecar');
      }
    }
    expect((await inspect()).blockers).toEqual([]);
    expect((await inspect()).digest).toBe(before.digest);
    writeFileSync(path.join(context, 'notes.md'), '# Keep user context');
    expect((await inspect()).blockers).toEqual([
      {
        capability: 'local-source',
        field: 'storage/context/notes.md',
        reason: 'unsupported_user_data',
      },
    ]);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not block pristine seeded Codex/DSH defaults, but retains modified or custom Agents', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-seeded-agent-inventory-'));
  mkdirSync(path.join(dir, 'db'));
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  const seed = (driver: string, name: string) =>
    JSON.stringify({
      id: `seed-${driver}`,
      driver,
      name,
      instanceSlug: driver,
      executablePath: driver,
      enabled: true,
      nativePermissionMode: 'supervised',
      writeScopes: [],
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
  try {
    writer.exec(`
      CREATE TABLE ai_local_agent_connections (id TEXT PRIMARY KEY, identity_id TEXT, record_json TEXT);
      CREATE TABLE ai_agent_native_mappings (id TEXT PRIMARY KEY, identity_id TEXT, connection_id TEXT, instance_id TEXT);
    `);
    const insertConnection = writer.prepare(
      'INSERT INTO ai_local_agent_connections VALUES (?, ?, ?)',
    );
    insertConnection.run('seed-codex', 'owner', seed('codex', 'Codex'));
    insertConnection.run('seed-dsh', 'owner', seed('dsh', 'DSH'));
    const insertMapping = writer.prepare(
      'INSERT INTO ai_agent_native_mappings VALUES (?, ?, ?, ?)',
    );
    insertMapping.run('map-codex', 'owner', 'seed-codex', 'codex');
    insertMapping.run('map-dsh', 'owner', 'seed-dsh', 'dsh');
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    expect((await inspect()).blockers).toEqual([]);
    // A user edit (custom executable, bumped revision) is user data again.
    const edited = JSON.parse(seed('codex', 'Codex')) as Record<string, unknown>;
    edited.executablePath = '/opt/codex';
    edited.revision = 2;
    edited.updatedAt = 2;
    writer
      .prepare('UPDATE ai_local_agent_connections SET record_json = ? WHERE id = ?')
      .run(JSON.stringify(edited), 'seed-codex');
    expect((await inspect()).blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'ai_local_agent_connections' }),
        expect.objectContaining({ field: 'ai_agent_native_mappings' }),
      ]),
    );
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('skips retired chat history before reading rows but still inspects business data', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'profile-history-'));
  mkdirSync(path.join(dir, 'db'));
  const filename = path.join(dir, 'db/powersync.sqlite');
  const writer = new Database(filename);
  try {
    writer.exec(`CREATE TABLE goals (id TEXT PRIMARY KEY);
       INSERT INTO goals VALUES ('one');
       CREATE TABLE ai_conversations (id TEXT, deleted_at INTEGER);
       INSERT INTO ai_conversations VALUES ('old', 1);
       CREATE TABLE ai_local_conversations (id TEXT);
       CREATE TABLE ai_local_conversation_items (id TEXT);`);
    const inspect = () =>
      readProfileSqliteSnapshot(filename, (db) => inspectProfileSource(db, dir));
    const before = await inspect();
    expect(before.blockers).toEqual([]);
    writer.exec(
      "INSERT INTO ai_local_conversations VALUES ('old'); INSERT INTO ai_local_conversation_items VALUES ('message')",
    );
    expect(await inspect()).toEqual(before);
    writer.exec("INSERT INTO goals VALUES ('two')");
    expect((await inspect()).digest).not.toBe(before.digest);
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
