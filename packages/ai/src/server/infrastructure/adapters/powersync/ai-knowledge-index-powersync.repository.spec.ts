import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIExecutionRecordPowerSyncAdapter } from './ai-execution-record-powersync.adapter';
import { describe, expect, it, vi } from 'vitest';
import type {
  IElectronDatabase,
  IElectronTransaction,
  SqlValue,
} from '@memoflow/desktop-contracts';
import type { KnowledgeIndexedNote } from '../../../application/ports';
import { AIKnowledgeIndexPowerSyncRepository } from './ai-knowledge-index-powersync.repository';

class FakeDatabase implements IElectronDatabase {
  readonly execute = vi.fn(async (_sql: string, _params?: SqlValue[]) => undefined);
  readonly getOptional = vi.fn(async <T>(_sql: string, _params?: SqlValue[]) => null as T | null);
  readonly getAll = vi.fn(async <T>(_sql: string, _params?: SqlValue[]) => [] as T[]);
  async transaction<T>(fn: (tx: IElectronTransaction) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440601';

function indexedNote(path = 'Notes/Stable.md'): KnowledgeIndexedNote {
  return {
    identityId: 'identity-1',
    repositoryId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440602',
    knowledgeSpaceId: 'KnowledgeSpaceId_550e8400-e29b-41d4-a716-446655440602',
    knowledgeDocumentId: DOCUMENT_ID,
    sourcePath: path,
    sourceContentHash: 'a'.repeat(64),
    sourceVersion: 'commit-1',
    title: 'Stable note',
    mimeType: 'text/markdown',
    summary: 'Stable knowledge identity',
    keywords: ['stable', 'knowledge'],
    embedding: [0.25, -0.5],
    chunks: [
      {
        chunkIndex: 0,
        content: 'Stable knowledge identity',
        contentHash: 'b'.repeat(64),
        startOffset: 0,
        endOffset: 25,
        headingPath: ['Stable note'],
        keywords: ['stable'],
        embedding: [0.5],
      },
    ],
    metadata: { knowledgeDocumentId: DOCUMENT_ID },
  };
}

describe('AIKnowledgeIndexPowerSyncRepository', () => {
  it('persists the Desktop index only in the dedicated local-only table', async () => {
    const db = new FakeDatabase();
    const repository = new AIKnowledgeIndexPowerSyncRepository(db);

    await repository.upsert(indexedNote());

    expect(db.execute).toHaveBeenCalledOnce();
    const [sql, params] = db.execute.mock.calls[0]!;
    expect(sql).toContain('INSERT OR REPLACE INTO ai_knowledge_index_entries_local');
    expect(sql).not.toContain('resources');
    expect(params).toContain(DOCUMENT_ID);
    expect(params).toContain('Notes/Stable.md');
  });

  it('keeps the same local row identity when a stable document is renamed', async () => {
    const db = new FakeDatabase();
    const repository = new AIKnowledgeIndexPowerSyncRepository(db);

    await repository.upsert(indexedNote('Notes/Before.md'));
    await repository.upsert(indexedNote('Archive/After.md'));

    const firstParams = db.execute.mock.calls[0]![1]!;
    const secondParams = db.execute.mock.calls[1]![1]!;
    expect(firstParams[0]).toBe(secondParams[0]);
    expect(firstParams).toContain('Notes/Before.md');
    expect(secondParams).toContain('Archive/After.md');
  });

  it('reads stable document ids directly from the local index table', async () => {
    const db = new FakeDatabase();
    db.getAll.mockResolvedValueOnce([
      {
        id: 'local-index-row',
        identity_id: 'identity-1',
        repository_id: 'space-1',
        knowledge_space_id: 'space-1',
        knowledge_document_id: DOCUMENT_ID,
        source_path: 'Notes/Stable.md',
        title: 'Stable note',
        mime_type: 'text/markdown',
        source_content_hash: 'a'.repeat(64),
        source_version: 'commit-1',
        status: 'indexed',
        summary: 'Stable knowledge identity',
        keywords_json: JSON.stringify(['stable', 'knowledge']),
        embedding_json: JSON.stringify([0.25]),
        chunks_json: JSON.stringify([]),
        metadata_json: JSON.stringify({ knowledgeDocumentId: DOCUMENT_ID }),
        error: null,
        indexed_at: 10,
        last_requested_at: 11,
      },
    ]);
    const repository = new AIKnowledgeIndexPowerSyncRepository(db);

    await expect(
      repository.findByDocumentRefs('identity-1', [
        { knowledgeSpaceId: 'space-1', knowledgeDocumentId: DOCUMENT_ID },
      ]),
    ).resolves.toEqual([
      expect.objectContaining({
        knowledgeDocumentId: DOCUMENT_ID,
        sourcePath: 'Notes/Stable.md',
        metadata: { knowledgeDocumentId: DOCUMENT_ID },
      }),
    ]);
    expect(db.getAll.mock.calls[0]![0]).toContain('FROM ai_knowledge_index_entries_local');
    expect(db.getAll.mock.calls[0]![0]).not.toContain('resources');
  });

  it('updates request recency and removes derived rows without touching Resource metadata', async () => {
    const db = new FakeDatabase();
    const repository = new AIKnowledgeIndexPowerSyncRepository(db);

    await repository.markRequested(
      'identity-1',
      [{ knowledgeSpaceId: 'space-1', knowledgeDocumentId: DOCUMENT_ID }],
      1234,
    );
    await repository.removeByDocumentRef('identity-1', {
      knowledgeSpaceId: 'space-1',
      knowledgeDocumentId: DOCUMENT_ID,
    });

    await repository.removeByBinding('identity-1', 'retired-vault');
    expect(db.execute.mock.calls[2]).toEqual([
      expect.stringContaining('WHERE identity_id = ? AND repository_id = ?'),
      ['identity-1', 'retired-vault'],
    ]);
    await repository.listDocumentRefs('identity-1');
    expect(db.getAll.mock.calls[0]).toEqual([
      expect.stringContaining('WHERE identity_id = ?'),
      ['identity-1'],
    ]);
    expect(db.execute.mock.calls[0]![0]).toContain('UPDATE ai_knowledge_index_entries_local');
    expect(db.execute.mock.calls[1]![0]).toContain('DELETE FROM ai_knowledge_index_entries_local');
    expect(db.execute.mock.calls.flatMap((call) => [call[0]]).join('\n')).not.toContain(
      'resources',
    );
  });

  it('reports the local rebuildable persistence backend', async () => {
    const repository = new AIKnowledgeIndexPowerSyncRepository(new FakeDatabase());
    await expect(repository.getDiagnostics()).resolves.toMatchObject({
      persistenceBackend: 'powersync-local-knowledge-index',
      persistenceStatus: 'enabled',
      vectorRecallBackend: 'local-js-hybrid',
    });
  });
});

describe('Desktop side-write interruption recovery on disk', () => {
  it.each(['knowledge.query', 'knowledge.expand', 'analytics.query'])(
    'recovers interrupted index/log writes for %s after reopening repositories',
    async (operation) => {
      const directory = mkdtempSync(join(tmpdir(), 'memoflow-side-write-'));
      const filename = join(directory, 'writes.sqlite');
      let sql = new DatabaseSync(filename);
      const reopen = () => {
        sql.close();
        sql = new DatabaseSync(filename);
      };
      const statements: Array<[string, SQLInputValue[]]> = [];
      const db = {
        async execute(query: string, params: SQLInputValue[] = []) {
          statements.push([query, params]);
          sql.prepare(query).run(...params);
        },
        async getAll(query: string, params: SQLInputValue[] = []) {
          return sql.prepare(query).all(...params);
        },
      } as unknown as IElectronDatabase;
      try {
        sql.exec(`CREATE TABLE ai_knowledge_index_entries_local (
          id TEXT PRIMARY KEY, identity_id TEXT, repository_id TEXT, knowledge_space_id TEXT,
          knowledge_document_id TEXT, source_path TEXT, title TEXT, mime_type TEXT,
          source_content_hash TEXT, source_version TEXT, status TEXT, summary TEXT,
          keywords_json TEXT, embedding_json TEXT, chunks_json TEXT, metadata_json TEXT,
          error TEXT, indexed_at INTEGER, last_requested_at INTEGER
        );
        CREATE TABLE ai_execution_records (
          id TEXT PRIMARY KEY, identity_id TEXT, operation TEXT, outcome TEXT,
          conversation_id TEXT, run_id TEXT, request_id TEXT, trace_id TEXT,
          agent_instance_id TEXT, provider_connection_id TEXT, model_id TEXT,
          error_category TEXT, safe_error TEXT, estimated_cost_usd REAL, token_usage TEXT,
          latency_ms INTEGER, created_at TEXT, completed_at TEXT
        );`);
        const note = indexedNote();
        const record = {
          identityId: note.identityId,
          operation,
          requestId: 'durable-request',
          outcome: 'succeeded',
        } as const;
        // Capture real adapter SQL, then execute it in a disposable writer process.
        sql.exec('BEGIN IMMEDIATE');
        await new AIKnowledgeIndexPowerSyncRepository(db).upsert(note);
        await new AIExecutionRecordPowerSyncAdapter(db).record(record as never);
        sql.exec('ROLLBACK');
        const writer = spawn(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `
          import { DatabaseSync } from 'node:sqlite';
          const db = new DatabaseSync(process.argv[1]);
          db.exec('BEGIN IMMEDIATE');
          for (const [query, params] of JSON.parse(process.argv[2])) {
            db.prepare(query).run(...params);
          }
          process.stdout.write('ready');
          setInterval(() => {}, 1000);
        `,
            filename,
            JSON.stringify(statements),
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            writer.stdout.once('data', () => resolve());
            writer.once('error', reject);
            writer.once('exit', (code) => reject(new Error(`Writer exited early: ${code}`)));
          });
          const exited = once(writer, 'exit');
          writer.kill('SIGKILL');
          expect(await exited).toEqual([null, 'SIGKILL']);
        } finally {
          writer.kill('SIGKILL');
        }
        reopen();
        expect(
          await new AIKnowledgeIndexPowerSyncRepository(db).findRelevantNotes(
            note.identityId,
            '',
            10,
          ),
        ).toEqual([]);
        expect(
          await new AIExecutionRecordPowerSyncAdapter(db).summarizeUsage({
            identityId: note.identityId,
          }),
        ).toMatchObject({ executionCount: 0 });
        // Real adapters commit each statement: a durable index may precede a lost log.
        await new AIKnowledgeIndexPowerSyncRepository(db).upsert(note);
        sql.exec('BEGIN IMMEDIATE');
        await new AIExecutionRecordPowerSyncAdapter(db).record(record as never);
        reopen();
        const index = new AIKnowledgeIndexPowerSyncRepository(db);
        await index.upsert(note);
        await index.markRequested(note.identityId, [note], 1234);
        await new AIExecutionRecordPowerSyncAdapter(db).record(record as never);
        reopen();
        expect(
          await new AIKnowledgeIndexPowerSyncRepository(db).findRelevantNotes(
            note.identityId,
            '',
            10,
          ),
        ).toEqual([note]);
        expect(
          await new AIExecutionRecordPowerSyncAdapter(db).summarizeUsage({
            identityId: note.identityId,
          }),
        ).toMatchObject({ executionCount: 1 });
        // Retry an already committed log through a fresh repository/database connection.
        await new AIExecutionRecordPowerSyncAdapter(db).record(record);
        reopen();
        expect(
          await new AIExecutionRecordPowerSyncAdapter(db).summarizeUsage({
            identityId: note.identityId,
          }),
        ).toMatchObject({ executionCount: 1 });
        await new AIExecutionRecordPowerSyncAdapter(db).record({
          ...record,
          requestId: 'another-request',
        });
        reopen();
        expect(
          await new AIExecutionRecordPowerSyncAdapter(db).summarizeUsage({
            identityId: note.identityId,
          }),
        ).toMatchObject({ executionCount: 2 });

        expect(
          sql.prepare('SELECT last_requested_at FROM ai_knowledge_index_entries_local').get(),
        ).toMatchObject({ last_requested_at: 1234 });
      } finally {
        sql.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
