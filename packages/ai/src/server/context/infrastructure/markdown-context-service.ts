import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { chunkMarkdown } from '@memoflow/markdown';
import { z } from 'zod';
import { ContextSqlite } from './context-sqlite';
import { ContextServiceError } from '../application/platform-context-service';
import type {
  ContextChunk,
  ContextDocument,
  ContextFilter,
  ContextSearchHit,
  ContextWrite,
  PlatformContextService,
} from '../application/platform-context-service';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const metadataSchema = z
  .object({
    datasetId: z.string().min(1),
    objectType: z.string().min(1),
    objectId: z.string().min(1),
    layer: z.enum(['daily', 'digest']),
    status: z.string().min(1),
    sourceRef: z.string().min(1),
    observedAt: z.string().min(1),
    revision: z.string().min(1),
  })
  .strict();
const valid = (s: string) => /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(s) && s !== '..';
function chunksForDocument(path: string, source: string, revision: string): ContextChunk[] {
  return chunkMarkdown(source).map((chunk) => ({
    path,
    headingPath: [...chunk.headingPath],
    lineStart: chunk.startLine,
    lineEnd: chunk.endLine,
    content: chunk.content,
    revision,
  }));
}
export class MarkdownContextService implements PlatformContextService {
  private db!: ContextSqlite;
  private lockDb!: ContextSqlite;
  private readonly ready: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;

