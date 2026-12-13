import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import matter from 'gray-matter';
import { KnowledgeDocumentIdSchema } from '@memoflow/repository-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LocalVaultRuntime,
  LocalVaultRuntimeError,
  removeIdentityMarker,
  type LocalVaultPlatform,
} from './local-vault-runtime';

const NOW = 1_750_000_000_000;
const PROFILE_ID = 'p_profile_1';
const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440510';
const SECOND_DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440511';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe('LocalVaultRuntime', () => {
  let root: string;
  let vault: string;
  let platform: LocalVaultPlatform;
  let runtime: LocalVaultRuntime;
  let bindingFilePath: string;
  const release = vi.fn(async (_bindingId: string) => {});

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'memoflow-local-vault-'));
    vault = path.join(root, 'My Vault');
    await fs.promises.mkdir(vault, { recursive: true });
    bindingFilePath = path.join(root, 'profile', 'local-vault-binding.json');
    platform = {
      selectDirectory: vi.fn(async () => vault),
      openExternal: vi.fn(async () => undefined),
    };
    release.mockClear();
    runtime = new LocalVaultRuntime({
      beforeReleaseBinding: release,
      bindingFilePath,
      writeLedgerFilePath: path.join(root, 'profile', 'local-vault-write-ledger.json'),
      localProfileId: PROFILE_ID,
      platform,
      now: () => NOW,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  async function selectVault() {
    const snapshot = await runtime.selectVault();
    expect(snapshot?.health.state).toBe('Available');
    expect(snapshot?.binding.detachedAt).toBeNull();
    return snapshot!;
  }

  it('releases the old binding only on Vault replacement or detach, not re-selection', async () => {
    const first = await selectVault();
    await selectVault();
    expect(release).not.toHaveBeenCalled();
    const other = path.join(root, 'Other');
    await fs.promises.mkdir(other);
    vi.mocked(platform.selectDirectory).mockResolvedValueOnce(other);
    const second = await selectVault();
    await runtime.detachVault();
    await runtime.detachVault();
    expect(release.mock.calls).toEqual([[first.binding.id], [second.binding.id]]);
  });

  it('serializes derived writes with cleanup, rejects late writes and keeps replacement state intact', async () => {
    const first = await selectVault();
    const entered = deferred();
    const resume = deferred();
    const rows = new Set<string>();
    release.mockImplementationOnce(async (id) => {
      rows.delete(id);
    });
    const write = runtime.commitBoundIndexWrite(first.binding.id, async () => {
      entered.resolve();
      await resume.promise;
      rows.add(first.binding.id);
    });
    await entered.promise;
    const detach = runtime.detachVault();
    expect(release).not.toHaveBeenCalled();
    resume.resolve();
    await Promise.all([write, detach]);
    expect(rows.size).toBe(0);
    const late = vi.fn(async () => {
      rows.add(first.binding.id);
    });
    await expect(runtime.commitBoundIndexWrite(first.binding.id, late)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const replacement = await selectVault();
    expect(replacement.binding.knowledgeSpaceId).toBe(first.binding.knowledgeSpaceId);
    await runtime.commitBoundIndexWrite(replacement.binding.id, async () => {
      rows.add(replacement.binding.id);
    });
    await expect(runtime.commitBoundIndexWrite(first.binding.id, late)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(runtime.commitBoundIndexWrite(null, late)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(late).not.toHaveBeenCalled();
    expect([...rows]).toEqual([replacement.binding.id]);
  });

  async function bindingId() {
    return (await runtime.getBinding())!.binding.id;
  }

  it('persists binding ownership by stable local profile and keeps reads mutation-free', async () => {
    const selected = await selectVault();
    const before = await fs.promises.readFile(bindingFilePath, 'utf8');

    const loaded = await runtime.getBinding();
    const after = await fs.promises.readFile(bindingFilePath, 'utf8');

    expect(loaded?.binding).toMatchObject({
      id: selected.binding.id,
      knowledgeSpaceId: selected.binding.knowledgeSpaceId,
      localProfileId: PROFILE_ID,
      rootPath: await fs.promises.realpath(vault),
      displayName: 'My Vault',
      boundAt: NOW,
      detachedAt: null,
    });
    expect(loaded?.health).toMatchObject({
      bindingId: selected.binding.id,
      state: 'Available',
      observedAt: NOW,
    });
    expect(after).toBe(before);

    const persisted = JSON.parse(before) as Record<string, unknown>;
    expect(persisted['schemaVersion']).toBe(2);
    expect(persisted).not.toHaveProperty('identityId');
    expect(persisted).not.toHaveProperty('status');
  });

  it('keeps filesystem health as an observation instead of mutating the binding', async () => {
    await selectVault();
    const before = await fs.promises.readFile(bindingFilePath, 'utf8');
    await fs.promises.rm(vault, { recursive: true, force: true });

    const loaded = await runtime.getBinding();

    const commit = vi.fn(async () => {});
    await expect(runtime.commitBoundIndexWrite(loaded!.binding.id, commit)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(commit).not.toHaveBeenCalled();
    expect(loaded?.health).toMatchObject({
      state: 'Missing',
      detail: 'Selected Vault root is missing',
    });
    expect(await fs.promises.readFile(bindingFilePath, 'utf8')).toBe(before);
  });

  it('does not migrate schemaVersion 1 binding metadata during the destructive cutover', async () => {
    const legacy = JSON.stringify({
      schemaVersion: 1,
      id: 'legacy-local-vault',
      identityId: 'legacy-owner',
      rootPath: vault,
      displayName: 'Legacy Vault',
      status: 'Active',
      obsidianVaultId: null,
      lastScannedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await fs.promises.mkdir(path.dirname(bindingFilePath), { recursive: true });
    await fs.promises.writeFile(bindingFilePath, legacy, 'utf8');

    await expect(runtime.getBinding()).resolves.toBeNull();
    expect(await fs.promises.readFile(bindingFilePath, 'utf8')).toBe(legacy);
  });

  it('rejects a V2 binding file owned by another local profile', async () => {
    const selected = await selectVault();
    const foreignRuntime = new LocalVaultRuntime({
      bindingFilePath,
      writeLedgerFilePath: path.join(root, 'other', 'ledger.json'),
      localProfileId: 'p_other_profile',
      platform,
      now: () => NOW,
    });

    expect(selected.binding.localProfileId).toBe(PROFILE_ID);
    await expect(foreignRuntime.getBinding()).rejects.toMatchObject<
      Partial<LocalVaultRuntimeError>
    >({
      code: 'INTERNAL_ERROR',
    });
  });

  it('scans Markdown, parses frontmatter and links, and ignores private runtime directories', async () => {
    await selectVault();
    await fs.promises.mkdir(path.join(vault, 'Projects'), { recursive: true });
    await fs.promises.mkdir(path.join(vault, '.obsidian'), { recursive: true });
    await fs.promises.writeFile(
      path.join(vault, 'Projects', 'Roadmap.md'),
      [
        '---',
        'title: Product Roadmap',
        'tags:',
        '  - product',
        '  - planning',
        '---',
        '# Ignored heading',
        '',
        'See [[Architecture|system map]] and [[Decisions#ADR]].',
      ].join('\n'),
    );
    await fs.promises.writeFile(path.join(vault, '.obsidian', 'private.md'), '# Private');
    await fs.promises.writeFile(path.join(vault, 'plain.txt'), 'not a note');

    const scanned = await runtime.scanVault();

    expect(scanned.health.state).toBe('Available');
    expect(scanned.notes).toHaveLength(1);
    expect(scanned.notes[0]).toMatchObject({
      relativePath: 'Projects/Roadmap.md',
      title: 'Product Roadmap',
      tags: ['product', 'planning'],
      outgoingLinks: ['Architecture', 'Decisions'],
    });
  });

  it('classifies runtime-only Vaults as empty and repository files or attachments as non-empty', async () => {
    await selectVault();
    await fs.promises.mkdir(path.join(vault, '.memory-flow'), { recursive: true });
    await fs.promises.mkdir(path.join(vault, '.obsidian'), { recursive: true });
    await fs.promises.writeFile(
      path.join(vault, '.memory-flow', 'repository.json'),
      '{"schemaVersion":1}',
    );
    await fs.promises.writeFile(path.join(vault, '.obsidian', 'workspace.json'), '{}');
    await fs.promises.writeFile(path.join(vault, '.scratch.swp'), 'temporary');

    await expect(runtime.inspectSyncContent()).resolves.toBe('Empty');

    await fs.promises.writeFile(path.join(vault, 'README.md'), '# User knowledge');
    await expect(runtime.inspectSyncContent()).resolves.toBe('NonEmpty');

    await fs.promises.rm(path.join(vault, 'README.md'));
    await fs.promises.mkdir(path.join(vault, 'Attachments'));
    await fs.promises.writeFile(path.join(vault, 'Attachments', 'diagram.png'), 'image');
    await expect(runtime.inspectSyncContent()).resolves.toBe('NonEmpty');
  });

  it('rejects traversal and symlink escapes when reading notes', async () => {
    await selectVault();
    const outside = path.join(root, 'secret.md');
    await fs.promises.writeFile(outside, '# Secret');
    await fs.promises.symlink(outside, path.join(vault, 'escape.md'));

    await expect(runtime.readNote({ relativePath: '../secret.md' })).rejects.toMatchObject<
      Partial<LocalVaultRuntimeError>
    >({ code: 'VALIDATION_ERROR' });
    await expect(runtime.readNote({ relativePath: 'escape.md' })).rejects.toMatchObject<
      Partial<LocalVaultRuntimeError>
    >({ code: 'FORBIDDEN' });
  });

  it('searches content and opens the canonical note path in Obsidian', async () => {
    await selectVault();
    await fs.promises.mkdir(path.join(vault, 'Reference'), { recursive: true });
    const notePath = path.join(vault, 'Reference', 'Typescript.md');
    await fs.promises.writeFile(notePath, '# TypeScript\n\nStructural typing helps composition.');

    const search = await runtime.searchVault({ query: 'structural typing' });
    expect(search.results).toHaveLength(1);
    expect(search.results[0]?.note.relativePath).toBe('Reference/Typescript.md');
    expect(search.results[0]?.matches[0]).toMatchObject({ lineNumber: 3, startIndex: 0 });

    await runtime.openInObsidian({ relativePath: 'Reference/Typescript.md' });
    const uri = vi.mocked(platform.openExternal).mock.calls[0]?.[0] ?? '';
    expect(uri).toContain('obsidian://open?path=');
    expect(new URL(uri).searchParams.get('path')).toBe(await fs.promises.realpath(notePath));
  });

  it('does not retain historical note contents in the process-wide Markdown parser cache', async () => {
    await selectVault();
    const initialCacheKeys = Object.keys(Reflect.get(matter, 'cache'));
    for (let version = 0; version < 3; version++) {
      await fs.promises.writeFile(
        path.join(vault, 'Edited.md'),
        `---\ntitle: Revision ${version}\n---\n# Historical body ${version}`,
      );
      const note = await runtime.readNote({ relativePath: 'Edited.md' });
      expect(note.title).toBe(`Revision ${version}`);
    }
    await runtime.writeConfirmedNote({
      expectedBindingId: await bindingId(),
      relativePath: 'Confirmed.md',
      contentMarkdown: '# Confirmed body',
      knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(DOCUMENT_ID),
      proposalId: 'cache-proposal',
      proposalRevision: 1,
      requestId: 'cache-request',
    });
    await runtime.detachVault();

    expect(Object.keys(Reflect.get(matter, 'cache'))).toEqual(initialCacheKeys);
  });

  it('reads each note only once and loads its binding once for a search', async () => {
    await selectVault();
    await fs.promises.writeFile(path.join(vault, 'First.md'), '# First\nshared keyword');
    await fs.promises.writeFile(path.join(vault, 'Second.md'), '# Second\nshared keyword');
    const reads = vi.spyOn(fs.promises, 'readFile');

    const result = await runtime.searchVault({ query: 'shared keyword' });

    expect(result.results).toHaveLength(2);
    expect(reads.mock.calls.filter(([file]) => String(file).endsWith('.md'))).toHaveLength(2);
    expect(reads.mock.calls.filter(([file]) => String(file) === bindingFilePath)).toHaveLength(1);
  });

  it('rejects a search whose Vault changes while its file read is in flight', async () => {
    await selectVault();
    const otherVault = path.join(root, 'Other Vault');
    await fs.promises.mkdir(otherVault);
    const firstPath = path.join(vault, 'Same.md');
    await fs.promises.writeFile(firstPath, '# Title from A\nbody-a');
    await fs.promises.writeFile(path.join(otherVault, 'Same.md'), '# Title from B\nbody-b');
    const reading = deferred();
    const resume = deferred();
    const readFile = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const content = await readFile(...args);
      if (String(args[0]) === firstPath) {
        reading.resolve();
        await resume.promise;
      }
      return content;
    });
    const pending = runtime.searchVault({ query: 'body-b' }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    await reading.promise;
    vi.mocked(platform.selectDirectory).mockResolvedValueOnce(otherVault);
    await runtime.selectVault();
    resume.resolve();

    expect(await pending).toMatchObject({ error: { code: 'CONFLICT' } });
    expect((await runtime.searchVault({ query: 'body-b' })).results[0]?.note.title).toBe(
      'Title from B',
    );
  });

  it('ranks exact title matches ahead of body-only local Vault matches', async () => {
    await selectVault();
    await fs.promises.writeFile(
      path.join(vault, 'Security.md'),
      '# Security\n\nA comparison of 1Password password manager features.',
    );
    await fs.promises.writeFile(
      path.join(vault, '1Password.md'),
      '---\ntitle: 1Password\n---\n# 1Password\n\nA password manager.',
    );

    const search = await runtime.searchVault({ query: '1Password password', limit: 10 });

    expect(search.results.map((result) => result.note.relativePath)).toEqual([
      '1Password.md',
      'Security.md',
    ]);
  });

  it('reads valid memoflow_id markers without mutating unmanaged notes', async () => {
    await selectVault();
    await fs.promises.writeFile(path.join(vault, 'Unmanaged.md'), '# Unmanaged');
    await fs.promises.writeFile(
      path.join(vault, 'Managed.md'),
      `---\nmemoflow_id: ${DOCUMENT_ID}\n---\n# Managed`,
    );

    const unmanagedBefore = await fs.promises.readFile(path.join(vault, 'Unmanaged.md'), 'utf8');
    const unmanaged = await runtime.readNote({ relativePath: 'Unmanaged.md' });
    const managed = await runtime.readNote({ relativePath: 'Managed.md' });

    expect(unmanaged.knowledgeDocumentId).toBeNull();
    expect(managed.knowledgeDocumentId).toBe(DOCUMENT_ID);
    expect(await fs.promises.readFile(path.join(vault, 'Unmanaged.md'), 'utf8')).toBe(
      unmanagedBefore,
    );
  });

  it('fails closed on malformed memoflow_id markers without mutating the note', async () => {
    await selectVault();
    const notePath = path.join(vault, 'Malformed.md');
    const content = '---\nmemoflow_id: not-a-kdoc\n---\n# Malformed';
    await fs.promises.writeFile(notePath, content);

    await expect(runtime.readNote({ relativePath: 'Malformed.md' })).rejects.toMatchObject<
      Partial<LocalVaultRuntimeError>
    >({ code: 'CONFLICT' });
    await expect(fs.promises.readFile(notePath, 'utf8')).resolves.toBe(content);
    await expect(runtime.scanVault()).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({
      code: 'CONFLICT',
    });
  });

  it('rejects missing or duplicate stable identities before creating a local note', async () => {
    await selectVault();
    await fs.promises.writeFile(
      path.join(vault, 'Managed.md'),
      `---\nmemoflow_id: ${DOCUMENT_ID}\n---\n# Managed`,
    );

    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: await bindingId(),
        relativePath: 'Missing-id.md',
        contentMarkdown: '# Missing id',
        proposalId: 'proposal-missing-id',
        proposalRevision: 1,
        requestId: 'request-missing-id',
      } as never),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });

    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: await bindingId(),
        relativePath: 'Duplicate.md',
        knowledgeDocumentId: DOCUMENT_ID as never,
        contentMarkdown: '# Duplicate',
        proposalId: 'proposal-duplicate',
        proposalRevision: 1,
        requestId: 'request-duplicate',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    await expect(fs.promises.stat(path.join(vault, 'Duplicate.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('includes notes beyond the former 10,000-note cutoff in search and identity checks', async () => {
    await selectVault();
    for (let start = 0; start < 10_000; start += 64) {
      await Promise.all(
        Array.from({ length: Math.min(64, 10_000 - start) }, (_, offset) =>
          fs.promises.writeFile(
            path.join(vault, `note-${String(start + offset).padStart(5, '0')}.md`),
            '# Ordinary note',
          ),
        ),
      );
    }
    await fs.promises.writeFile(
      path.join(vault, 'zzzz-last.md'),
      `---\nmemoflow_id: ${DOCUMENT_ID}\n---\n# Beyond cutoff\nlastsentinelword`,
    );

    const search = await runtime.searchVault({ query: 'lastsentinelword' });
    expect(search.results.map((result) => result.note.relativePath)).toEqual(['zzzz-last.md']);
    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: await bindingId(),
        relativePath: 'duplicate.md',
        knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(DOCUMENT_ID),
        contentMarkdown: '# Duplicate',
        proposalId: 'large-vault-proposal',
        proposalRevision: 1,
        requestId: 'large-vault-request',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(fs.promises.stat(path.join(vault, 'duplicate.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }, 30_000);

  it('reuses unchanged content, observes edits and deletions, and isolates returned note objects', async () => {
    await selectVault();
    const firstPath = path.join(vault, 'First.md');
    await fs.promises.writeFile(firstPath, '---\ntags: [original]\n---\n# First\ncacheable body');
    await fs.promises.writeFile(path.join(vault, 'Second.md'), '# Second\ncacheable body');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const markdownReads = () =>
      readFile.mock.calls.filter(([file]) => String(file).endsWith('.md'));

    await runtime.searchVault({ query: 'cacheable' });
    expect(markdownReads()).toHaveLength(2);
    await runtime.searchVault({ query: 'body' });
    const note = await runtime.readNote({ relativePath: 'First.md' });
    note.tags.push('mutated');
    note.frontmatter['tags'] = ['mutated'];
    const scan = await runtime.scanVault();
    scan.notes[0]!.tags.push('mutated summary');
    expect((await runtime.readNote({ relativePath: 'First.md' })).tags).toEqual(['original']);
    expect(markdownReads()).toHaveLength(2);

    await fs.promises.writeFile(firstPath, '# Edited\nnew content');
    expect((await runtime.searchVault({ query: 'new content' })).results[0]?.note.title).toBe(
      'Edited',
    );
    expect(markdownReads()).toHaveLength(3);
    await fs.promises.rm(firstPath);
    expect((await runtime.searchVault({ query: 'Edited' })).results).toEqual([]);
    await expect(runtime.readNote({ relativePath: 'First.md' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('shares one in-flight catalog for concurrent workspace scans', async () => {
    await selectVault();
    await fs.promises.writeFile(path.join(vault, 'Shared.md'), '# Shared catalog');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const scans = await Promise.all(Array.from({ length: 12 }, () => runtime.scanVault()));

    expect(scans.every((scan) => scan.notes[0]?.title === 'Shared catalog')).toBe(true);
    expect(readFile.mock.calls.filter(([file]) => String(file).endsWith('.md'))).toHaveLength(1);
    expect(readFile.mock.calls.filter(([file]) => file === bindingFilePath)).toHaveLength(1);
    scans[0]!.notes[0]!.tags.push('caller mutation');
    expect(scans[1]!.notes[0]!.tags).toEqual([]);
  });

  it('resolves stable identities in one binding and refuses ambiguous or incomplete catalogs', async () => {
    await selectVault();
    const id = KnowledgeDocumentIdSchema.parse(DOCUMENT_ID);
    const body = `---\nmemoflow_id: ${id}\n---\n# Managed`;
    await fs.promises.writeFile(path.join(vault, 'Managed.md'), body);
    const readFile = vi.spyOn(fs.promises, 'readFile');
    const matches = await Promise.all(Array.from({ length: 12 }, () => runtime.findNoteById(id)));
    expect(
      matches.every((match) => match?.note.title === 'Managed' && match.binding.rootPath === vault),
    ).toBe(true);
    expect(readFile.mock.calls.filter(([file]) => file === bindingFilePath)).toHaveLength(1);

    await fs.promises.rename(path.join(vault, 'Managed.md'), path.join(vault, 'Moved.md'));
    expect((await runtime.findNoteById(id))?.note.relativePath).toBe('Moved.md');
    await fs.promises.writeFile(path.join(vault, 'Duplicate.md'), body);
    await expect(runtime.findNoteById(id)).rejects.toMatchObject({ code: 'CONFLICT' });
    await fs.promises.rm(path.join(vault, 'Duplicate.md'));
    await fs.promises.writeFile(path.join(vault, 'Too big.md'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await expect(
      runtime.findNoteById(KnowledgeDocumentIdSchema.parse(SECOND_DOCUMENT_ID)),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: await bindingId(),
        relativePath: 'Unknown.md',
        knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(SECOND_DOCUMENT_ID),
        contentMarkdown: '# Must not write with incomplete identity knowledge',
        proposalId: 'proposal-incomplete',
        proposalRevision: 1,
        requestId: 'request-incomplete',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(fs.promises.stat(path.join(vault, 'Unknown.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each(['cancel', 'dispose'] as const)(
    'stops a scan after %s without publishing or reading the entire Vault',
    async (action) => {
      await selectVault();
      for (let index = 0; index < 24; index++) {
        await fs.promises.writeFile(
          path.join(vault, `${String(index).padStart(2, '0')}.md`),
          '# Cancellable',
        );
      }
      const reading = deferred();
      const resume = deferred();
      const originalRead = fs.promises.readFile.bind(fs.promises);
      const readFile = vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
        const content = await originalRead(...args);
        if (String(args[0]).endsWith('00.md')) {
          reading.resolve();
          await resume.promise;
        }
        return content;
      });
      const controller = new AbortController();
      const pending = runtime
        .searchVault({ query: 'Cancellable' }, { signal: controller.signal })
        .catch((error: unknown) => error);
      await reading.promise;
      if (action === 'cancel') controller.abort();
      else await runtime.dispose();
      resume.resolve();

      expect(await pending).toMatchObject({ code: 'CONFLICT' });
      expect(
        readFile.mock.calls.filter(([file]) => String(file).endsWith('.md')).length,
      ).toBeLessThanOrEqual(8);
      if (action === 'dispose')
        await expect(runtime.getBinding()).rejects.toMatchObject({ code: 'CONFLICT' });
      else expect((await runtime.searchVault({ query: 'Cancellable' })).results).toHaveLength(24);
    },
  );

  it('evicts old content within its cache budget and releases the cache on detach', async () => {
    await selectVault();
    const body = 'x'.repeat(1024 * 1024);
    const readFile = vi.spyOn(fs.promises, 'readFile');
    for (let index = 0; index < 70; index++) {
      const relativePath = `Large-${index}.md`;
      await fs.promises.writeFile(path.join(vault, relativePath), `# Large ${index}\n${body}`);
      await runtime.readNote({ relativePath });
    }
    const markdownReads = () =>
      readFile.mock.calls.filter(([file]) => String(file).endsWith('.md')).length;
    expect(markdownReads()).toBe(70);
    await runtime.readNote({ relativePath: 'Large-69.md' });
    expect(markdownReads()).toBe(70);
    await runtime.readNote({ relativePath: 'Large-0.md' });
    expect(markdownReads()).toBe(71);
    await runtime.detachVault();
    await selectVault();
    await runtime.readNote({ relativePath: 'Large-69.md' });
    expect(markdownReads()).toBe(72);
  }, 30_000);

  it.each([
    { body: '前缀 ﬃ 研究', query: '研究', match: '研究' },
    { body: '前缀 e\u0301 研究', query: 'é', match: 'e\u0301' },
    { body: '全角 ＡＢＣ 与中文', query: 'abc', match: 'ＡＢＣ' },
    { body: `${'x'.repeat(600)} 目标`, query: '目标', match: '目标' },
  ])(
    'returns offsets into the original displayed text for $query',
    async ({ body, query, match }) => {
      await selectVault();
      await fs.promises.writeFile(path.join(vault, 'Unicode.md'), `# Unicode\n${body}`);
      const result = await runtime.searchVault({ query });
      const hit = result.results[0]?.matches[0];
      expect(hit).toBeDefined();
      expect(hit!.lineContent.slice(hit!.startIndex, hit!.endIndex)).toBe(match);
      expect(hit!.lineContent.length).toBeLessThanOrEqual(500);
    },
  );

  it('serializes concurrent writes so a stable identity cannot be created at two paths', async () => {
    await selectVault();
    const expectedBindingId = await bindingId();
    const requests = ['First.md', 'Second.md'].map((relativePath) => ({
      expectedBindingId,
      relativePath,
      knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(DOCUMENT_ID),
      contentMarkdown: '# Concurrent write',
      proposalId: relativePath,
      proposalRevision: 1,
      requestId: relativePath,
    }));
    const results = await Promise.allSettled(
      requests.map((request) => runtime.writeConfirmedNote(request)),
    );

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'CONFLICT' },
    });
    expect((await runtime.scanVault()).notes).toHaveLength(1);
  });

  it('writes an explicitly confirmed proposal once and replays the same request idempotently', async () => {
    await selectVault();
    const request = {
      expectedBindingId: await bindingId(),
      relativePath: 'Agent/Approved note.md',
      contentMarkdown: '# Approved note\n\nUser reviewed this body.',
      knowledgeDocumentId: DOCUMENT_ID as never,
      proposalId: 'proposal-1',
      proposalRevision: 2,
      requestId: 'request-1',
    };

    const created = await runtime.writeConfirmedNote(request);
    const replayed = await runtime.writeConfirmedNote(request);

    expect(created.created).toBe(true);
    expect(replayed.created).toBe(false);
    expect(replayed.note.relativePath).toBe('Agent/Approved note.md');
    const written = await fs.promises.readFile(
      path.join(vault, 'Agent', 'Approved note.md'),
      'utf8',
    );
    expect(written).toContain(`memoflow_id: ${DOCUMENT_ID}`);
    expect(written).toContain('# Approved note\n\nUser reviewed this body.');
    expect(created.note.knowledgeDocumentId).toBe(DOCUMENT_ID);
    expect(replayed.note.knowledgeDocumentId).toBe(DOCUMENT_ID);
    expect(await runtime.listRecentWrites()).toEqual([
      {
        documentId: DOCUMENT_ID,
        title: 'Approved note',
        relativePath: 'Agent/Approved note.md',
        createdAt: NOW,
      },
    ]);
    await expect(
      runtime.writeConfirmedNote({ ...request, proposalRevision: 3 }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
  });

  it('refuses overwrite and write paths containing symlinked directories', async () => {
    await selectVault();
    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: 'other-vault',
        relativePath: 'Wrong.md',
        knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(DOCUMENT_ID),
        contentMarkdown: '# Wrong destination',
        proposalId: 'wrong',
        proposalRevision: 1,
        requestId: 'wrong',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(fs.existsSync(path.join(vault, 'Wrong.md'))).toBe(false);
    await fs.promises.writeFile(path.join(vault, 'Existing.md'), '# Existing');
    const outsideDirectory = path.join(root, 'outside');
    await fs.promises.mkdir(outsideDirectory);
    await fs.promises.symlink(outsideDirectory, path.join(vault, 'Linked'));

    const baseRequest = {
      expectedBindingId: await bindingId(),
      contentMarkdown: '# New',
      knowledgeDocumentId: SECOND_DOCUMENT_ID as never,
      proposalId: 'proposal-2',
      proposalRevision: 1,
    };
    await expect(
      runtime.writeConfirmedNote({
        ...baseRequest,
        relativePath: 'Existing.md',
        requestId: 'existing-request',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    await expect(
      runtime.writeConfirmedNote({
        ...baseRequest,
        relativePath: 'Linked/Escape.md',
        requestId: 'symlink-request',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'FORBIDDEN' });
    await expect(fs.promises.stat(path.join(outsideDirectory, 'Escape.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('writes directly, fences stale overwrites, and replays one request idempotently', async () => {
    await selectVault();
    const request = {
      operation: 'create' as const,
      expectedBindingId: await bindingId(),
      relativePath: 'Agent/Direct note.md',
      contentMarkdown: '# Direct note\n\nversion one',
      requestId: 'direct-1',
    };

    const created = await runtime.writeNote(request);
    const replayed = await runtime.writeNote(request);
    const documentId = created.note.knowledgeDocumentId!;

    expect(created.created).toBe(true);
    expect(replayed.created).toBe(false);
    expect(documentId).toMatch(/^kdoc_/);
    expect(created.note.contentMarkdown).toContain('version one');
    expect(created.note.contentHash).toBe(
      createHash('sha256')
        .update(await fs.promises.readFile(path.join(vault, request.relativePath), 'utf8'))
        .digest('hex'),
    );

    await expect(
      runtime.writeNote({ ...request, requestId: 'direct-2', contentMarkdown: '# v2' }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    await expect(
      runtime.writeNote({
        operation: 'update',
        expectedBindingId: await bindingId(),
        relativePath: request.relativePath,
        contentMarkdown: '# v2',
        requestId: 'direct-3',
        expectedContentHash: '0'.repeat(64),
        expectedDocumentId: documentId,
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    await expect(
      runtime.writeNote({
        ...request,
        requestId: 'direct-1',
        contentMarkdown: '# different content',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });

    // The receipt hash covers the persisted bytes, so it chains directly into
    // the next update without a re-read.
    const updated = await runtime.writeNote({
      operation: 'update',
      expectedBindingId: await bindingId(),
      relativePath: request.relativePath,
      contentMarkdown: '# Direct note\n\nversion two',
      requestId: 'direct-4',
      expectedContentHash: created.note.contentHash,
      expectedDocumentId: documentId,
    });
    expect(updated.created).toBe(false);
    expect(updated.note.contentMarkdown).toContain('version two');
    expect(updated.note.knowledgeDocumentId).toBe(documentId);
    expect(updated.note.contentHash).not.toBe(created.note.contentHash);
    expect(await fs.promises.readdir(path.join(vault, 'Agent'))).toEqual(['Direct note.md']);
  });

  it('refuses direct writes that escape the Vault, cross bindings, or target symlinks', async () => {
    await selectVault();
    const base = {
      operation: 'create' as const,
      expectedBindingId: await bindingId(),
      contentMarkdown: '# Escape attempt',
    };
    await expect(
      runtime.writeNote({ ...base, relativePath: '../escape.md', requestId: 'escape-1' }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
    await expect(
      runtime.writeNote({
        ...base,
        relativePath: '/absolute.md',
        requestId: 'escape-2',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
    await expect(
      runtime.writeNote({
        ...base,
        expectedBindingId: 'other-vault',
        relativePath: 'Safe.md',
        requestId: 'escape-3',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });

    const outsideFile = path.join(root, 'outside.md');
    await fs.promises.writeFile(outsideFile, '# Outside');
    await fs.promises.symlink(outsideFile, path.join(vault, 'Linked.md'));
    await expect(
      runtime.writeNote({
        ...base,
        relativePath: 'Linked.md',
        requestId: 'escape-4',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'FORBIDDEN' });
    expect(await fs.promises.readFile(outsideFile, 'utf8')).toBe('# Outside');

    const first = await runtime.writeNote({
      ...base,
      relativePath: 'Agent/First.md',
      contentMarkdown: '# First',
      requestId: 'identity-1',
    });
    // A create body cannot import an identity, even a valid one copied from
    // another managed note.
    await expect(
      runtime.writeNote({
        ...base,
        relativePath: 'Agent/Second.md',
        contentMarkdown: `---\nmemoflow_id: ${first.note.knowledgeDocumentId}\n---\n# Second`,
        requestId: 'identity-2',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    await expect(fs.promises.stat(path.join(vault, 'Agent/Second.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('assigns a whole-Vault-unique identity when an ordinary note is managed on update', async () => {
    await selectVault();
    await runtime.writeNote({
      operation: 'create',
      expectedBindingId: await bindingId(),
      relativePath: 'Agent/Managed.md',
      contentMarkdown: '# Managed',
      requestId: 'managed-create',
    });
    await fs.promises.writeFile(path.join(vault, 'Ordinary.md'), '# Ordinary\n\nUnmanaged body');
    const ordinary = await runtime.readNote({ relativePath: 'Ordinary.md' });
    expect(ordinary.knowledgeDocumentId).toBeNull();

    const updated = await runtime.writeNote({
      operation: 'update',
      expectedBindingId: await bindingId(),
      relativePath: 'Ordinary.md',
      contentMarkdown: '# Ordinary\n\nManaged now',
      requestId: 'ordinary-update',
      expectedContentHash: ordinary.contentHash,
      expectedDocumentId: null,
    });

    expect(updated.created).toBe(false);
    expect(updated.note.knowledgeDocumentId).toMatch(/^kdoc_/);
    const persisted = await fs.promises.readFile(path.join(vault, 'Ordinary.md'), 'utf8');
    expect(persisted).toContain(`memoflow_id: ${updated.note.knowledgeDocumentId}`);
    expect(persisted).toContain('Managed now');
    expect((await runtime.findNoteById(updated.note.knowledgeDocumentId!))?.note.relativePath).toBe(
      'Ordinary.md',
    );
  });

  it('rejects a body-imported duplicate identity and keeps the original reference resolvable', async () => {
    await selectVault();
    const managed = await runtime.writeNote({
      operation: 'create',
      expectedBindingId: await bindingId(),
      relativePath: 'Agent/Managed.md',
      contentMarkdown: '# Managed original',
      requestId: 'duplicate-source',
    });
    await fs.promises.writeFile(path.join(vault, 'Ordinary.md'), '# Ordinary\n');
    const ordinary = await runtime.readNote({ relativePath: 'Ordinary.md' });

    await expect(
      runtime.writeNote({
        operation: 'update',
        expectedBindingId: await bindingId(),
        relativePath: 'Ordinary.md',
        contentMarkdown: `---\nmemoflow_id: ${managed.note.knowledgeDocumentId}\n---\n# Hijack`,
        requestId: 'duplicate-hijack',
        expectedContentHash: ordinary.contentHash,
        expectedDocumentId: null,
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });

    expect(await fs.promises.readFile(path.join(vault, 'Ordinary.md'), 'utf8')).toBe(
      '# Ordinary\n',
    );
    expect((await runtime.findNoteById(managed.note.knowledgeDocumentId!))?.note.relativePath).toBe(
      'Agent/Managed.md',
    );
  });

  it('rejects a same-path, same-hash update after the Vault binding changes', async () => {
    const first = await selectVault();
    const created = await runtime.writeNote({
      operation: 'create',
      expectedBindingId: first.binding.id,
      relativePath: 'Shared.md',
      contentMarkdown: '# Shared\n\noriginal',
      requestId: 'binding-create',
    });
    const otherVault = path.join(root, 'Other Vault');
    await fs.promises.mkdir(otherVault);
    await fs.promises.writeFile(path.join(otherVault, 'Shared.md'), created.note.contentMarkdown);
    vi.mocked(platform.selectDirectory).mockResolvedValueOnce(otherVault);
    await runtime.selectVault();

    await expect(
      runtime.writeNote({
        operation: 'update',
        expectedBindingId: first.binding.id,
        relativePath: 'Shared.md',
        contentMarkdown: '# Shared\n\nchanged',
        requestId: 'binding-update',
        expectedContentHash: created.note.contentHash,
        expectedDocumentId: created.note.knowledgeDocumentId!,
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });

    expect(await fs.promises.readFile(path.join(otherVault, 'Shared.md'), 'utf8')).toBe(
      created.note.contentMarkdown,
    );
  });

  it('detaches without deleting user files and no longer exposes the binding as active', async () => {
    await selectVault();
    await fs.promises.writeFile(path.join(vault, 'Keep.md'), '# Keep');

    await runtime.detachVault();

    await expect(runtime.getBinding()).resolves.toBeNull();
    expect(await fs.promises.readFile(path.join(vault, 'Keep.md'), 'utf8')).toBe('# Keep');
    const persisted = JSON.parse(await fs.promises.readFile(bindingFilePath, 'utf8')) as {
      binding: { detachedAt: number | null };
    };
    expect(persisted.binding.detachedAt).toBe(NOW);
  });
});

describe('LocalVaultRuntime note collection and stable identity', () => {
  let root: string;
  let vault: string;
  let settingsFilePath: string;
  let platform: LocalVaultPlatform;
  let runtime: LocalVaultRuntime;

  const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

  const DOC_WITH_FRONTMATTER =
    '---\ntitle: Plain Note\ntags: [alpha]\n---\n\n# Body\n\nKeep every byte.\n';

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'memoflow-collection-'));
    vault = path.join(root, 'Vault');
    await fs.promises.mkdir(vault, { recursive: true });
    settingsFilePath = path.join(root, 'profile', 'local-vault-note-collection.json');
    platform = {
      selectDirectory: vi.fn(async () => vault),
      openExternal: vi.fn(async () => undefined),
    };
    runtime = new LocalVaultRuntime({
      bindingFilePath: path.join(root, 'profile', 'local-vault-binding.json'),
      writeLedgerFilePath: path.join(root, 'profile', 'local-vault-write-ledger.json'),
      noteCollectionSettingsFilePath: settingsFilePath,
      localProfileId: PROFILE_ID,
      platform,
      now: () => NOW,
    });
    await runtime.selectVault();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  async function writeNote(relativePath: string, content: string) {
    const absolutePath = path.join(vault, relativePath);
    await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.promises.writeFile(absolutePath, content, 'utf8');
  }

  it('lists marker-less notes with documentId null and never writes to the Vault', async () => {
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);
    const before = await fs.promises.readFile(path.join(vault, 'notes/Plain.md'), 'utf8');
    const directoryBefore = await fs.promises.readdir(vault);

    const result = await runtime.listKnowledgeNotes();

    expect(result.complete).toBe(true);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      sourceKind: 'LocalVault',
      relativePath: 'notes/Plain.md',
      documentId: null,
      title: 'Plain Note',
      contentHash: sha256(before),
    });
    expect(await fs.promises.readFile(path.join(vault, 'notes/Plain.md'), 'utf8')).toBe(before);
    expect(await fs.promises.readdir(vault)).toEqual(directoryBefore);
    expect(fs.existsSync(settingsFilePath)).toBe(false);
  });

  it('filters and paginates the collection before returning items', async () => {
    await writeNote('notes/Alpha.md', '# Alpha');
    await writeNote('notes/Beta.md', '# Beta');
    await writeNote('blogs/Gamma.md', '# Gamma');

    const first = await runtime.listKnowledgeNotes({ limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.cursor).toBeTruthy();
    const second = await runtime.listKnowledgeNotes({ limit: 2, cursor: first.cursor });
    expect(second.items).toHaveLength(1);
    expect(second.cursor).toBeUndefined();

    const filtered = await runtime.listKnowledgeNotes({ query: 'beta' });
    expect(filtered.items.map((item) => item.relativePath)).toEqual(['notes/Beta.md']);
    await expect(runtime.listKnowledgeNotes({ cursor: 'not-a-cursor' })).rejects.toMatchObject<
      Partial<LocalVaultRuntimeError>
    >({ code: 'VALIDATION_ERROR' });
  });

  it('pages through one immutable snapshot despite external edits between pages', async () => {
    await writeNote('notes/Alpha.md', '# Alpha');
    await writeNote('notes/Beta.md', '# Beta');
    await writeNote('notes/Gamma.md', '# Gamma');

    const first = await runtime.listKnowledgeNotes({ limit: 2 });
    // External edit + new note after page one must not shift page two.
    await writeNote('notes/Alpha.md', '# Alpha edited externally');
    await writeNote('notes/Delta.md', '# Delta');
    const second = await runtime.listKnowledgeNotes({ limit: 2, cursor: first.cursor });

    const seen = [...first.items, ...second.items].map((item) => item.relativePath);
    expect(seen.sort()).toEqual(['notes/Alpha.md', 'notes/Beta.md', 'notes/Gamma.md']);
    expect(second.cursor).toBeUndefined();

    // A fresh load rescans and invalidates the previous snapshot cursor.
    const staleCursor = first.cursor;
    await runtime.listKnowledgeNotes({ limit: 2 });
    await expect(
      runtime.listKnowledgeNotes({ limit: 2, cursor: staleCursor }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
    // The fresh load sees the external changes.
    const fresh = await runtime.listKnowledgeNotes({ limit: 10 });
    expect(fresh.items.map((item) => item.relativePath).sort()).toEqual([
      'notes/Alpha.md',
      'notes/Beta.md',
      'notes/Delta.md',
      'notes/Gamma.md',
    ]);
  });

  // `?`, `:`, `|` and `"` are legal note-name characters on macOS/Linux, the
  // platforms Obsidian vaults are enumerated from here. Windows cannot create
  // such files, so the fixture is skipped there.
  it.skipIf(process.platform === 'win32')(
    'enumerates every readable Markdown note in a large Vault with mixed frontmatter',
    async () => {
      const variants = [
        '---\ntitle: "Interview notes: part 2"\naliases: [part-two]\n---\n\nBlog body.\n',
        '---\ntitle: Multi-line aliases\naliases:\n  - First alias\n  - Second alias\n---\n\nBlog body.\n',
        '---\ntitle: 中文标题\ntags: [思考, 笔记]\n---\n\n正文。\n',
        '---\ntitle: Draft post\ndraft: true\ndate: 2024-01-02\n---\n\nBlog body.\n',
        '# Heading only\n\nNo frontmatter, with [[a link]].\n',
        '---\r\ntitle: CRLF frontmatter\r\n---\r\n\r\nBlog body.\r\n',
        '\uFEFF---\ntitle: BOM frontmatter\n---\n\nBlog body.\n',
        '---\ntitle: Emoji post ✨\ntags: "one, two"\n---\n\nBlog body.\n',
        '---\ntitle: Nested metadata\nmemoflow:\n  source: import\n  reviewed: false\n---\n\nBlog body.\n',
        '---\n---\n\nEmpty frontmatter.\n',
      ];
      const names = [
        (index: number) => `blogs/Post ${index}.md`,
        (index: number) => `blogs/What is it ${index}?.md`,
        (index: number) => `blogs/10:30 standup ${index}.md`,
        (index: number) => `blogs/A | B ${index}.md`,
        (index: number) => `blogs/Quote "x" ${index}.md`,
      ];
      for (let index = 0; index < 49; index += 1) {
        await writeNote(names[index % names.length]!(index), variants[index % variants.length]!);
      }
      for (let index = 0; index < 320; index += 1) {
        await writeNote(`notes/Note ${index}.md`, `# Note ${index}`);
      }

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await runtime.listKnowledgeNotes({
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...page.items.map((item) => item.relativePath));
        cursor = page.cursor;
        pages += 1;
      } while (cursor && pages < 10);

      expect(seen).toHaveLength(369);
      expect(seen.filter((relativePath) => relativePath.startsWith('blogs/'))).toHaveLength(49);
      // The fixture name is not rejected on read: the same path the UI shows is openable.
      await expect(
        runtime.readNote({ relativePath: 'blogs/What is it 1?.md' }),
      ).resolves.toMatchObject({ relativePath: 'blogs/What is it 1?.md' });

      // A genuinely unreadable note is counted and must never look complete.
      await writeNote('blogs/Oversize.md', 'x'.repeat(2 * 1024 * 1024 + 1));
      const withSkipped = await runtime.listKnowledgeNotes({ limit: 500 });
      expect(withSkipped.complete).toBe(false);
      expect(withSkipped.skippedCount).toBe(1);
      expect(withSkipped.items).toHaveLength(369);
    },
  );

  it('honours included folders and always applies built-in directory exclusions', async () => {
    await writeNote('notes/Alpha.md', '# Alpha');
    await writeNote('blogs/Beta.md', '# Beta');
    await writeNote('misc/Gamma.md', '# Gamma');
    await writeNote('drafts/Delta.md', '# Delta');

    const narrowed = await runtime.updateNoteCollectionSettings({
      settings: { includedFolders: ['notes'], excludedDirectoryNames: ['drafts'] },
    });
    expect(narrowed.includedFolders).toEqual(['notes']);
    // Directory exclusion is system policy: user-supplied names are ignored.
    expect(narrowed.excludedDirectoryNames).toEqual([
      '.git',
      '.obsidian',
      '.trash',
      '.Trash',
      'node_modules',
    ]);
    expect((await runtime.listKnowledgeNotes()).items.map((item) => item.relativePath)).toEqual([
      'notes/Alpha.md',
    ]);

    const withoutHard = await runtime.updateNoteCollectionSettings({
      settings: { includedFolders: ['.'], excludedDirectoryNames: [] },
    });
    expect(withoutHard.excludedDirectoryNames).toEqual([
      '.git',
      '.obsidian',
      '.trash',
      '.Trash',
      'node_modules',
    ]);
    expect(fs.existsSync(path.join(vault, 'local-vault-note-collection.json'))).toBe(false);
    expect(
      JSON.parse(await fs.promises.readFile(settingsFilePath, 'utf8')) as Record<string, unknown>,
    ).toMatchObject({ version: 1 });

    const reset = await runtime.resetNoteCollectionSettings();
    expect(reset).toMatchObject({ includedFolders: ['.'] });
    expect(reset.excludedDirectoryNames).toEqual([
      '.git',
      '.obsidian',
      '.trash',
      '.Trash',
      'node_modules',
    ]);
  });

  it('scopes search, index snapshots, identity reads and picker previews to the same collection', async () => {
    await writeNote('outside/Hidden.md', `---\nmemoflow_id: ${DOCUMENT_ID}\n---\nshared text`);
    await writeNote(
      'notes/Inside.md',
      `---\nmemoflow_id: ${SECOND_DOCUMENT_ID}\naliases: [specialalias]\n---\nshared text`,
    );
    await writeNote('notes/Ordinary.md', 'shared text');
    await runtime.updateNoteCollectionSettings({
      settings: { includedFolders: ['notes'], excludedDirectoryNames: [] },
    });
    const visible = ['notes/Inside.md', 'notes/Ordinary.md'];
    const commit = vi.fn(async () => {});
    const bindingId = (await runtime.getBinding())!.binding.id;
    await expect(
      runtime.commitBoundIndexWrite(bindingId, commit, 'outside/Hidden.md'),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(commit).not.toHaveBeenCalled();
    await runtime.commitBoundIndexWrite(bindingId, commit, 'notes/Inside.md');
    expect(commit).toHaveBeenCalledTimes(1);
    expect(
      (await runtime.searchVault({ query: 'shared text' })).results
        .map((entry) => entry.note.relativePath)
        .sort(),
    ).toEqual(visible);
    expect(
      (await runtime.scanVault({ requireComplete: true })).notes
        .map((note) => note.relativePath)
        .sort(),
    ).toEqual(visible);
    expect(await runtime.findNoteById(KnowledgeDocumentIdSchema.parse(DOCUMENT_ID))).toBeNull();
    await expect(runtime.readNote({ relativePath: 'outside/Hidden.md' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const page = await runtime.listKnowledgeNotes({ limit: 1 });
    const preview = await runtime.listKnowledgeNotes({ preview: true, stableOnly: true, limit: 1 });
    expect(preview.items.map((item) => item.documentId)).toEqual([SECOND_DOCUMENT_ID]);
    expect(
      (await runtime.listKnowledgeNotes({ query: 'specialalias', preview: true })).items,
    ).toEqual(preview.items);
    expect(
      (await runtime.listKnowledgeNotes({ cursor: page.cursor, limit: 1 })).items,
    ).toHaveLength(1);
    expect(await runtime.listVaultFolders()).toEqual(['.', 'notes', 'outside']);
    await runtime.resetNoteCollectionSettings();
    expect((await runtime.scanVault()).notes).toHaveLength(3);
  });

  it('skips built-in directories while enumerating the Vault', async () => {
    await writeNote('notes/Alpha.md', '# Alpha');
    await writeNote('notes/drafts/Inside.md', '# Inside');
    await writeNote('node_modules/pkg/readme.md', '# Package');
    await writeNote('.obsidian/plugins/note.md', '# Plugin');
    await runtime.updateNoteCollectionSettings({
      settings: { includedFolders: ['notes'], excludedDirectoryNames: ['drafts'] },
    });

    const paths = (await runtime.listKnowledgeNotes()).items.map((item) => item.relativePath);
    expect([...paths].sort()).toEqual(['notes/Alpha.md', 'notes/drafts/Inside.md']);
    expect(paths.some((relativePath) => relativePath.startsWith('node_modules/'))).toBe(false);
    const scanned = await runtime.scanVault();
    expect(scanned.notes.map((note) => note.relativePath)).not.toContain(
      'node_modules/pkg/readme.md',
    );
    expect(scanned.notes.map((note) => note.relativePath)).not.toContain(
      '.obsidian/plugins/note.md',
    );
  });

  it('writes only the marker line and preserves every other byte', async () => {
    const filePath = path.join(vault, 'notes/Plain.md');
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);
    const beforeBytes = await fs.promises.readFile(filePath);

    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId: (await runtime.getBinding())!.binding.id,
      relativePath: 'notes/Plain.md',
      expectedContentHash: sha256(beforeBytes.toString('utf8')),
    });

    expect(identity.created).toBe(true);
    expect(identity.documentId).toMatch(/^kdoc_/);
    const afterBytes = await fs.promises.readFile(filePath);
    const expected = Buffer.from(
      DOC_WITH_FRONTMATTER.replace('---\n', `---\nmemoflow_id: ${identity.documentId}\n`),
      'utf8',
    );
    expect(afterBytes.equals(expected)).toBe(true);
    expect(afterBytes.length - beforeBytes.length).toBe(
      `memoflow_id: ${identity.documentId}\n`.length,
    );
    expect(identity.contentHash).toBe(sha256(afterBytes.toString('utf8')));

    const repeated = await runtime.ensureStableDocumentIdentity({
      bindingId: identity.bindingId,
      relativePath: 'notes/Plain.md',
      expectedContentHash: identity.contentHash,
    });
    expect(repeated).toMatchObject({ documentId: identity.documentId, created: false });
  });

  it('reuses the winner id for concurrent identity writes and survives a rename', async () => {
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);
    const original = await fs.promises.readFile(path.join(vault, 'notes/Plain.md'), 'utf8');
    const bindingId = (await runtime.getBinding())!.binding.id;

    const [first, second] = await Promise.all([
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/Plain.md',
        expectedContentHash: sha256(original),
      }),
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/Plain.md',
        expectedContentHash: sha256(original),
      }),
    ]);
    expect(first.documentId).toBe(second.documentId);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    const patched = await fs.promises.readFile(path.join(vault, 'notes/Plain.md'), 'utf8');
    expect(patched.match(/memoflow_id:/g)).toHaveLength(1);

    await fs.promises.mkdir(path.join(vault, 'moved'));
    await fs.promises.rename(
      path.join(vault, 'notes/Plain.md'),
      path.join(vault, 'moved/Plain.md'),
    );
    const moved = await runtime.ensureStableDocumentIdentity({
      bindingId,
      relativePath: 'moved/Plain.md',
      expectedContentHash: sha256(patched),
    });
    expect(moved).toMatchObject({ documentId: first.documentId, created: false });
  });

  it('keeps an Obsidian save that lands after the verified read and before the marker write', async () => {
    const notePath = path.join(vault, 'notes/Plain.md');
    const externalSave =
      '---\ntitle: Plain Note\ntags: [alpha]\n---\n\n# Body\n\nObsidian saved this while binding.\n';
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);
    const bindingId = (await runtime.getBinding())!.binding.id;

    // The Vault scan reads the note first; the second read is the verified read
    // whose bytes the marker write is fenced on. An editor save landing there is
    // exactly the window that used to be overwritten by the marker patch.
    const originalRead = fs.promises.readFile.bind(fs.promises);
    let targetReads = 0;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const content = await originalRead(...args);
      if (String(args[0]) === notePath) {
        targetReads += 1;
        if (targetReads === 2) await fs.promises.writeFile(notePath, externalSave, 'utf8');
      }
      return content;
    });

    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId,
      relativePath: 'notes/Plain.md',
      expectedContentHash: sha256(DOC_WITH_FRONTMATTER),
    });

    const after = await fs.promises.readFile(notePath, 'utf8');
    expect(after).toBe(`---\nmemoflow_id: ${identity.documentId}\n${externalSave.slice(4)}`);
    expect(removeIdentityMarker(after)).toBe(externalSave);
    expect(identity).toMatchObject({ created: true, contentHash: sha256(after) });
  });

  it('refuses an AI note update when Obsidian saves after the verified read', async () => {
    const notePath = path.join(vault, 'notes/Plain.md');
    const externalSave = '# Body\n\nObsidian saved this while the AI edited.\n';
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);

    const originalRead = fs.promises.readFile.bind(fs.promises);
    let targetReads = 0;
    vi.spyOn(fs.promises, 'readFile').mockImplementation(async (...args) => {
      const content = await originalRead(...args);
      if (String(args[0]) === notePath) {
        targetReads += 1;
        if (targetReads === 1) await fs.promises.writeFile(notePath, externalSave, 'utf8');
      }
      return content;
    });

    await expect(
      runtime.writeNote({
        operation: 'update',
        expectedBindingId: (await runtime.getBinding())!.binding.id,
        relativePath: 'notes/Plain.md',
        contentMarkdown: '# AI rewrite\n',
        expectedContentHash: sha256(DOC_WITH_FRONTMATTER),
        expectedDocumentId: null,
        requestId: 'ai-race-update',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
    expect(await fs.promises.readFile(notePath, 'utf8')).toBe(externalSave);
  });

  it('adds a frontmatter block only when the note has none, keeping the body intact', async () => {
    await writeNote('notes/Raw.md', '# Raw body\n\nLine two\n');
    const bindingId = (await runtime.getBinding())!.binding.id;
    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId,
      relativePath: 'notes/Raw.md',
      expectedContentHash: sha256('# Raw body\n\nLine two\n'),
    });
    const after = await fs.promises.readFile(path.join(vault, 'notes/Raw.md'), 'utf8');
    expect(after).toBe(`---\nmemoflow_id: ${identity.documentId}\n---\n\n# Raw body\n\nLine two\n`);
  });

  it('preserves CRLF line endings and a BOM', async () => {
    const raw = '\uFEFF---\r\ntitle: Windows\r\n---\r\n\r\nBody\r\n';
    await writeNote('notes/Windows.md', raw);
    const bindingId = (await runtime.getBinding())!.binding.id;
    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId,
      relativePath: 'notes/Windows.md',
      expectedContentHash: sha256(raw),
    });
    const after = await fs.promises.readFile(path.join(vault, 'notes/Windows.md'), 'utf8');
    expect(after).toBe(
      `\uFEFF---\r\nmemoflow_id: ${identity.documentId}\r\ntitle: Windows\r\n---\r\n\r\nBody\r\n`,
    );
    expect(removeIdentityMarker(after)).toBe(raw);
  });

  it('refuses stale hashes, read-only files, links, invalid and duplicate ids', async () => {
    const bindingId = (await runtime.getBinding())!.binding.id;
    await writeNote('notes/Plain.md', DOC_WITH_FRONTMATTER);
    const stale = await runtime
      .ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/Plain.md',
        expectedContentHash: 'f'.repeat(64),
      })
      .catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: 'CONFLICT' });
    expect(await fs.promises.readFile(path.join(vault, 'notes/Plain.md'), 'utf8')).toBe(
      DOC_WITH_FRONTMATTER,
    );

    await writeNote('notes/ReadOnly.md', '# Read only');
    await fs.promises.chmod(path.join(vault, 'notes/ReadOnly.md'), 0o444);
    await expect(
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/ReadOnly.md',
        expectedContentHash: sha256('# Read only'),
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'FORBIDDEN' });

    const outside = path.join(root, 'outside.md');
    await fs.promises.writeFile(outside, '# Outside', 'utf8');
    await fs.promises.symlink(outside, path.join(vault, 'notes/Link.md'));
    await expect(
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/Link.md',
        expectedContentHash: sha256('# Outside'),
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'FORBIDDEN' });

    await writeNote('notes/Broken.md', '---\nmemoflow_id: not-an-id\n---\n\n# Broken\n');
    await expect(
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/Broken.md',
        expectedContentHash: sha256('---\nmemoflow_id: not-an-id\n---\n\n# Broken\n'),
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });

    await writeNote('notes/One.md', `---\nmemoflow_id: ${SECOND_DOCUMENT_ID}\n---\n\n# One\n`);
    await writeNote('notes/Two.md', `---\nmemoflow_id: ${SECOND_DOCUMENT_ID}\n---\n\n# Two\n`);
    await expect(
      runtime.ensureStableDocumentIdentity({
        bindingId,
        relativePath: 'notes/One.md',
        expectedContentHash: sha256(`---\nmemoflow_id: ${SECOND_DOCUMENT_ID}\n---\n\n# One\n`),
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'CONFLICT' });
  });

  it('prepends a complete block instead of extending a leading horizontal rule', async () => {
    const raw = '---\n\n# Rule\n\nBody after the rule.\n';
    await writeNote('notes/Rule.md', raw);

    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId: (await runtime.getBinding())!.binding.id,
      relativePath: 'notes/Rule.md',
      expectedContentHash: sha256(raw),
    });

    const after = await fs.promises.readFile(path.join(vault, 'notes/Rule.md'), 'utf8');
    expect(after).toBe(`---\nmemoflow_id: ${identity.documentId}\n---\n\n${raw}`);
    const parsed = matter(after);
    expect(parsed.data['memoflow_id']).toBe(identity.documentId);
    expect(parsed.content).toContain('# Rule');
    expect(parsed.content).toContain('Body after the rule.');
    expect(await runtime.readNote({ relativePath: 'notes/Rule.md' })).toMatchObject({
      knowledgeDocumentId: identity.documentId,
      title: 'Rule',
    });
  });

  it('prepends instead of extending a closed block that is not a YAML mapping', async () => {
    const raw = '---\n\nSome text\n\n---\n\nBody after the rule.\n';
    await writeNote('notes/Scalar.md', raw);

    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId: (await runtime.getBinding())!.binding.id,
      relativePath: 'notes/Scalar.md',
      expectedContentHash: sha256(raw),
    });

    const after = await fs.promises.readFile(path.join(vault, 'notes/Scalar.md'), 'utf8');
    expect(after).toBe(`---\nmemoflow_id: ${identity.documentId}\n---\n\n${raw}`);
    expect(matter(after).data).toMatchObject({ memoflow_id: identity.documentId });
  });

  it('lands an identity only on bytes that parse back when the note block is invalid YAML', async () => {
    const raw = '---\ntitle: [unclosed\n---\n\n# Broken\n\nBody kept.\n';
    await writeNote('notes/InvalidYaml.md', raw);

    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId: (await runtime.getBinding())!.binding.id,
      relativePath: 'notes/InvalidYaml.md',
      expectedContentHash: sha256(raw),
    });

    const after = await fs.promises.readFile(path.join(vault, 'notes/InvalidYaml.md'), 'utf8');
    const parsed = matter(after);
    expect(parsed.data['memoflow_id']).toBe(identity.documentId);
    expect(parsed.content).toContain('# Broken');
    expect(parsed.content).toContain('Body kept.');
    await expect(
      runtime.findNoteById(KnowledgeDocumentIdSchema.parse(identity.documentId)),
    ).resolves.toMatchObject({ note: { relativePath: 'notes/InvalidYaml.md' } });
  });

  it('keeps scan, search, listing and lookup readable when one note has malformed YAML', async () => {
    const broken = '---\ntitle: [unclosed\n---\n\n# Broken\n\nbrokensentinel\n';
    const managed = `---\nmemoflow_id: ${SECOND_DOCUMENT_ID}\n---\n\n# Managed\n\nmanagedsentinel\n`;
    await writeNote('Broken.md', broken);
    await writeNote('Managed.md', managed);

    const scan = await runtime.scanVault();
    expect(scan.notes.map((note) => note.relativePath)).toEqual(['Broken.md', 'Managed.md']);
    const note = await runtime.readNote({ relativePath: 'Broken.md' });
    expect(note.frontmatter).toEqual({});
    expect(note.knowledgeDocumentId).toBeNull();
    expect(note.contentMarkdown).toBe(broken);
    expect(note.title).toBe('Broken');
    expect((await runtime.searchVault({ query: 'brokensentinel' })).results).toMatchObject([
      { note: { relativePath: 'Broken.md' } },
    ]);
    expect(
      (await runtime.listKnowledgeNotes()).items.map((item) => item.relativePath).sort(),
    ).toEqual(['Broken.md', 'Managed.md']);
    await expect(
      runtime.findNoteById(KnowledgeDocumentIdSchema.parse(SECOND_DOCUMENT_ID)),
    ).resolves.toMatchObject({ note: { relativePath: 'Managed.md' } });
  });

  it('rejects malformed frontmatter at the write boundary as a validation error', async () => {
    const bindingId = (await runtime.getBinding())!.binding.id;
    const malformed = '---\ntitle: [unclosed\n---\n\n# Body\n';

    await expect(
      runtime.writeNote({
        operation: 'create',
        expectedBindingId: bindingId,
        relativePath: 'notes/Invalid.md',
        contentMarkdown: malformed,
        requestId: 'invalid-yaml',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
    await expect(fs.promises.stat(path.join(vault, 'notes/Invalid.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await expect(
      runtime.writeConfirmedNote({
        expectedBindingId: bindingId,
        relativePath: 'notes/Invalid confirmed.md',
        knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(SECOND_DOCUMENT_ID),
        contentMarkdown: malformed,
        proposalId: 'proposal-invalid',
        proposalRevision: 1,
        requestId: 'request-invalid',
      }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
    await expect(
      fs.promises.stat(path.join(vault, 'notes/Invalid confirmed.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a body that opens with a horizontal rule when a write creates the note', async () => {
    const body = '---\n\n# Report\n\nAlways keep this body.\n';
    const written = await runtime.writeNote({
      operation: 'create',
      expectedBindingId: (await runtime.getBinding())!.binding.id,
      relativePath: 'notes/Rule body.md',
      contentMarkdown: body,
      requestId: 'rule-body',
    });

    expect(written.note.contentMarkdown).toContain('Always keep this body.');
    const after = await fs.promises.readFile(path.join(vault, 'notes/Rule body.md'), 'utf8');
    const parsed = matter(after);
    expect(parsed.data).toMatchObject({ memoflow_id: written.note.knowledgeDocumentId });
    expect(parsed.content).toContain('# Report');
    expect(parsed.content).toContain('Always keep this body.');
  });

  it('drops the open collection page when a write, a confirmed write or an identity lands', async () => {
    await writeNote('Alpha.md', '# Alpha');
    await writeNote('Beta.md', '# Beta');
    const bindingId = (await runtime.getBinding())!.binding.id;

    const direct = await runtime.listKnowledgeNotes({ limit: 1 });
    expect(direct.cursor).toBeTruthy();
    await runtime.writeNote({
      operation: 'create',
      expectedBindingId: bindingId,
      relativePath: 'Gamma.md',
      contentMarkdown: '# Gamma',
      requestId: 'gamma',
    });
    await expect(
      runtime.listKnowledgeNotes({ limit: 1, cursor: direct.cursor }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });

    const confirmedPage = await runtime.listKnowledgeNotes({ limit: 1 });
    expect(confirmedPage.cursor).toBeTruthy();
    await runtime.writeConfirmedNote({
      expectedBindingId: bindingId,
      relativePath: 'Confirmed.md',
      knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(SECOND_DOCUMENT_ID),
      contentMarkdown: '# Confirmed',
      proposalId: 'proposal-confirmed',
      proposalRevision: 1,
      requestId: 'request-confirmed',
    });
    await expect(
      runtime.listKnowledgeNotes({ limit: 1, cursor: confirmedPage.cursor }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });

    await writeNote('notes/Raw.md', '# Raw');
    const identityPage = await runtime.listKnowledgeNotes({ limit: 1 });
    expect(identityPage.cursor).toBeTruthy();
    const identity = await runtime.ensureStableDocumentIdentity({
      bindingId,
      relativePath: 'notes/Raw.md',
      expectedContentHash: sha256('# Raw'),
    });
    expect(identity.created).toBe(true);
    await expect(
      runtime.listKnowledgeNotes({ limit: 1, cursor: identityPage.cursor }),
    ).rejects.toMatchObject<Partial<LocalVaultRuntimeError>>({ code: 'VALIDATION_ERROR' });
  });
});
