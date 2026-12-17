import { constants as fsConstants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MemorySelectionSchema, type MemoryFailure } from '@memoflow/ai-contracts';
import {
  createTextMemoryFileProvider,
  createUserTextMemoryProvider,
  TEXT_MEMORY_MAX_FILE_BYTES,
  TextMemoryError,
  stageTextFile,
  TextMemoryFilePicker,
  type TextMemoryFileDialogs,
  type TextMemoryFileHandle,
  type TextMemoryFileSystem,
  type TextMemoryProvider,
} from './text-memory-provider';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const VALID_SELECTION_ID = '00f8b547-8c71-4e06-8ee2-3454f8cd68ec';
const VALID_DRAFT_ID = 'ef634632-f727-45a1-8728-fefc6ed0b692';

function neverAbort(): AbortSignal {
  return new AbortController().signal;
}

function pickerDialogs(filePath: string | null): TextMemoryFileDialogs & {
  showOpenDialog: ReturnType<typeof vi.fn>;
} {
  const showOpenDialog = vi.fn(async () => {
    if (filePath === null) return { canceled: true, filePaths: [] };
    return { canceled: false, filePaths: [filePath] };
  });
  return { showOpenDialog } as unknown as TextMemoryFileDialogs & {
    showOpenDialog: ReturnType<typeof vi.fn>;
  };
}

async function read(
  provider: TextMemoryProvider,
  input: { limit?: number; maxChars?: number; itemId?: string; signal?: AbortSignal } = {},
) {
  if (!provider.get) throw new Error('provider is missing get');
  return provider.get({
    signal: input.signal ?? neverAbort(),
    limit: input.limit ?? 10,
    maxChars: input.maxChars ?? 100_000,
    ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
  });
}

async function remember(
  provider: TextMemoryProvider,
  input: { text: string; expectedRevision: string; signal?: AbortSignal },
) {
  if (!provider.remember) throw new Error('provider is missing remember');
  return provider.remember({
    signal: input.signal ?? neverAbort(),
    text: input.text,
    expectedRevision: input.expectedRevision,
    draftId: VALID_DRAFT_ID,
  });
}

