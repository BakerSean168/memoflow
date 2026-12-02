import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('persists both layers across restart and counts every block beyond the search bound', async () => {
  const root = await mkdtemp(join(tmpdir(), 'context-layers-'));
  const files = join(root, 'files');
  const index = `file:${join(root, 'index.db')}`;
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
    service.close();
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
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
