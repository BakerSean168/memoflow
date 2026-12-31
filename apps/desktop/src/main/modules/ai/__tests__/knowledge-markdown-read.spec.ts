import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalVaultRuntime } from '@memoflow/repository/electron';
import { KnowledgeNoteBindingCandidateSchema } from '@memoflow/repository-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import { afterEach, expect, it } from 'vitest';
import { createT3BusinessTools } from '../../../runtime/t3-business-tools';
import { DesktopKnowledgeSourceAdapter } from '../desktop-knowledge-source.adapter';
import { readMarkdownRange } from '../knowledge-markdown-range';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'vault-range-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'vault');
  await mkdir(directory);
  const vault = createLocalVaultRuntime({
    bindingFilePath: join(root, 'binding.json'),
    writeLedgerFilePath: join(root, 'ledger.json'),
    localProfileId: 'p_range',
    platform: {
      selectDirectory: async () => directory,
      openExternal: async () => {},
    },
  });
  cleanups.push(() => vault.dispose());
  await vault.selectVault();
  const { db, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const controller = new AbortController();
  const { invoke } = createT3BusinessTools({
    db,
    identityId: 'IdentityId_00000000-0000-4000-8000-000000000001',
    isActive: () => true,
    time: {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    },
    knowledge: new DesktopKnowledgeSourceAdapter(vault),
  });
  const call = (name: string, input: unknown) =>
    invoke(name, input, {
      runtimeMode: 'auto',
      threadId: 'thread',
      runId: 'run',
      agentId: 'agent',
      signal: controller.signal,
      ask: async () => 'allow',
    });
  return { directory, vault, controller, call };
}

it('hands the agent the bound Vault root and stops locating it after detach', async () => {
  const { directory, vault, call } = await fixture();
  const located = await call('knowledge_vault_locate', {});
  expect(located).toMatchObject({
    vault: {
      bindingId: expect.any(String),
      knowledgeSpaceId: expect.any(String),
      displayName: expect.any(String),
      rootPath: await realpath(directory),
      health: 'Available',
      observedAt: expect.any(Number),
    },
  });
  await vault.detachVault();
  await expect(call('knowledge_vault_locate', {})).resolves.toEqual({ vault: null });
});

it('returns a late hit and reads only the requested original lines at the observed version', async () => {
  const { directory, call, controller } = await fixture();
  const prefix = ('段落'.repeat(12) + '\r\n').repeat(1835);
  const lines = '前文\r\n离线同步😀\r\n后文\r\n';
  const body = (prefix + lines).padEnd(
    prefix.length + lines.length + 145008 - Buffer.byteLength(prefix + lines),
    'x',
  );
  expect(Buffer.byteLength(body)).toBe(145008);
  const file = join(directory, '普通.md');
  await writeFile(file, body);
  const result = await call('knowledge_search', { query: '离线同步' });
  expect(result.items).toMatchObject([
    {
      documentId: null,
      title: '普通',
      path: '普通.md',
      matchLines: [1837],
      excerpt: '离线同步😀',
      url: expect.stringContaining('sourceBindingId='),
    },
  ]);
  const [hit] = result.items as {
    source: { bindingId: string; contentHash: string };
    candidate: unknown;
  }[];
  expect(KnowledgeNoteBindingCandidateSchema.parse(hit!.candidate)).toEqual({
    bindingId: hit!.source.bindingId,
    relativePath: '普通.md',
    contentHash: createHash('sha256').update(body).digest('hex'),
  });
  const input = {
    source: hit!.source,
    range: { startLine: 1836, endLine: 1838 },
  };
  await expect(call('knowledge_get', input)).resolves.toMatchObject({
    note: {
      content: lines,
      excerpt: lines,
      partial: true,
      nextRange: null,
      source: hit!.source,
    },
  });
  await expect(call('knowledge_get', { source: hit!.source })).rejects.toThrow(
    'RESPONSE_TOO_LARGE',
  );
  await expect(
    call('knowledge_get', {
      ...input,
      source: { ...hit!.source, bindingId: 'other' },
    }),
  ).rejects.toThrow(/CONFLICT: The Vault changed: .*binding other/);
  await writeFile(file, 'changed');
  await expect(call('knowledge_get', input)).rejects.toThrow(
    /CONFLICT: The note changed since it was read: .*content hash/,
  );
  controller.abort();
  await expect(call('knowledge_get', input)).rejects.toThrow('CALL_INVALIDATED');
});