  constructor(
    private root: string,
    indexUrl: string,
  ) {
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true });
    this.ready = this.initialize(new URL(indexUrl));
    // Keep the rejection for callers, without an unhandled rejection when a
    // Profile closes before its first operation.
    void this.ready.catch(() => undefined);
  }

  private async initialize(indexUrl: URL) {
    try {
      for (let path = this.root; ; path = dirname(path)) {
        if ((await fs.lstat(path)).isSymbolicLink()) throw new ContextServiceError('INVALID_PATH');
        if (dirname(path) === path) break;
      }
      this.lockDb = new ContextSqlite(join(this.root, '.context-lock.db'));
      this.db = new ContextSqlite(indexUrl);
      await this.lockDb.withWriterLock(async () => {
        this.lockDb.exec('CREATE TABLE IF NOT EXISTS writer_lock (id INTEGER PRIMARY KEY)');
        this.db.exec(`CREATE TABLE IF NOT EXISTS ai_context_datasets (id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS ai_context_documents (path TEXT PRIMARY KEY, dataset TEXT, object_type TEXT, layer TEXT, revision TEXT);
          CREATE TABLE IF NOT EXISTS ai_context_chunks (path TEXT, ordinal INTEGER, content TEXT, payload TEXT, PRIMARY KEY(path, ordinal));`);
        // Markdown is authoritative. Rebuild under the same cross-process lock
        // as mutations so another writer cannot interleave its index update.
        await this.rebuild();
      });
    } catch (error) {
      this.release();
      throw error;
    }
  }

  private release(): void {
    try {
      this.db?.close();
    } finally {
      this.lockDb?.close();
    }
  }

  /** Stop admitting new operations, drain accepted work, then release both files.
   * All owners await this same idempotent promise on Profile teardown.
   */
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      await this.ready.catch(() => undefined);
      await this.queue;
      this.release();
    })());
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('CONTEXT_CLOSED'));
    const next = this.queue.then(async () => {
      await this.ready;
      return fn();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(() => this.lockDb.withWriterLock(fn));
  }
  private async safe(path: string) {
    if (!/^[^/]+\/(daily|digest)\/[^/]+\.md$/.test(path) || path.split('/').some((p) => !valid(p)))
      throw new ContextServiceError('INVALID_PATH');
    let current = this.root;
    if ((await fs.lstat(current)).isSymbolicLink()) throw new ContextServiceError('INVALID_PATH');
    for (const part of path.split('/')) {
      current = join(current, part);
      try {
        if ((await fs.lstat(current)).isSymbolicLink())
          throw new ContextServiceError('INVALID_PATH');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return current;
  }
  private path(d: Omit<ContextDocument, 'revision'>) {
    if (
      ![d.datasetId, d.objectType, d.objectId].every(valid) ||
      !['daily', 'digest'].includes(d.layer)
    )
      throw new ContextServiceError('INVALID_PATH');
    return `${d.datasetId}/${d.layer}/${hash(JSON.stringify([d.objectType, d.objectId]))}.md`;
  }
  private encode(d: ContextDocument) {
    const { content, ...metadata } = d;
    return `---\n${JSON.stringify(metadata)}\n---\n${content}`;
  }
  private async read(path: string) {
    const file = await this.safe(path);
    try {
      const source = await fs.readFile(file, 'utf8');
      const match = source.match(/^---\n([^\n]+)\n---\n/);
      if (!match) throw new Error('INVALID_DOCUMENT');
      const d = {
        ...metadataSchema.parse(JSON.parse(match[1])),
        content: source.slice(match[0].length),
      } as ContextDocument;
      if (this.path(d) !== path) throw new Error('INVALID_DOCUMENT');
      // Hash the complete source, including manually edited metadata.
      d.revision = hash(source);
      return { d, source };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  get(path: string) {
    return this.run(async () => (await this.read(path))?.d ?? null);
  }
  private async files(dir = this.root, prefix = ''): Promise<string[]> {
    const result: string[] = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new ContextServiceError('INVALID_PATH');
      const path = prefix + entry.name;
      if (entry.isDirectory())
        result.push(...(await this.files(join(dir, entry.name), path + '/')));
      else if (entry.name.endsWith('.md')) result.push(path);
    }
    return result.sort();
  }
  private indexStatements(path: string, d: ContextDocument, source: string) {
    const statements: { sql: string; args: (string | number)[] }[] = [
      { sql: 'DELETE FROM ai_context_chunks WHERE path = ?', args: [path] },
      { sql: 'INSERT OR IGNORE INTO ai_context_datasets VALUES (?)', args: [d.datasetId] },
      {
        sql: 'INSERT OR REPLACE INTO ai_context_documents VALUES (?,?,?,?,?)',
        args: [path, d.datasetId, d.objectType, d.layer, d.revision],
      },
    ];
    chunksForDocument(path, source, d.revision).forEach((c, i) =>
      statements.push({
        sql: 'INSERT INTO ai_context_chunks VALUES (?,?,?,?)',
        args: [path, i, c.content, JSON.stringify(c)],
      }),
    );
    return statements;
  }
  private indexDocument(path: string, d: ContextDocument, source: string) {
    this.db.batch(this.indexStatements(path, d, source));
  }
  private removeDocument(path: string, datasetId: string) {
    const remaining = this.db.select({
      sql: 'SELECT 1 FROM ai_context_documents WHERE dataset = ? AND path <> ? LIMIT 1',
      args: [datasetId, path],
    });
    this.db.batch([
      { sql: 'DELETE FROM ai_context_chunks WHERE path = ?', args: [path] },
      { sql: 'DELETE FROM ai_context_documents WHERE path = ?', args: [path] },
      ...(remaining.length
        ? []
        : [{ sql: 'DELETE FROM ai_context_datasets WHERE id = ?', args: [datasetId] }]),
    ]);
  }
  private async rebuild() {
    const statements: { sql: string; args: (string | number)[] }[] = [
      { sql: 'DELETE FROM ai_context_chunks', args: [] },
      { sql: 'DELETE FROM ai_context_documents', args: [] },
      { sql: 'DELETE FROM ai_context_datasets', args: [] },
    ];
    for (const path of await this.files()) {
      const item = await this.read(path);
      if (item) statements.push(...this.indexStatements(path, item.d, item.source));
    }
    this.db.batch(statements);
  }
  rebuildIndex() {
    return this.serial(() => this.rebuild());
  }
  write(input: ContextWrite) {
    return this.serial(() => this.writeDocument(input));
  }
  private async writeDocument(input: ContextWrite) {
    metadataSchema
      .extend({ content: z.string() })
      .parse({ ...input.document, revision: 'pending' });
    const path = this.path(input.document),
      file = await this.safe(path);
    const old = await this.read(path);
    if ((old?.d.revision ?? null) !== input.expectedRevision)
      throw new ContextServiceError('CONFLICT');
    if (
      input.expectedMtime !== undefined &&
      (!old || (await fs.stat(file)).mtimeMs !== input.expectedMtime)
    )
      throw new ContextServiceError('CONFLICT');
    const source = this.encode({
      ...input.document,
      revision: hash(JSON.stringify(input.document)),
    });
    await fs.mkdir(dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, source, { flag: 'wx' });
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
    const saved = (await this.read(path))!;
    this.indexDocument(path, saved.d, saved.source);
    return saved.d;
  }
  edit(path: string, chunk: ContextChunk, content: string) {
    return this.serial(async () => {
      const item = await this.read(path);
      if (!item || chunk.path !== path || item.d.revision !== chunk.revision)
        throw new ContextServiceError('CONFLICT');
      const actual = chunksForDocument(path, item.source, item.d.revision).find(
        (c) =>
          c.lineStart === chunk.lineStart &&
          c.lineEnd === chunk.lineEnd &&
          c.content === chunk.content,
      );
      if (!actual) throw new ContextServiceError('CONFLICT');
      const lines = item.source.split('\n');
      lines.splice(chunk.lineStart - 1, chunk.lineEnd - chunk.lineStart + 1, content);
      const body = lines.join('\n').replace(/^---\n[^\n]+\n---\n/, '');
      return this.writeDocument({
        document: { ...item.d, content: body },
        expectedRevision: chunk.revision,
      });
    });
  }
  delete(path: string, expectedRevision: string) {
    return this.serial(async () => {
      const item = await this.read(path);
      if (item?.d.revision !== expectedRevision) throw new ContextServiceError('CONFLICT');
      await fs.unlink(await this.safe(path));
      this.removeDocument(path, item.d.datasetId);
    });
  }
  list(filter: ContextFilter) {
    return this.run(() => this.listDocuments(filter));
  }
  private async listDocuments(filter: ContextFilter) {
    const docs = await Promise.all(
      (await this.files()).map(async (p) => (await this.read(p))?.d ?? null),
    );
    return docs.filter(
      (d): d is ContextDocument =>
        !!d &&
        d.datasetId === filter.datasetId &&
        (!filter.objectType || d.objectType === filter.objectType) &&
        (!filter.layer || d.layer === filter.layer),
    );
  }
  search(query: string, filter: ContextFilter, limit = 20): Promise<ContextSearchHit[]> {
    return this.run(async () => {
      const rows = this.db.select({
        sql: `SELECT c.payload FROM ai_context_chunks c JOIN ai_context_documents d ON c.path=d.path WHERE d.dataset=? AND (? IS NULL OR d.object_type=?) AND (? IS NULL OR d.layer=?) ORDER BY c.path,c.ordinal`,
        args: [
          filter.datasetId,
          filter.objectType ?? null,
          filter.objectType ?? null,
          filter.layer ?? null,
          filter.layer ?? null,
        ],
      });
      const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
      const chunks = rows.map((row) => JSON.parse(String(row.payload)) as ContextChunk);
      const averageLength =
        chunks.reduce((sum, chunk) => sum + chunk.content.length, 0) / Math.max(chunks.length, 1);
      const frequency = (content: string, term: string) =>
        content.toLocaleLowerCase().split(term).length - 1;
      const documentFrequency = terms.map(
        (term) => chunks.filter((chunk) => frequency(chunk.content, term) > 0).length,
      );
      // BM25 with source-character length normalization preserves Chinese substring terms.
      const ranked = chunks
        .map((chunk) => ({
          chunk,
          score: terms.reduce((score, term, index) => {
            const tf = frequency(chunk.content, term);
            const df = documentFrequency[index];
            const idf = Math.log(1 + (chunks.length - df + 0.5) / (df + 0.5));
            return (
              score +
              (idf * tf * 2.2) /
                (tf + 1.2 * (0.25 + (0.75 * chunk.content.length) / Math.max(averageLength, 1)))
            );
          }, 0),
        }))
        .filter((item) => !terms.length || item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(0, Math.min(limit, 100)))
        .map((item) => item.chunk);
      // Markdown frontmatter is authoritative, so project provenance from it
      // rather than from the narrower disposable index columns. Reading only the
      // distinct hit paths keeps this bounded by `limit`.
      const provenance = new Map<string, ContextDocument>();
      for (const chunk of ranked) {
        if (provenance.has(chunk.path)) continue;
        const item = await this.read(chunk.path);
        if (item) provenance.set(chunk.path, item.d);
      }
      return ranked.flatMap((chunk) => {
        const document = provenance.get(chunk.path);
        if (!document) return [];
        return [
          {
            ...chunk,
            datasetId: document.datasetId,
            objectType: document.objectType,
            objectId: document.objectId,
            layer: document.layer,
            status: document.status,
            sourceRef: document.sourceRef,
            observedAt: document.observedAt,
          },
        ];
      });
    });
  }

  stat(filter: ContextFilter) {
    return this.run(async () => {
      const docs = await this.listDocuments(filter);
      let chunks = 0;
      for (const document of docs) {
        const item = await this.read(this.path(document));
        if (item)
          chunks += chunksForDocument(this.path(document), item.source, item.d.revision).length;
      }
      return { documents: docs.length, chunks };
    });
  }
}
