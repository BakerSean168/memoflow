import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryService, type MemoryBindingRecord, type MemorySource } from '@memoflow/ai';
import type { MemoryProviderPort } from '@memoflow/ai/ports';
import { DesktopMemoryBindingStore } from './memory-binding-store';

const ownerA = { profileId: 'p_aaaaaaaaaaaaaaaaaaaaaaaa', identityId: 'owner-a' };
const ownerB = { profileId: 'p_bbbbbbbbbbbbbbbbbbbbbbbb', identityId: 'owner-b' };
const binding: MemoryBindingRecord = {
  agentInstanceId: 'work',
  bindingId: '11111111-1111-4111-8111-111111111111',
  bindingVersion: 1,
  access: 'read_write',
  defaultWrite: true,
  sourceId: 'private.notes',
  displayName: 'Notes',
  destinationRef: 'bank-a',
  grantKey: 'installation-1',
};

describe('DesktopMemoryBindingStore', () => {
  let root: string;
  let store: DesktopMemoryBindingStore;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-bindings-'));
    store = new DesktopMemoryBindingStore(root);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('round-trips only minimal binding records and isolates owners by file', async () => {
    await expect(store.load(ownerA)).resolves.toEqual([]);
    await store.save(ownerA, [binding], () => undefined);
    await store.save(
      ownerB,
      [{ ...binding, bindingId: '22222222-2222-4222-8222-222222222222' }],
      () => undefined,
    );

    await expect(store.load(ownerA)).resolves.toEqual([binding]);
    await expect(store.load(ownerB)).resolves.toEqual([
      { ...binding, bindingId: '22222222-2222-4222-8222-222222222222' },
    ]);
    const files = await fs.readdir(path.join(root, 'memory', 'bindings'));
    expect(files).toHaveLength(2);
    expect(files.every((file) => file.endsWith('.json'))).toBe(true);
    const raw = await fs.readFile(
      path.join(
        root,
        'memory',
        'bindings',
        files.find((file) => file.endsWith('.json'))!,
      ),
      'utf8',
    );
    const parsed = JSON.parse(raw);
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.bindings[0]).sort()).toEqual(
      [
        'access',
        'agentInstanceId',
        'bindingId',
        'bindingVersion',
        'defaultWrite',
        'destinationRef',
        'displayName',
        'grantKey',
        'sourceId',
      ].sort(),
    );
    expect(raw).not.toContain('private note');
    expect(raw).not.toContain('mem_');
  });

  it('keeps a published binding when directory sync fails after rename', async () => {
    const directory = path.join(root, 'memory', 'bindings');
    const open = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (target, ...rest) => {
      if (target === directory) throw new Error('sync failed');
      return open(target, ...rest);
    });
    try {
      await store.save(ownerA, [binding], () => undefined);
      expect(openSpy).toHaveBeenCalledWith(directory, 'r');
      expect(await store.load(ownerA)).toEqual([binding]);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('checks authorization before replacing an existing durable file', async () => {
    await store.save(ownerA, [binding], () => undefined);
    const next = { ...binding, bindingVersion: 2, destinationRef: 'bank-b' };
    const check = vi.fn(() => {
      throw new Error('revoked');
    });
    await expect(store.save(ownerA, [next], check)).rejects.toThrow('revoked');
    expect(check).toHaveBeenCalledTimes(1);
    await expect(store.load(ownerA)).resolves.toEqual([binding]);
    const files = await fs.readdir(path.join(root, 'memory', 'bindings'));
    expect(files).toHaveLength(1);
  });

  it('fails closed on corrupt files, owner mismatch and invalid records', async () => {
    await store.save(ownerA, [binding], () => undefined);
    await store.save(
      ownerB,
      [{ ...binding, bindingId: '33333333-3333-4333-8333-333333333333' }],
      () => undefined,
    );
    const directory = path.join(root, 'memory', 'bindings');
    const files = await fs.readdir(directory);
    const owners = new Map<string, string>();
    for (const file of files) {
      const parsed = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
      owners.set(parsed.owner.profileId, path.join(directory, file));
    }
    const fileA = owners.get(ownerA.profileId)!;
    const fileB = owners.get(ownerB.profileId)!;
    await fs.copyFile(fileA, fileB);
    await expect(store.load(ownerB)).rejects.toThrow('owner mismatch');

    await fs.writeFile(fileA, '{');
    await expect(store.load(ownerA)).rejects.toThrow();

    await expect(
      store.save(ownerA, [{ ...binding, access: 'read' }], () => undefined),
    ).rejects.toThrow();
    await expect(
      store.save(ownerA, [{ ...binding, extra: 'nope' } as never], () => undefined),
    ).rejects.toThrow();
    await expect(store.save(ownerA, [binding, binding], () => undefined)).rejects.toThrow(
      'Duplicate',
    );
  });

  it('rejects relative storage roots', () => {
    expect(() => new DesktopMemoryBindingStore('relative/storage')).toThrow('absolute');
  });

  it('persists bindings for a restarted memory service without reviving preview refs', async () => {
    const source: MemorySource = {
      descriptor: {
        sourceId: 'private.notes',
        contractVersion: 1,
        kind: 'external',
        displayName: 'Notes',
        capabilities: { search: true, remember: true },
      },
      grantKey: 'installation-1',
      generation: new AbortController().signal,
      open: () => {
        const provider: MemoryProviderPort = {
          async probe() {
            return {
              status: 'ok',
              revision: 'revision',
              capabilities: { search: true, remember: true },
            };
          },
          async search({ query }) {
            return {
              status: 'ok',
              revision: 'revision',
              items: [{ id: '1', text: `note ${query}`, truncated: false }],
            };
          },
          async remember() {
            return { status: 'saved', revision: 'updated' };
          },
        };
        return provider;
      },
      async select() {
        return {
          status: 'ok',
          destinationRef: 'bank-a',
          displayName: 'Notes',
          access: 'read_write',
        };
      },
    };
    const context = {
      ...ownerA,
      agentInstanceId: 'work',
      conversationId: 'chat',
      runId: 'turn',
      signal: new AbortController().signal,
    };
    const options = {
      ...ownerA,
      store,
      sources: () => [source],
      isCurrent: () => true,
    };
    const service = await createMemoryService(options);
    const selection = await service.select(context, {
      agentInstanceId: 'work',
      sourceId: 'private.notes',
    });
    expect(selection.status).toBe('ok');
    if (selection.status !== 'ok') throw new Error('select failed');
    const bound = await service.bind(context, {
      agentInstanceId: 'work',
      sourceId: 'private.notes',
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: selection.value.selectionId },
    });
    expect(bound.status).toBe('ok');
    if (bound.status !== 'ok') throw new Error('bind failed');
    const target = {
      agentInstanceId: 'work',
      conversationId: 'chat',
      bindingId: bound.value.bindingId,
      bindingVersion: bound.value.bindingVersion,
    };
    const preview = await service.preview(context, {
      ...target,
      operation: 'search',
      query: 'alpha',
    });
    expect(preview.status).toBe('ok');
    if (preview.status !== 'ok') throw new Error('preview failed');
    const ref = preview.value.items[0].ref;
    await service.dispose();

    const restarted = await createMemoryService(options);
    const discovered = await restarted.discover(context, { agentInstanceId: 'work' });
    expect(discovered).toMatchObject({
      status: 'ok',
      value: {
        bindings: [expect.objectContaining({ bindingId: bound.value.bindingId, state: 'active' })],
      },
    });
    expect((await restarted.resolve(context, [ref]))[0].status).not.toBe('resolved');
    await restarted.dispose();
  });

  it('confirms a write into real file storage and reads it back after restart', async () => {
    const notesFile = path.join(root, 'notes.txt');
    await fs.writeFile(notesFile, 'existing line\n', 'utf8');
    const revisionOf = (content: string) => `rev-${Buffer.byteLength(content, 'utf8')}`;
    const readNotes = () => fs.readFile(notesFile, 'utf8');
    const capabilities = { search: true, get: true, remember: true };
    const source: MemorySource = {
      descriptor: {
        sourceId: 'private.notes',
        contractVersion: 1,
        kind: 'external',
        displayName: 'Notes file',
        capabilities,
      },
      grantKey: 'installation-1',
      generation: new AbortController().signal,
      open: () => {
        const provider: MemoryProviderPort = {
          async probe() {
            return { status: 'ok', revision: revisionOf(await readNotes()), capabilities };
          },
          async search() {
            const content = await readNotes();
            return {
              status: 'ok',
              revision: revisionOf(content),
              items: [{ id: 'file', text: content.trim(), truncated: false }],
            };
          },
          async get() {
            const content = await readNotes();
            return {
              status: 'ok',
              revision: revisionOf(content),
              items: [{ id: 'file', text: content.trim(), truncated: false }],
            };
          },
          async remember({ text, expectedRevision }) {
            const content = await readNotes();
            if (revisionOf(content) !== expectedRevision) return { status: 'conflict' };
            const next = `${content}${text}\n`;
            await fs.writeFile(notesFile, next, 'utf8');
            return { status: 'saved', revision: revisionOf(next) };
          },
        };
        return provider;
      },
      async select() {
        return {
          status: 'ok',
          destinationRef: 'notes-file',
          displayName: 'Notes file',
          access: 'read_write',
        };
      },
    };
    const context = {
      ...ownerA,
      agentInstanceId: 'work',
      conversationId: 'chat',
      runId: 'turn',
      signal: new AbortController().signal,
    };
    const options = { ...ownerA, store, sources: () => [source], isCurrent: () => true };
    const service = await createMemoryService(options);
    const selection = await service.select(context, {
      agentInstanceId: 'work',
      sourceId: 'private.notes',
    });
    if (selection.status !== 'ok') throw new Error('select failed');
    const bound = await service.bind(context, {
      agentInstanceId: 'work',
      sourceId: 'private.notes',
      access: 'read_write',
      defaultWrite: true,
      input: { kind: 'selection', selectionId: selection.value.selectionId },
    });
    if (bound.status !== 'ok') throw new Error('bind failed');
    const target = {
      agentInstanceId: 'work',
      conversationId: 'chat',
      bindingId: bound.value.bindingId,
      bindingVersion: bound.value.bindingVersion,
    };
    const draft = await service.prepare(context, { ...target, text: 'confirmed real memory' });
    if (draft.status !== 'ok') throw new Error('prepare failed');
    // Prepare alone must not touch the real destination.
    expect(await readNotes()).toBe('existing line\n');
    const confirmed = await service.confirm(context, {
      ...target,
      draftId: draft.value.draftId,
    });
    expect(confirmed).toMatchObject({ status: 'saved', bindingId: bound.value.bindingId });
    // Cross-boundary check: read the actual destination file, not a mock.
    expect(await readNotes()).toBe('existing line\nconfirmed real memory\n');
    const bindingFiles = await fs.readdir(path.join(root, 'memory', 'bindings'));
    const bindingRaw = await fs.readFile(
      path.join(root, 'memory', 'bindings', bindingFiles[0]),
      'utf8',
    );
    expect(bindingRaw).not.toContain('confirmed real memory');
    await service.dispose();

    const restarted = await createMemoryService(options);
    const preview = await restarted.preview(context, { ...target, operation: 'get' });
    if (preview.status !== 'ok') throw new Error('preview after restart failed');
    expect(preview.value.items[0].text).toContain('confirmed real memory');

    const revoked = await restarted.revoke(context, {
      agentInstanceId: 'work',
      bindingId: bound.value.bindingId,
      bindingVersion: bound.value.bindingVersion,
    });
    expect(revoked.status).toBe('ok');
    const denied = await restarted.prepare(context, { ...target, text: 'must not land' });
    expect(denied.status).not.toBe('ok');
    expect(await readNotes()).toBe('existing line\nconfirmed real memory\n');
    await restarted.dispose();
  });
});