it('keeps noncontiguous matches distinct and rejects hidden notes and link aliases', async () => {
  const { directory, call, vault } = await fixture();
  await mkdir(join(directory, '.private'));
  await mkdir(join(directory, 'B'));
  const body = '# A\n离线\n~~~\n# A\n~~~\n同步';
  await writeFile(join(directory, 'B', 'A.md'), body);
  await writeFile(join(directory, 'A.md'), '离线');
  await writeFile(join(directory, '.private', 'A.md'), body);
  await symlink(join(directory, '.private', 'A.md'), join(directory, 'Link.md'));
  const { items } = await call('knowledge_search', { query: '离线 同步' });
  expect(items).toMatchObject([{ path: 'B/A.md', matchLines: [2, 6], excerpt: '离线' }]);
  const [hit] = items as { source: Record<string, string> }[];
  await expect(
    call('knowledge_get', {
      source: { ...hit!.source, relativePath: '.private/A.md' },
    }),
  ).resolves.toEqual({ note: null });
  await expect(vault.readNote({ relativePath: 'Link.md' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    call('knowledge_get', {
      source: hit!.source,
      range: { startLine: 3, endLine: 5 },
    }),
  ).resolves.toMatchObject({ note: { content: '~~~\n# A\n~~~\n' } });
});

it('resolves a native file hit to its controlled source and refuses a duplicate stable identity', async () => {
  const { directory, call } = await fixture();
  await mkdir(join(directory, 'B'));
  await mkdir(join(directory, 'C'));
  const documentId = 'kdoc_550e8400-e29b-41d4-a716-446655440099';
  const hitLine = '原生命中：离线同步😀';
  const body = `---\nmemoflow_id: ${documentId}\n---\n# A\n${hitLine}\n尾\n`;
  await writeFile(join(directory, 'B', 'A.md'), body);
  // Same basename and same stable identity in a different folder must never be
  // silently associated; the resolver reports the concrete ambiguous paths.
  await writeFile(
    join(directory, 'C', 'A.md'),
    `---\nmemoflow_id: ${documentId}\n---\n# A\n别的正文\n`,
  );
  // Simulate the agent's own native Markdown read, then resolve that hit to a
  // controlled, re-jumpable source through the registered tools.
  const native = await readFile(join(directory, 'B', 'A.md'), 'utf8');
  expect(native.split('\n').find((line) => line.includes('离线同步'))).toBe(hitLine);
  const { items } = await call('knowledge_search', { query: '离线同步' });
  expect(items).toMatchObject([
    { documentId, path: 'B/A.md', title: 'A', matchLines: [5], excerpt: hitLine },
  ]);
  const [hit] = items as {
    documentId: string;
    source: { bindingId: string; relativePath: string; contentHash: string };
  }[];
  await expect(
    call('knowledge_get', { source: hit!.source, range: { startLine: 5, endLine: 5 } }),
  ).resolves.toMatchObject({
    note: {
      content: `${hitLine}\n`,
      title: 'A',
      partial: true,
      source: hit!.source,
    },
  });
  await expect(call('knowledge_get', { documentId })).rejects.toThrow(
    /CONFLICT: Knowledge document identity .*ambiguous.*B\/A\.md, C\/A\.md/,
  );
});

it('continues inside a long line without splitting emoji or CRLF and rejects invalid ranges', () => {
  const body = '中'.repeat(15999) + '😀' + 'a'.repeat(15997) + '\r\n尾';
  const range = { startLine: 1, endLine: 2, startOffset: 0 };
  const first = readMarkdownRange(body, range);
  const second = readMarkdownRange(body, first.nextRange!);
  const third = readMarkdownRange(body, second.nextRange!);
  expect(first.content).toBe('中'.repeat(15999));
  expect(second.content).toBe('😀' + 'a'.repeat(15997));
  expect(third.content).toBe('\r\n尾');
  expect(third.nextRange).toBeNull();
  for (const bad of [
    { startOffset: 16000 },
    { startLine: 3, endLine: 4 },
    { startLine: 2, endLine: 1 },
  ])
    expect(() => readMarkdownRange(body, { ...range, ...bad })).toThrow('VALIDATION_ERROR');
});
