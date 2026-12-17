import { mkdir, mkdtemp, readFile, rename, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { it, expect } from 'vitest';
import { MarkdownContextService } from './markdown-context-service';

it('rebuilds the example dataset and rejects stale writes without resurrecting deletions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-'));
  const service = new MarkdownContextService(join(root, 'files'), `file:${join(root, 'index.db')}`);
  try {
    const document = {
      datasetId: 'bodysense.body',
      objectType: 'assessment',
      objectId: 'one',
      layer: 'daily' as const,
      status: 'confirmed',
      sourceRef: 'assessment:one',
      observedAt: '2026-12-03',
      content: '# Assessment\n膝盖 不痛\n## Training\n| 器材 | 重量 |\n| 哑铃 | 5kg |',
    };
    const first = await service.write({ document, expectedRevision: null });
    const hits = await service.search('哑铃', { datasetId: document.datasetId });
    expect(hits).toHaveLength(1);
    expect(hits[0].headingPath).toEqual(['Assessment', 'Training']);
    await service.rebuildIndex();
    expect(await service.search('哑铃', { datasetId: document.datasetId })).toEqual(hits);
    const updated = await service.edit(hits[0].path, hits[0], '## Training\n哑铃 6kg');
    await expect(service.write({ document, expectedRevision: first.revision })).rejects.toThrow(
      'CONFLICT',
    );
    await expect(service.get('../outside')).rejects.toThrow('INVALID_PATH');
    await service.delete(hits[0].path, updated.revision);
    expect(await service.search('哑铃', { datasetId: document.datasetId })).toEqual([]);
    await service.rebuildIndex();
    expect(await service.stat({ datasetId: document.datasetId })).toEqual({
      documents: 0,
      chunks: 0,
    });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('projects the owning document provenance onto each search hit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-provenance-'));
  const service = new MarkdownContextService(join(root, 'files'), `file:${join(root, 'index.db')}`);
  try {
    const saved = await service.write({
      document: {
        datasetId: 'bodysense.body',
        objectType: 'assessment',
        objectId: 'assessment-42',
        layer: 'daily',
        status: 'user_confirmed',
        sourceRef: 'assessment:assessment-42',
        observedAt: '2026-12-07',
        content: '# 评估\n膝盖 无痛\n## 训练\n哑铃 5kg',
      },
      expectedRevision: null,
    });
    const hits = await service.search('哑铃', { datasetId: 'bodysense.body' });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      datasetId: 'bodysense.body',
      objectType: 'assessment',
      objectId: 'assessment-42',
      layer: 'daily',
      status: 'user_confirmed',
      sourceRef: 'assessment:assessment-42',
      observedAt: '2026-12-07',
      revision: saved.revision,
    });
    // The filter must apply to the join, not just pass through.
    expect(
      await service.search('哑铃', { datasetId: 'bodysense.body', objectType: 'metric' }),
    ).toEqual([]);
    expect(await service.search('哑铃', { datasetId: 'bodysense.body', layer: 'digest' })).toEqual(
      [],
    );
    await service.delete(hits[0].path, hits[0].revision);
    expect(await service.search('哑铃', { datasetId: 'bodysense.body' })).toEqual([]);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('persists both layers across restart and counts every block beyond the search bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-layers-'));
  const files = join(root, 'files');
  // Match a fresh Desktop Profile: the context directory does not exist yet.
  const index = pathToFileURL(join(files, 'context-index.db')).href;
  let service = new MarkdownContextService(files, index);
  try {
    const document = {
      datasetId: 'example',
      objectType: 'note',
      objectId: 'one',
      layer: 'daily' as const,
      status: 'confirmed',
      sourceRef: 'note:one',
      observedAt: '2026-12-03',
      content: Array.from({ length: 110 }, (_, i) => `# Block ${i}\ncontent`).join('\n'),
    };
    await service.write({ document, expectedRevision: null });
    await service.write({
      document: { ...document, layer: 'digest', content: '# Digest\nsummary' },
      expectedRevision: null,
    });
    expect(await service.stat({ datasetId: 'example' })).toEqual({ documents: 2, chunks: 111 });
    await service.close();
    service = new MarkdownContextService(files, index);
    expect(await service.list({ datasetId: 'example', layer: 'digest' })).toHaveLength(1);
    const hits = await service.search('summary', {
      datasetId: 'example',
      objectType: 'note',
      layer: 'digest',
    });
    expect(hits).toHaveLength(1);
    await service.rebuildIndex();
    expect(await service.search('summary', { datasetId: 'example', layer: 'digest' })).toEqual(
      hits,
    );
    await expect(
      service.edit(hits[0].path, { ...hits[0], revision: 'stale' }, 'wrong'),
    ).rejects.toThrow('CONFLICT');
    await expect(service.delete(hits[0].path, 'stale')).rejects.toThrow('CONFLICT');
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('isolates datasets, applies filters, and rejects escaped paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-isolation-'));
  const files = join(root, 'files');
  const outside = join(root, 'outside');
  await mkdir(outside, { recursive: true });
  const service = new MarkdownContextService(files, `file:${join(root, 'index.db')}`);
  try {
    const document = {
      objectType: 'assessment',
      objectId: 'one',
      layer: 'daily' as const,
      status: 'confirmed',
      sourceRef: 'assessment:one',
      observedAt: '2026-12-03',
      content: '# Body\n膝盖 疼',
    };
    const alpha = await service.write({
      document: { ...document, datasetId: 'alpha' },
      expectedRevision: null,
    });
    await service.write({
      document: { ...document, datasetId: 'beta' },
      expectedRevision: null,
    });
    const hits = await service.search('膝盖', { datasetId: 'alpha' });
    expect(hits).toHaveLength(1);
    expect(hits[0].path.startsWith('alpha/')).toBe(true);
    expect(await service.search('膝盖', { datasetId: 'beta' })).toHaveLength(1);
    expect(await service.search('膝盖', { datasetId: 'alpha', layer: 'digest' })).toEqual([]);
    expect(await service.search('膝盖', { datasetId: 'alpha', objectType: 'note' })).toEqual([]);
    await expect(service.get('/etc/passwd')).rejects.toThrow('INVALID_PATH');
    await expect(service.get('alpha/daily/../../index.db')).rejects.toThrow('INVALID_PATH');
    await service.delete(hits[0].path, alpha.revision);
    expect(await service.search('膝盖', { datasetId: 'alpha' })).toEqual([]);
    expect(await service.stat({ datasetId: 'alpha' })).toEqual({ documents: 0, chunks: 0 });
    await symlink(outside, join(files, 'escape'));
    await expect(service.get('escape/daily/one.md')).rejects.toThrow('INVALID_PATH');
    await expect(
      service.write({ document: { ...document, datasetId: 'escape' }, expectedRevision: null }),
    ).rejects.toThrow('INVALID_PATH');
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps chunk line ranges aligned with the source and survives a full rebuild', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-lines-'));
  const files = join(root, 'files');
  const service = new MarkdownContextService(files, `file:${join(root, 'index.db')}`);
  try {
    const document = {
      datasetId: 'lines',
      objectType: 'note',
      objectId: 'one',
      layer: 'daily' as const,
      status: 'confirmed',
      sourceRef: 'note:one',
      observedAt: '2026-12-03',
      content: '# Top\nintro knee\n\n## Training\nknee detail\nmore',
    };
    const saved = await service.write({ document, expectedRevision: null });
    const [hit] = await service.search('detail', { datasetId: 'lines' });
    expect(hit.headingPath).toEqual(['Top', 'Training']);
    expect(hit.revision).toBe(saved.revision);
    // Line numbers count the serialized frontmatter, so they index the file itself.
    expect(hit.lineStart).toBeGreaterThan(3);
    const lines = (await readFile(join(files, hit.path), 'utf8')).split('\n');
    expect(lines.slice(hit.lineStart - 1, hit.lineEnd).join('\n')).toBe(hit.content);
    await service.rebuildIndex();
    const [rebuilt] = await service.search('detail', { datasetId: 'lines' });
    expect(rebuilt).toMatchObject({
      path: hit.path,
      lineStart: hit.lineStart,
      lineEnd: hit.lineEnd,
      content: hit.content,
      revision: hit.revision,
    });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('ignores fenced and commented pseudo-headings in a real Markdown body', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-mdast-'));
  const service = new MarkdownContextService(join(root, 'files'), `file:${join(root, 'index.db')}`);
  try {
    const content = [
      '# 项目',
      'intro 关键词',
      '',
      '````markdown',
      '```',
      '# 伪标题',
      '```',
      '````',
      '',
      '<!--',
      '# 注释伪标题',
      '-->',
      '',
      '## 真实',
      'tail',
    ].join('\n');
    await service.write({
      document: {
        datasetId: 'mdast',
        objectType: 'note',
        objectId: 'one',
        layer: 'daily',
        status: 'confirmed',
        sourceRef: 'note:one',
        observedAt: '2026-12-03',
        content,
      },
      expectedRevision: null,
    });
    expect(await service.stat({ datasetId: 'mdast' })).toEqual({ documents: 1, chunks: 2 });
    const [fake] = await service.search('伪标题', { datasetId: 'mdast' });
    expect(fake.headingPath).toEqual(['项目']);
    const [real] = await service.search('tail', { datasetId: 'mdast' });
    expect(real.headingPath).toEqual(['项目', '真实']);
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('reconciles a stale index with Markdown on restart after an interrupted delete', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-reconcile-'));
  const files = join(root, 'files');
  const index = `file:${join(root, 'index.db')}`;
  const service = new MarkdownContextService(files, index);
  let reopened: MarkdownContextService | undefined;
  try {
    await service.write({
      document: {
        datasetId: 'crash',
        objectType: 'note',
        objectId: 'one',
        layer: 'daily',
        status: 'confirmed',
        sourceRef: 'note:one',
        observedAt: '2026-12-03',
        content: '# Crash\n膝盖 旧块',
      },
      expectedRevision: null,
    });
    const [hit] = await service.search('旧块', { datasetId: 'crash' });
    // Simulate a crash between unlinking Markdown and updating the index.
    await unlink(join(files, hit.path));
    await service.close();
    reopened = new MarkdownContextService(files, index);
    expect(await reopened.search('旧块', { datasetId: 'crash' })).toEqual([]);
    expect(await reopened.stat({ datasetId: 'crash' })).toEqual({ documents: 0, chunks: 0 });
  } finally {
    await service.close();
    await reopened?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('drains admitted work, rejects later operations and releases both files on close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-close-'));
  const files = join(root, 'files');
  const index = pathToFileURL(join(files, 'context-index.db')).href;
  const service = new MarkdownContextService(files, index);
  try {
    const write = service.write({
      document: {
        datasetId: 'close',
        objectType: 'note',
        objectId: 'one',
        layer: 'daily',
        status: 'confirmed',
        sourceRef: 'note:one',
        observedAt: '2026-12-10',
        content: '# Durable\npending close',
      },
      expectedRevision: null,
    });
    const read = service.search('pending', { datasetId: 'close' });
    const closed = service.close();
    expect(service.close()).toBe(closed);
    await expect(service.rebuildIndex()).rejects.toThrow('CONTEXT_CLOSED');
    expect(await write).toMatchObject({ objectId: 'one' });
    expect(await read).toHaveLength(1);
    await closed;
    // On Windows an open native SQLite handle makes this directory rename or
    // unlink fail. No sleep, GC, skipped cleanup, or retry is allowed.
    const moved = join(root, 'moved');
    await rename(files, moved);
    const reopened = new MarkdownContextService(
      moved,
      pathToFileURL(join(moved, 'context-index.db')).href,
    );
    try {
      expect(await reopened.search('pending', { datasetId: 'close' })).toHaveLength(1);
    } finally {
      await reopened.close();
    }
    await rm(moved, { recursive: true, force: true });
  } finally {
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('retains the cross-process writer lock and rolls back failed mutations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-writer-lock-'));
  const files = join(root, 'files');
  const service = new MarkdownContextService(
    files,
    pathToFileURL(join(files, 'context-index.db')).href,
  );
  let competing: DatabaseSync | undefined;
  try {
    await service.rebuildIndex();
    competing = new DatabaseSync(join(files, '.context-lock.db'));
    competing.exec('BEGIN IMMEDIATE');
    const input = {
      document: {
        datasetId: 'lock',
        objectType: 'note',
        objectId: 'one',
        layer: 'daily' as const,
        status: 'confirmed',
        sourceRef: 'note:one',
        observedAt: '2026-12-10',
        content: '# Lock\nbody',
      },
      expectedRevision: null,
    };
    await expect(service.write(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await service.list({ datasetId: 'lock' })).toHaveLength(0);
    competing.exec('ROLLBACK');
    const saved = await service.write(input);
    await expect(service.write(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    // The failed operation must release the lock for another process.
    competing.exec('BEGIN IMMEDIATE');
    competing.exec('ROLLBACK');
    expect(
      await service.write({
        ...input,
        expectedRevision: saved.revision,
        document: { ...input.document, content: 'updated' },
      }),
    ).toMatchObject({ content: 'updated' });
  } finally {
    if (competing?.isTransaction) competing.exec('ROLLBACK');
    competing?.close();
    await service.close();
    await rm(root, { recursive: true, force: true });
  }
});