function baseFileSystem(): TextMemoryFileSystem {
  return {
    async open(path, flags) {
      const handle = await fs.open(path, flags);
      return {
        stat: () => handle.stat(),
        readFile: () => handle.readFile(),
        write: (buffer, offset, length, position) =>
          handle.write(buffer, offset ?? 0, length ?? buffer.length, position ?? null),
        sync: () => handle.sync(),
        close: () => handle.close(),
      };
    },
    lstat: (path) => fs.lstat(path),
    realpath: (path) => fs.realpath(path),
  };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

describe('text memory file picker', () => {
  it('issues a host-only selection grant from the injected dialog and rejects arbitrary paths', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-picker-'));
    try {
      const directory = join(root, '中文 目录');
      await fs.mkdir(directory);
      const filePath = join(directory, '笔记 Note.md');
      await fs.writeFile(filePath, '# 记忆\n原有内容', 'utf8');
      const dialogs = pickerDialogs(filePath);
      let now = 1_000;
      const picker = new TextMemoryFilePicker({
        dialogs,
        now: () => now,
        createSelectionId: () => VALID_SELECTION_ID,
      });

      const picked = await picker.pick({ title: '选择记忆文件' });
      expect(picked.status).toBe('ok');
      if (picked.status !== 'ok') throw new Error(picked.status);
      expect(MemorySelectionSchema.parse(picked.selection)).toEqual({
        selectionId: VALID_SELECTION_ID,
        displayName: '笔记 Note.md',
        issuedAt: 1_000,
        expiresAt: 1_000 + 5 * 60_000,
      });
      expect(JSON.stringify(picked.selection)).not.toContain(root);
      expect(picked.readOnly).toBe(false);
      expect(dialogs.showOpenDialog).toHaveBeenCalledWith({
        title: '选择记忆文件',
        properties: ['openFile'],
        filters: [{ name: 'Text and Markdown', extensions: ['txt', 'md'] }],
      });

      const target = await picker.resolve(VALID_SELECTION_ID);
      expect(target).toMatchObject({
        path: filePath,
        displayName: '笔记 Note.md',
        readOnly: false,
        maxBytes: TEXT_MEMORY_MAX_FILE_BYTES,
      });
      const provider = await picker.open(VALID_SELECTION_ID);
      const probed = await provider.probe(neverAbort());
      expect(probed).toMatchObject({ status: 'ok', capabilities: { get: true, remember: true } });
      await provider.close();

      picker.release(VALID_SELECTION_ID);
      await expect(picker.resolve(VALID_SELECTION_ID)).rejects.toMatchObject({
        code: 'selection_invalid',
      });
      await expect(picker.resolve('not-a-host-grant')).rejects.toMatchObject({
        code: 'selection_invalid',
      });

      now = 1_000 + 5 * 60_000;
      const second = new TextMemoryFilePicker({
        dialogs,
        now: () => now,
        createSelectionId: () => VALID_SELECTION_ID,
      });
      await expect(second.resolve(VALID_SELECTION_ID)).rejects.toMatchObject({
        code: 'selection_invalid',
      });
      now = 1_000;
      const expiring = new TextMemoryFilePicker({
        dialogs,
        now: () => now,
        createSelectionId: () => VALID_SELECTION_ID,
      });
      expect((await expiring.pick()).status).toBe('ok');
      now = 1_000 + 5 * 60_000;
      await expect(expiring.resolve(VALID_SELECTION_ID)).rejects.toMatchObject({
        code: 'selection_expired',
      });
      picker.close();
      second.close();
      expiring.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports cancel, unsupported type, oversize, invalid encoding and read-only selections', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-picker-errors-'));
    try {
      const cancelledDialogs = pickerDialogs(null);
      const cancelledPicker = new TextMemoryFilePicker({ dialogs: cancelledDialogs });
      await expect(cancelledPicker.pick()).resolves.toEqual({ status: 'cancelled' });
      const aborted = new AbortController();
      aborted.abort();
      await expect(cancelledPicker.pick({ signal: aborted.signal })).resolves.toEqual({
        status: 'cancelled',
      });
      cancelledPicker.close();

      const unsupported = join(root, 'notes.json');
      await fs.writeFile(unsupported, '{}', 'utf8');
      const unsupportedPicker = new TextMemoryFilePicker({ dialogs: pickerDialogs(unsupported) });
      await expect(unsupportedPicker.pick()).resolves.toMatchObject({
        status: 'failed',
        code: 'unsupported_type',
        failure: 'failed',
      });
      unsupportedPicker.close();

      const oversized = join(root, 'large.txt');
      await fs.writeFile(oversized, 'x'.repeat(20), 'utf8');
      const oversizedPicker = new TextMemoryFilePicker({
        dialogs: pickerDialogs(oversized),
        maxFileBytes: 16,
      });
      await expect(oversizedPicker.pick()).resolves.toMatchObject({
        status: 'failed',
        code: 'too_large',
        failure: 'failed',
        limitBytes: 16,
      });
      oversizedPicker.close();

      const invalid = join(root, 'invalid.md');
      await fs.writeFile(invalid, Buffer.from([0xff, 0xfe]));
      const invalidPicker = new TextMemoryFilePicker({ dialogs: pickerDialogs(invalid) });
      await expect(invalidPicker.pick()).resolves.toMatchObject({
        status: 'failed',
        code: 'invalid_encoding',
        failure: 'failed',
      });
      invalidPicker.close();

      const readOnlyFile = join(root, 'readonly.txt');
      await fs.writeFile(readOnlyFile, 'preserve me', 'utf8');
      const readOnlyPicker = new TextMemoryFilePicker({ dialogs: pickerDialogs(readOnlyFile) });
      const readOnlyPick = await readOnlyPicker.pick({ readOnly: true });
      expect(readOnlyPick).toMatchObject({ status: 'ok', readOnly: true });
      if (readOnlyPick.status !== 'ok') throw new Error(readOnlyPick.status);
      const provider = await readOnlyPicker.open(readOnlyPick.selection.selectionId);
      expect(provider.remember).toBeUndefined();
      await expect(provider.probe(neverAbort())).resolves.toMatchObject({
        status: 'ok',
        capabilities: { get: true },
      });
      await provider.close();
      readOnlyPicker.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('text memory file provider', () => {
  it('previews front matter, BOM, CRLF and unrelated paragraphs with a revision', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-preview-'));
    try {
      const filePath = join(root, '记忆 文件.md');
      const content = '---\r\ntitle: 记忆\r\n---\r\n# 主题\r\n第一段\r\n\r\n## 子题\r\n第二段';
      await fs.writeFile(filePath, Buffer.concat([BOM, Buffer.from(content, 'utf8')]));
      const provider = createTextMemoryFileProvider({ path: filePath });
      try {
        const probed = await provider.probe(neverAbort());
        expect(probed).toMatchObject({
          status: 'ok',
          capabilities: { get: true, remember: true },
        });
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(probed.revision).toMatch(/^file:[0-9a-f]{64}$/u);

        const result = await read(provider);
        expect(result).toMatchObject({ status: 'ok', revision: probed.revision });
        if (result.status !== 'ok') throw new Error(result.status);
        expect(result.items.map((item) => item.text)).toEqual([
          '---\r\ntitle: 记忆\r\n---\r\n',
          '# 主题\r\n第一段\r\n',
          '## 子题\r\n第二段',
        ]);
        expect(result.items[0]).toMatchObject({
          id: 'chunk-0',
          text: '---\r\ntitle: 记忆\r\n---\r\n',
          truncated: false,
        });
        expect(result.items[1]).toMatchObject({
          id: 'chunk-1',
          text: '# 主题\r\n第一段\r\n',
          truncated: false,
        });
        expect(result.items[2]).toMatchObject({
          id: 'chunk-2',
          text: '## 子题\r\n第二段',
          truncated: false,
        });

        const limited = await read(provider, { limit: 1 });
        if (limited.status !== 'ok') throw new Error(limited.status);
        expect(limited.items).toHaveLength(1);
        expect(limited.items[0].truncated).toBe(true);

        const clipped = await read(provider, { maxChars: 5 });
        if (clipped.status !== 'ok') throw new Error(clipped.status);
        expect(clipped.items).toEqual([{ id: 'chunk-0', text: '---\r\n', truncated: true }]);

        const one = await read(provider, { itemId: 'chunk-2' });
        if (one.status !== 'ok') throw new Error(one.status);
        expect(one.items).toEqual([{ id: 'chunk-2', text: '## 子题\r\n第二段', truncated: false }]);
        const missing = await read(provider, { itemId: 'missing' });
        expect(missing).toEqual({ status: 'failed' });
      } finally {
        await provider.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps fenced and commented pseudo-headings inside their real section', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-mdast-'));
    try {
      const filePath = join(root, '结构.md');
      const content = [
        '# Top',
        'intro',
        '',
        '````markdown',
        '```',
        '# fake',
        '```',
        '````',
        '',
        '<!--',
        '# hidden',
        '-->',
        '',
        'Setext',
        '------',
        'tail',
      ].join('\r\n');
      await fs.writeFile(filePath, content, 'utf8');
      const provider = createTextMemoryFileProvider({ path: filePath });
      try {
        const result = await read(provider);
        if (result.status !== 'ok') throw new Error(result.status);
        expect(result.items.map((item) => item.text)).toEqual([
          '# Top\r\nintro\r\n\r\n````markdown\r\n```\r\n# fake\r\n```\r\n````\r\n\r\n<!--\r\n# hidden\r\n-->\r\n',
          'Setext\r\n------\r\ntail',
        ]);
        expect(result.items.every((item) => !item.text.startsWith('# fake'))).toBe(true);
        expect(result.items.every((item) => !item.text.startsWith('# hidden'))).toBe(true);
      } finally {
        await provider.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('appends only the confirmed content and separator while preserving BOM, CRLF and front matter', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-append-'));
    try {
      const directory = join(root, '中文 Notes');
      await fs.mkdir(directory);
      const filePath = join(directory, '记忆.md');
      const original = Buffer.concat([
        BOM,
        Buffer.from('---\r\ntitle: 旧\r\n---\r\n第一段', 'utf8'),
      ]);
      await fs.writeFile(filePath, original);
      const provider = createTextMemoryFileProvider({ path: filePath });
      try {
        const first = await provider.probe(neverAbort());
        if (first.status !== 'ok') throw new Error(first.status);
        const saved = await remember(provider, {
          text: '第二行\n第三行',
          expectedRevision: first.revision,
        });
        expect(saved).toMatchObject({ status: 'saved' });
        if (saved.status !== 'saved') throw new Error(saved.status);
        const after = await fs.readFile(filePath);
        expect(after.subarray(0, original.length).equals(original)).toBe(true);
        expect(after.subarray(original.length)).toEqual(
          Buffer.from('\r\n第二行\r\n第三行', 'utf8'),
        );
        expect(after.subarray(0, 3).equals(BOM)).toBe(true);
        expect(after.subarray(3, 6).equals(BOM)).toBe(false);

        const preview = await read(provider);
        if (preview.status !== 'ok') throw new Error(preview.status);
        expect(preview.revision).toBe(saved.revision);
        expect(preview.items.map((item) => item.text).join('')).toBe(
          '---\r\ntitle: 旧\r\n---\r\n第一段\r\n第二行\r\n第三行',
        );
      } finally {
        await provider.close();
      }

      const lfPath = join(root, 'notes.txt');
      await fs.writeFile(lfPath, '第一段\n', 'utf8');
      const lfProvider = createTextMemoryFileProvider({ path: lfPath });
      try {
        const probed = await lfProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(
          await remember(lfProvider, { text: '第二段', expectedRevision: probed.revision }),
        ).toMatchObject({ status: 'saved' });
        expect(await fs.readFile(lfPath, 'utf8')).toBe('第一段\n第二段');
      } finally {
        await lfProvider.close();
      }

      const emptyPath = join(root, 'empty.txt');
      await fs.writeFile(emptyPath, '', 'utf8');
      const emptyProvider = createTextMemoryFileProvider({ path: emptyPath });
      try {
        const probed = await emptyProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(
          await remember(emptyProvider, { text: '首条', expectedRevision: probed.revision }),
        ).toMatchObject({ status: 'saved' });
        expect(await fs.readFile(emptyPath, 'utf8')).toBe('首条');
      } finally {
        await emptyProvider.close();
      }

      const bomOnlyPath = join(root, 'bom.txt');
      await fs.writeFile(bomOnlyPath, BOM);
      const bomProvider = createTextMemoryFileProvider({ path: bomOnlyPath });
      try {
        const probed = await bomProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(
          await remember(bomProvider, { text: 'note', expectedRevision: probed.revision }),
        ).toMatchObject({ status: 'saved' });
        expect(await fs.readFile(bomOnlyPath)).toEqual(Buffer.concat([BOM, Buffer.from('note')]));
      } finally {
        await bomProvider.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('honors read-only selection and read-only file permissions without writing', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-readonly-'));
    let filePath = '';
    try {
      filePath = join(root, 'note.txt');
      await fs.writeFile(filePath, 'keep', 'utf8');

      const selectedReadOnly = createTextMemoryFileProvider({ path: filePath, readOnly: true });
      expect(selectedReadOnly.remember).toBeUndefined();
      expect(await selectedReadOnly.probe(neverAbort())).toMatchObject({
        status: 'ok',
        capabilities: { get: true },
      });
      expect(await read(selectedReadOnly)).toMatchObject({ status: 'ok' });
      await selectedReadOnly.close();

      await fs.chmod(filePath, 0o444);
      const modeReadOnly = createTextMemoryFileProvider({ path: filePath });
      expect(await modeReadOnly.probe(neverAbort())).toMatchObject({
        status: 'ok',
        capabilities: { get: true },
      });
      const revision = await modeReadOnly.probe(neverAbort());
      if (revision.status !== 'ok') throw new Error(revision.status);
      expect(
        await remember(modeReadOnly, { text: 'no', expectedRevision: revision.revision }),
      ).toEqual({ status: 'unauthorized' });
      expect(await fs.readFile(filePath, 'utf8')).toBe('keep');
      await modeReadOnly.close();
    } finally {
      if (filePath) await fs.chmod(filePath, 0o666).catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects stale revisions, external edits and path replacement without overwriting', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-conflict-'));
    try {
      const filePath = join(root, 'memory.md');
      await fs.writeFile(filePath, 'original', 'utf8');
      const provider = createTextMemoryFileProvider({ path: filePath });
      try {
        const probed = await provider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        await fs.writeFile(filePath, 'external edit', 'utf8');
        expect(
          await remember(provider, { text: 'stale', expectedRevision: probed.revision }),
        ).toEqual({ status: 'conflict' });
        expect(await fs.readFile(filePath, 'utf8')).toBe('external edit');

        const latest = await provider.probe(neverAbort());
        if (latest.status !== 'ok') throw new Error(latest.status);
        expect(latest.revision).not.toBe(probed.revision);
        expect(
          await remember(provider, { text: 'stale', expectedRevision: probed.revision }),
        ).toEqual({ status: 'conflict' });
        expect(await fs.readFile(filePath, 'utf8')).toBe('external edit');
      } finally {
        await provider.close();
      }

      const replacePath = join(root, 'replace.md');
      const movedPath = join(root, 'moved.md');
      await fs.writeFile(replacePath, 'same bytes', 'utf8');
      const replaceProvider = createTextMemoryFileProvider({ path: replacePath });
      try {
        const probed = await replaceProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        // Replace the path with a different file that has identical content.
        await fs.rename(replacePath, movedPath);
        await fs.writeFile(replacePath, 'same bytes', 'utf8');
        expect(
          await remember(replaceProvider, {
            text: 'should not write',
            expectedRevision: probed.revision,
          }),
        ).toEqual({ status: 'conflict' });
        expect(await fs.readFile(replacePath, 'utf8')).toBe('same bytes');
        expect(await fs.readFile(movedPath, 'utf8')).toBe('same bytes');
      } finally {
        await replaceProvider.close();
      }

      const linkPath = join(root, 'link.md');
      const targetPath = join(root, 'target.md');
      const backupPath = join(root, 'backup.md');
      await fs.writeFile(linkPath, 'linked source', 'utf8');
      await fs.writeFile(targetPath, 'target content', 'utf8');
      const linkProvider = createTextMemoryFileProvider({ path: linkPath });
      try {
        const probed = await linkProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        await fs.rename(linkPath, backupPath);
        let symlinkSupported = true;
        try {
          await fs.symlink(targetPath, linkPath, 'file');
        } catch (error) {
          if (errorCode(error) === 'EPERM' || errorCode(error) === 'EACCES') {
            symlinkSupported = false;
          } else {
            throw error;
          }
        }
        if (symlinkSupported) {
          expect(
            await remember(linkProvider, {
              text: 'through link',
              expectedRevision: probed.revision,
            }),
          ).toEqual({ status: 'conflict' });
          expect(await fs.readFile(targetPath, 'utf8')).toBe('target content');
          expect(await read(linkProvider)).toEqual({ status: 'conflict' });
          expect(await fs.readFile(backupPath, 'utf8')).toBe('linked source');
        } else {
          expect(
            await remember(linkProvider, {
              text: 'missing path',
              expectedRevision: probed.revision,
            }),
          ).toMatchObject({ status: 'unavailable' });
          expect(await fs.readFile(targetPath, 'utf8')).toBe('target content');
        }
      } finally {
        await linkProvider.close();
        await fs.rm(linkPath, { force: true, recursive: true }).catch(() => undefined);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('maps pre-dispatch permission failures and preserves unknown outcomes after dispatch', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-write-failure-'));
    try {
      const deniedPath = join(root, 'denied.txt');
      await fs.writeFile(deniedPath, 'keep', 'utf8');
      const base = baseFileSystem();
      const deniedFs: TextMemoryFileSystem = {
        ...base,
        async open(path, flags) {
          if ((flags & fsConstants.O_APPEND) !== 0) {
            throw Object.assign(new Error('denied'), { code: 'EACCES' });
          }
          return base.open(path, flags);
        },
      };
      const deniedProvider = createTextMemoryFileProvider({
        path: deniedPath,
        fileSystem: deniedFs,
      });
      try {
        const probed = await deniedProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(
          await remember(deniedProvider, { text: 'denied', expectedRevision: probed.revision }),
        ).toEqual({ status: 'unauthorized' });
        expect(await fs.readFile(deniedPath, 'utf8')).toBe('keep');
      } finally {
        await deniedProvider.close();
      }

      const interruptedPath = join(root, 'interrupted.txt');
      await fs.writeFile(interruptedPath, 'original', 'utf8');
      let writeAttempts = 0;
      const interruptedFs: TextMemoryFileSystem = {
        ...base,
        async open(path, flags) {
          const handle = await base.open(path, flags);
          if ((flags & fsConstants.O_APPEND) === 0) return handle;
          const interrupting: TextMemoryFileHandle = {
            ...handle,
            async write() {
              writeAttempts += 1;
              await handle.write(Buffer.from('partial'), 0, 7, null);
              throw new Error('interrupted');
            },
          };
          return interrupting;
        },
      };
      const interruptedProvider = createTextMemoryFileProvider({
        path: interruptedPath,
        fileSystem: interruptedFs,
      });
      try {
        const probed = await interruptedProvider.probe(neverAbort());
        if (probed.status !== 'ok') throw new Error(probed.status);
        expect(
          await remember(interruptedProvider, {
            text: 'confirmed',
            expectedRevision: probed.revision,
          }),
        ).toEqual({ status: 'unknown' });
        expect(writeAttempts).toBe(1);
        const after = await fs.readFile(interruptedPath);
        expect(after.subarray(0, 'original'.length).toString('utf8')).toBe('original');
        expect(after.toString('utf8')).toBe('originalpartial');
      } finally {
        await interruptedProvider.close();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('never rewrites the original file on pick, probe or preview, in either mode', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-no-rewrite-'));
    try {
      const filePath = join(root, '原文 original.md');
      const original = Buffer.concat([BOM, Buffer.from('# 标题\r\n正文 a😀b', 'utf8')]);
      await fs.writeFile(filePath, original);
      const past = new Date('2020-01-02T03:04:05.000Z');
      await fs.utimes(filePath, past, past);
      const before = await fs.stat(filePath);

      const picker = new TextMemoryFilePicker({ dialogs: pickerDialogs(filePath) });
      const picked = await picker.pick({ readOnly: true });
      expect(picked).toMatchObject({ status: 'ok', readOnly: true });
      if (picked.status !== 'ok') throw new Error(picked.status);
      const readOnlyProvider = await picker.open(picked.selection.selectionId);
      expect(readOnlyProvider.remember).toBeUndefined();
      expect(await readOnlyProvider.probe(neverAbort())).toMatchObject({ status: 'ok' });
      const preview = await read(readOnlyProvider, { maxChars: 11 });
      if (preview.status !== 'ok') throw new Error(preview.status);
      // The UTF-16 budget must not split the emoji surrogate pair.
      expect(preview.items.map((item) => item.text).join('')).toBe('# 标题\r\n正文 a');
      const clipped = await read(readOnlyProvider, { itemId: 'chunk-0', maxChars: 11 });
      if (clipped.status !== 'ok') throw new Error(clipped.status);
      expect(clipped.items[0]?.truncated).toBe(true);
      expect(await read(readOnlyProvider, { itemId: 'chunk-0', limit: 0 })).toMatchObject({
        status: 'ok',
        items: [],
      });
      await readOnlyProvider.close();
      picker.close();

      const writable = createTextMemoryFileProvider({ path: filePath });
      const probed = await writable.probe(neverAbort());
      if (probed.status !== 'ok') throw new Error(probed.status);
      expect(await read(writable)).toMatchObject({ status: 'ok' });
      expect(
        await remember(writable, { text: '\uD800broken', expectedRevision: probed.revision }),
      ).toEqual({ status: 'failed' });
      await writable.close();

      expect(await fs.readFile(filePath)).toEqual(original);
      const after = await fs.stat(filePath);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(after.size).toBe(before.size);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('fails closed on invalid encoding, oversize, vanished paths and denied reads', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-fail-closed-'));
    try {
      const utf16Path = join(root, 'utf16.txt');
      const utf16Bytes = Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62, 0x00]);
      await fs.writeFile(utf16Path, utf16Bytes);
      const utf16 = createTextMemoryFileProvider({ path: utf16Path });
      expect(await utf16.probe(neverAbort())).toEqual({ status: 'failed' });
      expect(await read(utf16)).toEqual({ status: 'failed' });
      expect(await remember(utf16, { text: 'x', expectedRevision: 'file:stale' })).toEqual({
        status: 'failed',
      });
      await utf16.close();
      expect(await fs.readFile(utf16Path)).toEqual(utf16Bytes);

      const largePath = join(root, 'large.txt');
      await fs.writeFile(largePath, 'x'.repeat(20), 'utf8');
      const large = createTextMemoryFileProvider({ path: largePath, maxBytes: 16 });
      expect(await large.probe(neverAbort())).toEqual({ status: 'failed' });
      expect(await read(large)).toEqual({ status: 'failed' });
      await large.close();

      const nearLimitPath = join(root, 'near-limit.txt');
      await fs.writeFile(nearLimitPath, '123456789012', 'utf8');
      const nearLimit = createTextMemoryFileProvider({ path: nearLimitPath, maxBytes: 16 });
      const nearProbed = await nearLimit.probe(neverAbort());
      if (nearProbed.status !== 'ok') throw new Error(nearProbed.status);
      expect(
        await remember(nearLimit, { text: '12345', expectedRevision: nearProbed.revision }),
      ).toEqual({ status: 'failed' });
      await nearLimit.close();
      expect(await fs.readFile(nearLimitPath, 'utf8')).toBe('123456789012');

      const vanishedPath = join(root, 'vanished.md');
      await fs.writeFile(vanishedPath, 'gone soon', 'utf8');
      const vanished = createTextMemoryFileProvider({ path: vanishedPath });
      const vanishedProbed = await vanished.probe(neverAbort());
      if (vanishedProbed.status !== 'ok') throw new Error(vanishedProbed.status);
      await fs.rm(vanishedPath);
      expect(await vanished.probe(neverAbort())).toEqual({ status: 'unavailable' });
      expect(await read(vanished)).toEqual({ status: 'unavailable' });
      expect(
        await remember(vanished, { text: 'x', expectedRevision: vanishedProbed.revision }),
      ).toEqual({ status: 'unavailable' });
      await vanished.close();
      await expect(fs.stat(vanishedPath)).rejects.toMatchObject({ code: 'ENOENT' });

      const grantPath = join(root, 'grant.txt');
      await fs.writeFile(grantPath, 'grant', 'utf8');
      const grantPicker = new TextMemoryFilePicker({
        dialogs: pickerDialogs(grantPath),
        createSelectionId: () => VALID_SELECTION_ID,
      });
      expect((await grantPicker.pick()).status).toBe('ok');
      await fs.rm(grantPath);
      await expect(grantPicker.resolve(VALID_SELECTION_ID)).rejects.toMatchObject({
        code: 'not_found',
      });
      grantPicker.close();

      const deniedPath = join(root, 'denied-read.txt');
      await fs.writeFile(deniedPath, 'keep', 'utf8');
      const base = baseFileSystem();
      const deniedFs: TextMemoryFileSystem = {
        ...base,
        async open() {
          throw Object.assign(new Error('denied'), { code: 'EACCES' });
        },
      };
      const deniedPicker = new TextMemoryFilePicker({
        dialogs: pickerDialogs(deniedPath),
        fileSystem: deniedFs,
      });
      await expect(deniedPicker.pick()).resolves.toMatchObject({
        status: 'failed',
        code: 'permission_denied',
        failure: 'unauthorized',
      });
      deniedPicker.close();
      const denied = createTextMemoryFileProvider({ path: deniedPath, fileSystem: deniedFs });
      expect(await denied.probe(neverAbort())).toEqual({ status: 'unauthorized' });
      expect(await read(denied)).toEqual({ status: 'unauthorized' });
      await denied.close();
      expect(await fs.readFile(deniedPath, 'utf8')).toBe('keep');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('releases handles and grants on disconnect while keeping user files usable', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-disconnect-'));
    try {
      const filePath = join(root, 'keep.txt');
      await fs.writeFile(filePath, 'stored line', 'utf8');
      const dialogs = pickerDialogs(filePath);
      const picker = new TextMemoryFilePicker({
        dialogs,
        createSelectionId: () => VALID_SELECTION_ID,
      });
      const picked = await picker.pick();
      if (picked.status !== 'ok') throw new Error(picked.status);
      const target = await picker.resolve(picked.selection.selectionId);
      const provider = await picker.open(picked.selection.selectionId);
      const probed = await provider.probe(neverAbort());
      if (probed.status !== 'ok') throw new Error(probed.status);
      expect(
        await remember(provider, { text: 'saved line', expectedRevision: probed.revision }),
      ).toMatchObject({ status: 'saved' });
      await provider.close();
      expect(await provider.probe(neverAbort())).toEqual({ status: 'unavailable' });
      expect(await read(provider)).toEqual({ status: 'unavailable' });
      picker.release(picked.selection.selectionId);
      picker.close();
      expect(await fs.readFile(filePath, 'utf8')).toBe('stored line\nsaved line');

      const replacement = createTextMemoryFileProvider({
        path: target.path,
        readOnly: target.readOnly,
        maxBytes: target.maxBytes,
      });
      try {
        const reopened = await replacement.probe(neverAbort());
        expect(reopened.status).toBe('ok');
        if (reopened.status !== 'ok') throw new Error(reopened.status);
        expect(
          await remember(replacement, {
            text: 'again',
            expectedRevision: reopened.revision,
          }),
        ).toMatchObject({ status: 'saved' });
      } finally {
        await replacement.close();
      }
      expect(await fs.readFile(filePath, 'utf8')).toBe('stored line\nsaved line\nagain');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('user text memory provider', () => {
  it('previews, appends and versions plain text while supporting read-only mode', async () => {
    const provider = createUserTextMemoryProvider({ text: 'Prefer short notes' });
    try {
      const probed = await provider.probe(neverAbort());
      expect(probed).toMatchObject({
        status: 'ok',
        capabilities: { get: true, remember: true },
      });
      if (probed.status !== 'ok') throw new Error(probed.status);
      const preview = await read(provider);
      if (preview.status !== 'ok') throw new Error(preview.status);
      expect(preview.revision).toBe(probed.revision);
      expect(preview.items).toEqual([
        { id: 'chunk-0', text: 'Prefer short notes', truncated: false },
      ]);

      const saved = await remember(provider, {
        text: 'Use tables',
        expectedRevision: probed.revision,
      });
      expect(saved).toMatchObject({ status: 'saved' });
      if (saved.status !== 'saved') throw new Error(saved.status);
      expect(saved.revision).not.toBe(probed.revision);
      expect(
        await remember(provider, { text: 'stale', expectedRevision: probed.revision }),
      ).toEqual({ status: 'conflict' });
      const updated = await read(provider);
      if (updated.status !== 'ok') throw new Error(updated.status);
      expect(updated.items.map((item) => item.text).join('')).toBe(
        'Prefer short notes\nUse tables',
      );
    } finally {
      await provider.close();
    }
    expect(await provider.probe(neverAbort())).toEqual({ status: 'unavailable' });

    const persisted: { text: string; revision: string }[] = [];
    const persistedProvider = createUserTextMemoryProvider({
      text: 'First',
      persist: (state) => {
        persisted.push({ text: state.text, revision: state.revision });
      },
    });
    const p = await persistedProvider.probe(neverAbort());
    if (p.status !== 'ok') throw new Error(p.status);
    expect(
      await remember(persistedProvider, { text: 'Second', expectedRevision: p.revision }),
    ).toMatchObject({ status: 'saved' });
    expect(persisted).toHaveLength(1);
    expect(persisted[0].text).toBe('First\nSecond');
    await persistedProvider.close();

    const readOnly = createUserTextMemoryProvider({ text: 'Fixed', readOnly: true });
    expect(readOnly.remember).toBeUndefined();
    expect(await readOnly.probe(neverAbort())).toMatchObject({
      status: 'ok',
      capabilities: { get: true },
    });
    await readOnly.close();
  });
});

describe('text memory error mapping', () => {
  it('maps host errors to M01 failure statuses without leaking paths', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-errors-'));
    try {
      const missing = join(root, 'missing.md');
      const provider = createTextMemoryFileProvider({ path: missing });
      const result = await provider.probe(neverAbort());
      expect(result).toEqual({ status: 'unavailable' });
      expect(JSON.stringify(result)).not.toContain(root);
      await provider.close();

      expect(() => createTextMemoryFileProvider({ path: 'relative.txt' })).toThrow(TextMemoryError);
      expect(() => createTextMemoryFileProvider({ path: join(root, 'notes.json') })).toThrow(
        TextMemoryError,
      );
      const failure: MemoryFailure = { status: 'unavailable' };
      expect(MemorySelectionSchema.safeParse({ selectionId: VALID_SELECTION_ID }).success).toBe(
        false,
      );
      expect(failure).toEqual({ status: 'unavailable' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('text memory file identity (#1668 M14)', () => {
  it('refuses to inherit consent when the selected path is replaced', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-identity-'));
    try {
      const filePath = join(root, 'memory.md');
      const movedPath = join(root, 'moved.md');
      await fs.writeFile(filePath, 'authorized content', 'utf8');
      const picker = new TextMemoryFilePicker({
        dialogs: pickerDialogs(filePath),
        createSelectionId: () => VALID_SELECTION_ID,
      });
      const picked = await picker.pick();
      if (picked.status !== 'ok') throw new Error(picked.status);
      const target = await picker.resolve(VALID_SELECTION_ID);
      expect(target.identityKey).toMatch(/^[0-9a-f]{64}$/u);
      // The opaque identity must never be the path and must not leak the name.
      expect(target.identityKey).not.toContain(root);
      expect(target.identityKey).not.toContain('memory');

      // Same path, different file, identical bytes: still a different file.
      await fs.rename(filePath, movedPath);
      await fs.writeFile(filePath, 'authorized content', 'utf8');
      await expect(picker.resolve(VALID_SELECTION_ID)).rejects.toMatchObject({
        code: 'conflict',
      });

      const provider = createTextMemoryFileProvider({
        path: filePath,
        identityKey: target.identityKey,
      });
      try {
        expect(await provider.probe(neverAbort())).toEqual({ status: 'conflict' });
        expect(await read(provider)).toEqual({ status: 'conflict' });
        expect(await remember(provider, { text: 'x', expectedRevision: 'file:any' })).toEqual({
          status: 'conflict',
        });
      } finally {
        await provider.close();
      }
      expect(await fs.readFile(filePath, 'utf8')).toBe('authorized content');
      expect(await fs.readFile(movedPath, 'utf8')).toBe('authorized content');
      picker.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps an in-place edit usable with a new revision while stale drafts conflict', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-text-inplace-'));
    try {
      const filePath = join(root, 'notes.md');
      await fs.writeFile(filePath, '# Seed\nfirst\n', 'utf8');
      const picker = new TextMemoryFilePicker({
        dialogs: pickerDialogs(filePath),
        createSelectionId: () => VALID_SELECTION_ID,
      });
      const picked = await picker.pick();
      if (picked.status !== 'ok') throw new Error(picked.status);
      const target = await picker.resolve(VALID_SELECTION_ID);
      const provider = createTextMemoryFileProvider({
        path: target.path,
        identityKey: target.identityKey,
      });
      try {
        const before = await provider.probe(neverAbort());
        if (before.status !== 'ok') throw new Error(before.status);
        // In-place edit keeps dev/ino/birthtime: consent still applies.
        await fs.writeFile(filePath, '# Seed\nfirst\nuser line\n', 'utf8');
        const after = await provider.probe(neverAbort());
        expect(after.status).toBe('ok');
        if (after.status !== 'ok') throw new Error(after.status);
        expect(after.revision).not.toBe(before.revision);
        // A draft pinned to the old revision must not append.
        expect(
          await remember(provider, { text: 'stale', expectedRevision: before.revision }),
        ).toEqual({ status: 'conflict' });
        expect(await fs.readFile(filePath, 'utf8')).toBe('# Seed\nfirst\nuser line\n');
        expect(
          await remember(provider, { text: 'fresh', expectedRevision: after.revision }),
        ).toMatchObject({ status: 'saved' });
        expect(await fs.readFile(filePath, 'utf8')).toBe('# Seed\nfirst\nuser line\nfresh');
      } finally {
        await provider.close();
      }
      picker.close();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('staged plain-text files (#1668 M14)', () => {
  it('publishes atomically, leaves no temp file and discards an unbound file', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-staged-text-'));
    try {
      const directory = join(root, 'memory', 'text');
      const staged = stageTextFile({ directory, text: 'first line', id: VALID_SELECTION_ID });
      expect(staged.destinationRef).toBe(VALID_SELECTION_ID);
      expect(staged.status).toBe('ok');
      // Staging alone never touches the disk.
      await expect(fs.readdir(join(root, 'memory'))).rejects.toMatchObject({ code: 'ENOENT' });

      await staged.write();
      const written = join(directory, `${VALID_SELECTION_ID}.md`);
      expect(await fs.readFile(written, 'utf8')).toBe('first line\n');
      expect((await fs.readdir(directory)).filter((file) => file.endsWith('.tmp'))).toEqual([]);

      // Repeated writes keep one published file and stay idempotent.
      await staged.write();
      expect(await fs.readdir(directory)).toEqual([`${VALID_SELECTION_ID}.md`]);

      await staged.discard();
      expect(await fs.readdir(directory)).toEqual([]);
      // Discard is idempotent and never throws.
      await staged.discard();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects invalid staged text without creating a file', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'memoflow-staged-text-invalid-'));
    try {
      const directory = join(root, 'memory', 'text');
      expect(() => stageTextFile({ directory, text: '   ' })).toThrow(TextMemoryError);
      expect(() => stageTextFile({ directory, text: '\uD800broken' })).toThrow(TextMemoryError);
      expect(() => stageTextFile({ directory, text: 'ok', maxBytes: 1 })).toThrow(TextMemoryError);
      expect(() => stageTextFile({ directory: 'relative', text: 'ok' })).toThrow(TextMemoryError);
      await expect(fs.readdir(root)).resolves.toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
