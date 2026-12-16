import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalAgentSqlite } from '../../../../testing/local-agent-sqlite';
import { LocalAgentRepository } from './local-agent.repository';

const databases: ReturnType<typeof createLocalAgentSqlite>[] = [];
function database() {
  const db = createLocalAgentSqlite();
  databases.push(db);
  return db;
}
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
});

describe('local Agent persistence with real SQLite', () => {
  const input = {
    driver: 'codex' as const,
    name: 'Codex',
    executablePath: '/bin/codex',
    enabled: true,
    writeScopes: [],
  };
  it('searches past the normal native list cap and paginates literal scoped matches', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner', input);
    const seed = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'literal%中文',
    });
    const template = await store.getConversation('owner', seed.id);
    const insert = async (owner: string, n: number, name: string, status = 'Archived') => {
      const id = '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
      await db.execute(
        'INSERT INTO ai_local_conversations (id, identity_id, record_json) VALUES (?, ?, ?)',
        [id, owner, JSON.stringify({ ...template, id, name, status, updatedAt: 50 })],
      );
      return id;
    };
    for (let n = 0; n < 1000; n++) await insert('owner', n, 'unrelated');
    const low = await insert('owner', 1000, 'literal%中文');
    const high = await insert('owner', 1001, 'literal%中文');
    await insert('owner', 1002, 'literalX中文');
    await insert('other', 1003, 'literal%中文');
    expect((await store.listConversations('owner')).some((row) => row.id === high)).toBe(false);
    const page = await store.searchArchivedTitles('owner', { title: '%中文', limit: 1 });
    expect(page.map((row) => row.id)).toEqual([high]);
    const next = await store.searchArchivedTitles('owner', {
      title: '%中文',
      limit: 2,
      before: { id: high, updatedAt: 50 },
    });
    expect(next.map((row) => row.id)).toEqual([low]);
  });

  it.each(['codex', 'antigravity'] as const)(
    '%s titles survive restart, remain owner-scoped and reject stale automatic writes',
    async (driver) => {
      const db = database();
      const store = new LocalAgentRepository(db);
      const connection = await store.createConnection('owner', {
        ...input,
        driver,
      });
      const conversation = await store.createConversation('owner', {
        connectionId: connection.id,
        modelId: 'model',
        name: '快速对话',
      });
      await store.bindSession('owner', conversation.id, 'native-session', 'account');
      await store.saveMessage(
        'owner',
        {
          id: 'first',
          conversationId: conversation.id,
          role: 'user',
          content: '学习计划',
          createdAt: 1,
        },
        true,
      );
      await store.renameConversation('owner', conversation.id, '学习计划', 1, true);
      await store.renameConversation('owner', conversation.id, '人工标题', 2);
      const restarted = new LocalAgentRepository(db);
      await expect(
        restarted.renameConversation('owner', conversation.id, '迟到的自动标题', 1, true),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(
        restarted.renameConversation('foreign', conversation.id, '外部', 3),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await restarted.getConversation('owner', conversation.id)).toMatchObject({
        name: '人工标题',
        version: 3,
        nativeSessionId: 'native-session',
        accountFingerprint: 'account',
      });
      expect((await restarted.listMessages('owner', conversation.id)).messages[0]?.content).toBe(
        '学习计划',
      );
      await restarted.renameConversation('owner', conversation.id, '重新生成', 3);
      expect((await restarted.listConversations('owner'))[0]).toMatchObject({
        name: '重新生成',
        version: 4,
      });
    },
  );

  it('refuses to resume a custom ACP session after launch args or credential change', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner', {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      executablePath: 'my-acp-agent',
      enabled: true,
      writeScopes: [],
      acpLaunch: {
        args: ['--acp'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_1' },
      },
    });
    const conversation = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });
    await expect(store.resolveConversation('owner', conversation.id)).resolves.toBeDefined();
    const relaunched = await store.updateConnection('owner', connection.id, connection.revision, {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      executablePath: 'my-acp-agent',
      enabled: true,
      writeScopes: [],
      acpLaunch: {
        args: ['--acp', '--verbose'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_1' },
      },
    });
    await expect(store.resolveConversation('owner', conversation.id)).rejects.toMatchObject({
      code: 'LOCAL_AGENT_SESSION_UNAVAILABLE',
    });
    await store.updateConnection('owner', connection.id, relaunched.revision, {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      executablePath: 'my-acp-agent',
      enabled: true,
      writeScopes: [],
      acpLaunch: {
        args: ['--acp'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_2' },
      },
    });
    await expect(store.resolveConversation('owner', conversation.id)).rejects.toMatchObject({
      code: 'LOCAL_AGENT_SESSION_UNAVAILABLE',
    });
  });

  it('persists the WSL distribution locally and cannot resume a session in another distro', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const wsl = { ...input, homePath: '/home/test/.codex', wslDistribution: 'Ubuntu' };
    const connection = await store.createConnection('owner', wsl);
    const chat = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });
    await store.bindSession('owner', chat.id, 'session-ubuntu', 'owner-ubuntu');
    const reopened = new LocalAgentRepository(db);
    await expect(reopened.getConnection('owner', connection.id)).resolves.toMatchObject(wsl);
    const moved = await reopened.updateConnection('owner', connection.id, connection.revision, {
      ...wsl,
      wslDistribution: 'Debian',
    });
    await expect(reopened.resolveConversation('owner', chat.id)).rejects.toMatchObject({
      code: 'LOCAL_AGENT_SESSION_UNAVAILABLE',
    });
    const local = await reopened.updateConnection('owner', connection.id, moved.revision, input);
    expect(local.wslDistribution).toBeUndefined();
  });

  it('persists reversible archive across repository restart without touching messages or native binding', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner', input);
    const conversation = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Keep',
    });
    await store.bindSession('owner', conversation.id, 'native-session', 'account');
    await store.saveMessage(
      'owner',
      {
        id: 'message',
        conversationId: conversation.id,
        role: 'user',
        content: 'history',
        createdAt: 10,
      },
      true,
    );
    const before = await store.getConversation('owner', conversation.id);
    const history = await store.listMessages('owner', conversation.id);
    await store.setConversationStatus('owner', conversation.id, 'Archived');
    const restarted = new LocalAgentRepository(db);
    expect((await restarted.listConversations('owner'))[0]?.status).toBe('Archived');
    await expect(
      restarted.setConversationStatus('foreign', conversation.id, 'Active'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await restarted.setConversationStatus('owner', conversation.id, 'Active');
    expect(await restarted.getConversation('owner', conversation.id)).toEqual({
      ...before,
      status: 'Active',
    });
    expect(await restarted.listMessages('owner', conversation.id)).toEqual(history);
  });

  it('marks an outcome-less incomplete reply interrupted instead of reloading it as success', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner', input);
    const conversation = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Interrupted',
    });
    // Process exit mid-stream: partial reply persisted, no terminal outcome.
    await store.saveMessage(
      'owner',
      {
        id: 'partial',
        conversationId: conversation.id,
        role: 'assistant',
        content: 'half an answer',
        localAgentSource: { connectionId: connection.id, modelId: 'model', runId: 'run-1' },
        createdAt: 1,
      },
      false,
    );
    await store.saveMessage(
      'owner',
      {
        id: 'cancelled',
        conversationId: conversation.id,
        role: 'assistant',
        content: 'stopped',
        runOutcome: { runId: 'run-2', status: 'cancelled' },
        createdAt: 2,
      },
      false,
    );
    const history = await new LocalAgentRepository(db).listMessages('owner', conversation.id);
    expect(history.messages[0]?.runOutcome).toEqual({ runId: 'run-1', status: 'interrupted' });
    // A recorded terminal outcome is never rewritten.
    expect(history.messages[1]?.runOutcome).toEqual({ runId: 'run-2', status: 'cancelled' });
  });

  it('keeps insertion order and the latest 500 items with a frozen or regressing clock after reopening', async () => {
    const db = database();
    let store = new LocalAgentRepository(db);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const connection = await store.createConnection('owner', input);
    const conversation = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });
    const message = (index: number) => ({
      id: String(1000 - index),
      conversationId: conversation.id,
      role: 'assistant' as const,
      content: String(index),
      attachments: [],
      createdAt: Date.now(),
    });
    for (let index = 0; index < 502; index++) {
      if (index === 500) {
        const exact = await store.listMessages('owner', conversation.id);
        expect(exact.incomplete).toBe(false);
        expect(exact.olderBeforeCreatedAt).toBeUndefined();
      }
      if (index === 501) clock.mockReturnValue(1_700_000_000_000);
      await store.saveMessage('owner', message(index), true);
    }
    store = new LocalAgentRepository(db);
    const before = await store.listMessages('owner', conversation.id);
    expect(before.messages.map((item) => item.content)).toEqual(
      Array.from({ length: 500 }, (_, index) => String(index + 2)),
    );
    expect(before.incomplete).toBe(true);
    expect(before.olderBeforeCreatedAt).toBe(before.messages[0]!.createdAt);
    const older = await store.listMessages('owner', conversation.id, before.olderBeforeCreatedAt);
    expect(older.messages.map((item) => item.content)).toEqual(['0', '1']);
    expect(older.olderBeforeCreatedAt).toBeUndefined();
    expect(older.incomplete).toBe(false);
    await expect(
      store.listMessages('other', conversation.id, before.olderBeforeCreatedAt),
    ).rejects.toThrow();
    await store.saveMessage(
      'owner',
      { ...message(2), content: 'updated', createdAt: Date.now() + 999_999 },
      false,
    );
    const after = await store.listMessages('owner', conversation.id);
    expect(after.messages.map((item) => item.id)).toEqual(before.messages.map((item) => item.id));
    expect(after.messages[0]).toMatchObject({
      content: 'updated',
      createdAt: before.messages[0]?.createdAt,
    });
    expect(
      after.messages.every(
        (item, index) => index === 0 || item.createdAt > after.messages[index - 1]!.createdAt,
      ),
    ).toBe(true);
  });

  it.each(['read', 'write'] as const)(
    'migrates legacy ties before the first %s and preserves the old window across restart',
    async (trigger) => {
      const db = database();
      const store = new LocalAgentRepository(db);
      const connection = await store.createConnection('owner', input);
      const conversation = await store.createConversation('owner', {
        connectionId: connection.id,
        modelId: 'model',
        name: 'Legacy',
      });
      await db.execute('UPDATE ai_local_conversations SET record_json = ? WHERE id = ?', [
        JSON.stringify({ ...conversation, historyOrderVersion: undefined }),
        conversation.id,
      ]);
      const timestamp = 1_800_000_000_000;
      const legacy = (index: number) => ({
        id: String(index).padStart(4, '0'),
        conversationId: conversation.id,
        role: 'assistant' as const,
        content: String(index),
        attachments: [],
        createdAt: timestamp,
      });
      // Insert in reverse order: migration must follow the historical timestamp/id order.
      for (let index = 501; index >= 0; index--) {
        const item = legacy(index);
        await db.execute(
          'INSERT INTO ai_local_conversation_items (id, identity_id, conversation_id, created_at, record_json) VALUES (?, ?, ?, ?, ?)',
          [
            item.id,
            'owner',
            conversation.id,
            timestamp,
            JSON.stringify({ ...item, complete: true }),
          ],
        );
      }
      if (trigger === 'write')
        await store.saveMessage('owner', { ...legacy(501), content: 'updated' }, true);
      const history = await store.listMessages('owner', conversation.id);
      expect(history.messages.map((item) => item.id)).toEqual(
        Array.from({ length: 500 }, (_, index) => legacy(index + 2).id),
      );
      expect(history.messages.map((item) => item.createdAt)).toEqual(
        Array.from({ length: 500 }, (_, index) => timestamp + index + 2),
      );
      expect((await store.getConversation('owner', conversation.id)).historyOrderVersion).toBe(1);
      const reopened = new LocalAgentRepository(db);
      expect(await reopened.listMessages('owner', conversation.id)).toEqual(history);
      await reopened.saveMessage('owner', { ...legacy(0), id: 'append', createdAt: 1 }, true);
      expect((await reopened.listMessages('owner', conversation.id)).messages.at(-1)).toMatchObject(
        { id: 'append', createdAt: timestamp + 502 },
      );
    },
  );

  it('rolls back both legacy normalization and its marker when migration fails', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner', input);
    const conversation = await store.createConversation('owner', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Legacy',
    });
    await db.execute('UPDATE ai_local_conversations SET record_json = ? WHERE id = ?', [
      JSON.stringify({ ...conversation, historyOrderVersion: undefined }),
      conversation.id,
    ]);
    for (const id of ['a', 'b']) {
      await db.execute(
        'INSERT INTO ai_local_conversation_items (id, identity_id, conversation_id, created_at, record_json) VALUES (?, ?, ?, ?, ?)',
        [
          id,
          'owner',
          conversation.id,
          10,
          JSON.stringify({
            id,
            conversationId: conversation.id,
            role: 'user',
            content: id,
            attachments: [],
            createdAt: 10,
            complete: true,
          }),
        ],
      );
    }
    const execute = db.execute.bind(db);
    vi.spyOn(db, 'execute').mockImplementation(async (query, values) => {
      if (query.startsWith('UPDATE ai_local_conversations')) throw new Error('write failed');
      return execute(query, values);
    });
    await expect(store.listMessages('owner', conversation.id)).rejects.toThrow('write failed');
    vi.restoreAllMocks();
    expect(
      (await store.getConversation('owner', conversation.id)).historyOrderVersion,
    ).toBeUndefined();
    expect(
      await db.getAll('SELECT created_at FROM ai_local_conversation_items ORDER BY id'),
    ).toEqual([{ created_at: 10 }, { created_at: 10 }]);
    expect(
      (await store.listMessages('owner', conversation.id)).messages.map((item) => item.createdAt),
    ).toEqual([10, 11]);
  });

  it('persists unique immutable slugs per owner and preserves old records', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const legacy = await store.createConnection('owner-a', input);
    const named = await store.createConnection('owner-a', {
      ...input,
      instanceSlug: 'personal-codex',
      accentColor: '#6469da',
    });
    await expect(
      store.createConnection('owner-a', { ...input, instanceSlug: 'personal-codex' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      store.createConnection('owner-b', { ...input, instanceSlug: 'personal-codex' }),
    ).resolves.toMatchObject({ instanceSlug: 'personal-codex' });
    await expect(
      store.updateConnection('owner-a', legacy.id, 1, { ...input, instanceSlug: 'personal-codex' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      store.updateConnection('owner-a', named.id, 1, { ...input, instanceSlug: 'renamed-id' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const updated = await store.updateConnection('owner-a', named.id, 1, {
      ...input,
      name: 'Renamed',
    });
    expect(updated).toMatchObject({
      instanceSlug: 'personal-codex',
      accentColor: '#6469da',
      revision: 2,
    });
    expect(await new LocalAgentRepository(db).getConnection('owner-a', named.id)).toEqual(updated);
    expect(await store.getConnection('owner-a', legacy.id)).toEqual(legacy);
    expect(await store.getDefaultChoice('owner-a')).toEqual({ runtimeKind: 'builtin' });
  });
  it('keeps defaults local and changes no existing conversation binding', async () => {
    const store = new LocalAgentRepository(database());
    expect(await store.getDefaultChoice('owner-a')).toEqual({ runtimeKind: 'builtin' });
    const connection = await store.createConnection('owner-a', input);
    const choice = {
      runtimeKind: 'local_agent' as const,
      connectionId: connection.id,
      modelId: 'model',
    };
    await store.setDefaultChoice('owner-a', choice);
    expect(await store.getDefaultChoice('owner-a')).toEqual(choice);
    expect(await store.getDefaultChoice('owner-b')).toEqual({ runtimeKind: 'builtin' });
    const conversation = await store.createConversation('owner-a', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });
    await store.setDefaultChoice('owner-a', { runtimeKind: 'builtin' });
    expect((await store.getConversation('owner-a', conversation.id)).connectionId).toBe(
      connection.id,
    );
    expect(await store.getDefaultChoice('owner-a')).toEqual({ runtimeKind: 'builtin' });
  });
  it('isolates connections by identity and rejects stale connection edits', async () => {
    const store = new LocalAgentRepository(database());
    const saved = await store.createConnection('owner-a', input);
    expect(await store.listConnections('owner-b')).toEqual([]);
    await expect(store.getConnection('owner-b', saved.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const updated = await store.updateConnection('owner-a', saved.id, saved.revision, {
      ...input,
      name: 'Renamed',
    });
    expect(updated.revision).toBe(2);
    await expect(
      store.updateConnection('owner-a', saved.id, saved.revision, input),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('persists native bindings, refuses another connection configuration and never resurrects deleted history', async () => {
    const db = database();
    const store = new LocalAgentRepository(db);
    const connection = await store.createConnection('owner-a', input);
    const conversation = await store.createConversation('owner-a', {
      connectionId: connection.id,
      modelId: 'model',
      name: 'Chat',
    });
    await store.bindSession('owner-a', conversation.id, 'native-1');
    expect(
      (await new LocalAgentRepository(db).getConversation('owner-a', conversation.id))
        .nativeSessionId,
    ).toBe('native-1');
    await expect(store.getConversation('owner-b', conversation.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await store.updateConnection('owner-a', connection.id, connection.revision, {
      ...input,
      homePath: '/different-account',
    });
    await expect(store.resolveConversation('owner-a', conversation.id)).rejects.toMatchObject({
      code: 'LOCAL_AGENT_SESSION_UNAVAILABLE',
    });
    await store.deleteConversation('owner-a', conversation.id);
    await expect(
      store.saveMessage(
        'owner-a',
        {
          id: 'late',
          conversationId: conversation.id,
          role: 'assistant',
          content: 'late',
          attachments: [],
          createdAt: 1,
        },
        true,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.listConversations('owner-a')).toEqual([]);
    expect(await db.getAll('SELECT * FROM ai_local_conversation_items')).toEqual([]);
  });
});
