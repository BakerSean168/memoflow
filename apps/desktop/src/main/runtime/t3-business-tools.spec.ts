import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalVaultRuntime } from '@memoflow/repository/electron';
import { createSchedulePowerSyncModule } from '@memoflow/schedule';
import { createSchedulerPowerSyncRepositories } from '@memoflow/scheduler';
import {
  PowerSyncRelationRepository,
  RelationService,
  CreateRelationReqSchema,
} from '@memoflow/relation';
import { KnowledgeDocumentIdSchema } from '@memoflow/repository-contracts';
import { createRoutinePowerSyncRepositories } from '@memoflow/routine';
import {
  createInMemoryRoutineRuntimeContextStore,
  createRoutineConfigurationQueryService,
} from '@memoflow/routine/routine-runtime';
import type { NotificationInboxPort } from '@memoflow/notification';
import { DesktopKnowledgeSourceAdapter } from '../modules/ai/desktop-knowledge-source.adapter';
import { DesktopKnowledgeNotePersistenceAdapter } from '../modules/ai/desktop-knowledge-note-persistence.adapter';
import { LocalVaultKnowledgeDocumentRefResolver } from '../modules/relation/local-vault-knowledge-document-ref.resolver';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionLocalRepository } from '@memoflow/ai';
import { GatewayGoalReceiptSchema } from '@memoflow/agent-gateway';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import { createT3BusinessTools, type T3BusinessCaller } from './t3-business-tools';
import { routineNotificationToolNames } from './t3-routine-notification-tools';

const identityId = 'IdentityId_00000000-0000-4000-8000-000000000001';
const input = { idempotencyKey: 'create-1', goal: { name: 'Original' } };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const isActive = vi.fn(() => true);
  const ask = vi.fn(async (_operationId: string) => 'allow' as const);
  const controller = new AbortController();
  const caller: T3BusinessCaller = {
    agentId: 'provider-1',
    threadId: 'thread-1',
    runId: 'run-1',
    signal: controller.signal,
    ask,
  };
  const bind = vi.fn();
  const listRelevantNotes = vi.fn(async () => []);
  const listSchedules = vi.fn(async () => ({ items: [], hasMore: false }));
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive,
    time: {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    },
    knowledge: {
      listRelevantNotes,
      getNoteById: vi.fn(),
      getNoteBySource: vi.fn(),
    },
    knowledgeNoteWrites: { writeKnowledgeNote: vi.fn() },
    bindKnowledgeNote: { bind, ensureIdentity: vi.fn() },
    schedules: { listSchedules, getSchedule: vi.fn() },
  });
  return {
    ...tools,
    bind,
    db,
    sql,
    isActive,
    caller,
    ask,
    controller,
    listRelevantNotes,
    listSchedules,
  };
}

async function ownerFixture() {
  const { db, sql, caller, isActive } = fixture();
  const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-owners-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'vault');
  await mkdir(directory);
  const vault = createLocalVaultRuntime({
    bindingFilePath: join(root, 'binding.json'),
    writeLedgerFilePath: join(root, 'ledger.json'),
    localProfileId: 'p_fixture',
    platform: { selectDirectory: async () => directory, openExternal: async () => {} },
  });
  cleanups.push(() => vault.dispose());
  const schedules = createSchedulePowerSyncModule(
    db,
    createSchedulerPowerSyncRepositories(db).leaseCoordinator,
  ).eventApi;
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive,
    schedules,
    time: {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    },
    knowledge: new DesktopKnowledgeSourceAdapter(vault),
    knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
  });
  await writeFile(join(directory, 'Ordinary.md'), '# Fixture\n\nIsolated Markdown');
  return { ...tools, sql, caller, vault, directory };
}

describe('T3 built-in business tools', () => {
  it('reads a real ordinary note only after binding and checks an approved write on disk', async () => {
    const { invoke, caller, vault, directory } = await ownerFixture();
    const search = () => invoke('knowledge_search', { query: 'Isolated' }, caller);
    await expect(search()).resolves.toEqual({ items: [] });
    await vault.selectVault();
    const { items } = await search();
    expect(items).toMatchObject([{ documentId: null, path: 'Ordinary.md' }]);
    const [{ source }] = items as { source: unknown }[];
    await expect(invoke('knowledge_get', { source }, caller)).resolves.toMatchObject({
      note: { content: '# Fixture\n\nIsolated Markdown' },
    });
    const note = { relativePath: 'Created.md', contentMarkdown: 'Verified on disk' };
    await expect(
      invoke('knowledge_note_create', note, { ...caller, ask: async () => 'deny' }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await expect(readFile(join(directory, note.relativePath))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(invoke('knowledge_note_create', note, caller)).resolves.toMatchObject({
      created: true,
    });
    expect(await readFile(join(directory, note.relativePath), 'utf8')).toContain(
      note.contentMarkdown,
    );
  });

  it('uses the Calendar owner for an approved write, range query and detail read', async () => {
    const { invoke, caller, sql } = await ownerFixture();
    const range = { kind: 'Timed', start: 1800000000000, end: 1800003600000 };
    const { id } = await invoke('schedule_create', { name: 'Review', range }, caller);
    expect(
      sql.prepare('SELECT identity_id FROM schedules WHERE id = ?').get(String(id)),
    ).toMatchObject({ identity_id: identityId });
    await expect(
      invoke('schedule_list', { startTime: range.start, endTime: range.end }, caller),
    ).resolves.toMatchObject({ items: [{ id, title: 'Review', range }] });
    await expect(invoke('schedule_get', { id }, caller)).resolves.toMatchObject({
      schedule: { id, title: 'Review', range },
    });
  });
  it('publishes owner input schemas and only tools backed by the profile', async () => {
    const { definitions, invoke, caller, listRelevantNotes, listSchedules, ask } = fixture();
    const names = definitions.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'goal_get',
        'goal_create',
        'goal_update',
        'task_plan_create',
        'schedule_list',
        'knowledge_search',
        'knowledge_get',
      ]),
    );
    expect(names).not.toContain('schedule_create');
    expect(names).toEqual(
      expect.arrayContaining([
        'knowledge_note_create',
        'knowledge_note_update',
        'knowledge_note_bind',
      ]),
    );
    expect(
      names.every((name) => /^(goal|task|schedule|knowledge|workspace|relation)_/.test(name)),
    ).toBe(true);
    expect(definitions.find((tool) => tool.name === 'goal_create')).toMatchObject({
      readOnly: false,
      inputSchema: {
        type: 'object',
        required: expect.arrayContaining(['goal', 'idempotencyKey']),
      },
    });
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).resolves.toEqual({
      items: [],
    });
    expect(listRelevantNotes).toHaveBeenCalledWith(identityId, 'notes', 10);
    await expect(
      invoke('knowledge_get', { documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440521' }, caller),
    ).resolves.toEqual({ note: null });
    await invoke('schedule_list', { startTime: 0, endTime: 10 }, caller);
    expect(listSchedules).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ identityId }),
      expect.anything(),
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it('requires live tab approval before enumeration and checks each owner independently', async () => {
    const { invoke, caller, db } = fixture();
    const id = GatewayGoalReceiptSchema.parse(await invoke('goal_create', input, caller)).result
      .goalId;
    const snapshot = vi.fn(async () => [{ kind: 'goal' as const, id }]);
    const live = {
      ...caller,
      workspace: { isLive: (thread: string) => thread === caller.threadId, snapshot },
    };
    await expect(
      invoke('workspace_list_tabs', {}, { ...live, ask: async () => 'deny' }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await expect(invoke('workspace_get_active_tab', { windowId: 1 }, live)).rejects.toThrow(
      'VALIDATION_ERROR',
    );
    await expect(
      invoke('workspace_get_active_tab', {}, { ...live, threadId: 'other' }),
    ).rejects.toThrow('FORBIDDEN');
    expect(snapshot).not.toHaveBeenCalled();
    await expect(invoke('workspace_get_active_tab', {}, live)).resolves.toEqual({
      tabs: [{ kind: 'goal', id, name: 'Original', source: 'tab' }],
    });
    await new PermissionLocalRepository(db).saveRule(identityId, {
      id: 'deny-goal',
      agentId: caller.agentId,
      object: 'goal',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('workspace_list_tabs', {}, live)).rejects.toThrow('PERMISSION_DENIED');
  });

  it('commits through Goal, replays the receipt and edits against the returned version', async () => {
    const { invoke, caller, ask, sql } = fixture();
    const first = GatewayGoalReceiptSchema.parse(await invoke('goal_create', input, caller));
    expect(await invoke('goal_create', input, caller)).toEqual(first);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 1,
    });
    const edit = {
      idempotencyKey: 'edit-1',
      goalId: first.result.goalId,
      changes: { expectedVersion: first.result.goalVersion, name: 'Edited' },
    };
    await expect(invoke('goal_update', edit, caller)).resolves.toMatchObject({
      result: { goalVersion: first.result.goalVersion + 1 },
    });
    await expect(invoke('goal_get', { id: first.result.goalId }, caller)).resolves.toMatchObject({
      goal: { name: 'Edited' },
    });
    await expect(
      invoke('goal_update', { ...edit, idempotencyKey: 'stale' }, caller),
    ).rejects.toThrow('CONFLICT');
    expect(ask).toHaveBeenCalledWith('goal.create');
    expect(ask).toHaveBeenCalledWith('goal.update');
  });

  it('fails closed on missing confirmation, denial, read-only policy and identity injection', async () => {
    const { invoke, caller, ask, db, sql } = fixture();
    await expect(invoke('goal_create', input, { ...caller, ask: undefined })).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    await expect(
      invoke('goal_create', input, { ...caller, ask: async () => 'deny' }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await expect(
      invoke('goal_create', { ...input, identityId: 'another' }, caller),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(invoke('ai_conversation_list', {}, caller)).rejects.toThrow('FORBIDDEN');
    await new PermissionLocalRepository(db).saveSettings(identityId, {
      preset: 'read_only',
      revision: 1,
      agentPresets: {},
    });
    await expect(invoke('goal_create', input, caller)).rejects.toThrow('PERMISSION_DENIED');
    expect(ask).not.toHaveBeenCalled();
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
  });

  it('keeps Goal intent checks and Task writes in their owning modules', async () => {
    const { invoke, caller, ask, sql } = fixture();
    await expect(
      invoke('goal_create', input, {
        ...caller,
        goalIntent: '帮我备战 2027 年考研，目标北京大学',
      }),
    ).rejects.toThrow('GOAL_CLARIFICATION_REQUIRED');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
    await expect(
      invoke(
        'task_plan_create',
        {
          idempotencyKey: 'task',
          plan: {
            name: 'Read a book',
            importance: 'Moderate',
            schedule: {
              kind: 'OneTime',
              date: new Date().toISOString().slice(0, 10),
              timing: { kind: 'AllDay' },
            },
          },
        },
        caller,
      ),
    ).resolves.toMatchObject({ receiptId: expect.any(String) });
    expect(ask).toHaveBeenCalledWith('task.plan.create');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM task_plans').get()).toMatchObject({ n: 1 });
  });

  it('checks the calendar owner before listing schedules', async () => {
    const { invoke, caller, db, listSchedules } = fixture();
    const permissions = new PermissionLocalRepository(db);
    await permissions.saveRule(identityId, {
      id: 'deny-calendar',
      agentId: caller.agentId,
      object: 'schedule',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('schedule_list', { startTime: 0, endTime: 10 }, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    expect(listSchedules).not.toHaveBeenCalled();
    expect(await permissions.listAudit(identityId)).toMatchObject([
      { operationId: 'schedule.read', decision: 'deny' },
    ]);
    await permissions.removeRule(identityId, 'deny-calendar');
    await expect(
      invoke('schedule_list', { startTime: 0, endTime: 10 }, caller),
    ).resolves.toMatchObject({ items: [] });
  });

  it('denies an approval after revocation and keeps only attribution in the audit', async () => {
    const { invoke, caller, db, sql } = fixture();
    const permissions = new PermissionLocalRepository(db);
    await expect(
      invoke('goal_create', input, {
        ...caller,
        requestId: 'revoke-1',
        goalIntent: 'private prompt',
        ask: async () => {
          await permissions.saveSettings(identityId, {
            preset: 'read_only',
            revision: 1,
            agentPresets: {},
          });
          return 'allow';
        },
      }),
    ).rejects.toThrow('PERMISSION_DENIED');
    const audit = await permissions.listAudit(identityId);
    expect(audit).toMatchObject([
      {
        requestId: 'revoke-1',
        runId: caller.runId,
        agentId: caller.agentId,
        conversationId: caller.threadId,
        decision: 'deny',
        execution: 'not_started',
      },
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/private prompt|Original/);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
  });

  it('keeps a timed-out approval separate from a concurrent successful write', async () => {
    const { invoke, caller, db, sql } = fixture();
    const pending = Promise.withResolvers<'timeout'>();
    const requested = Promise.withResolvers<void>();
    const denied = invoke('goal_create', input, {
      ...caller,
      requestId: 'first',
      ask: () => {
        requested.resolve();
        return pending.promise;
      },
    });
    await requested.promise;
    try {
      await invoke(
        'goal_create',
        { ...input, idempotencyKey: 'other' },
        {
          ...caller,
          threadId: 'thread-2',
          runId: 'run-2',
          requestId: 'second',
        },
      );
    } finally {
      pending.resolve('timeout');
    }
    await expect(denied).rejects.toThrow('PERMISSION_DENIED');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 1 });
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          requestId: 'first',
          runId: 'run-1',
          decidedBy: 'timeout',
          execution: 'not_started',
        }),
        expect.objectContaining({
          requestId: 'second',
          runId: 'run-2',
          conversationId: 'thread-2',
          execution: 'succeeded',
        }),
      ]),
    );
  });

  it('does not return an invalid binding receipt to T3', async () => {
    const { invoke, caller, bind } = fixture();
    bind.mockResolvedValueOnce({ privateBody: 'not a receipt' });
    await expect(
      invoke(
        'knowledge_note_bind',
        {
          goalId: 'IGoalId_550e8400-e29b-41d4-a716-446655440000',
          requestId: 'bind-1',
          candidate: { bindingId: 'vault', relativePath: 'Test.md', contentHash: 'a'.repeat(64) },
        },
        caller,
      ),
    ).rejects.toThrow('INTERNAL_ERROR');
    expect(bind).toHaveBeenCalledOnce();
  });

  it('rejects incomplete binding and empty search input before dispatch', async () => {
    const { invoke, caller } = fixture();
    await expect(invoke('knowledge_note_bind', {}, caller)).rejects.toThrow('VALIDATION_ERROR');
    await expect(invoke('knowledge_search', { query: '' }, caller)).rejects.toThrow(
      'VALIDATION_ERROR',
    );
  });

  it('rejects a late approval after a profile change and suppresses aborted reads', async () => {
    const { invoke, caller, sql, controller, isActive, listRelevantNotes } = fixture();
    await expect(
      invoke('goal_create', input, {
        ...caller,
        ask: async () => {
          isActive.mockReturnValue(false);
          return 'allow';
        },
      }),
    ).rejects.toThrow('FORBIDDEN');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
    isActive.mockReturnValue(true);
    listRelevantNotes.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).rejects.toThrow(
      'FORBIDDEN',
    );
  });

  it('lists explicitly linked Goal and Task notes through the relation owner and hides unreadable peers', async () => {
    const { db, sql, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-linked-notes-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'vault');
    await mkdir(directory);
    const vault = createLocalVaultRuntime({
      bindingFilePath: join(root, 'binding.json'),
      writeLedgerFilePath: join(root, 'ledger.json'),
      localProfileId: 'p_fixture',
      platform: { selectDirectory: async () => directory, openExternal: async () => {} },
    });
    cleanups.push(() => vault.dispose());
    const notePath = join(directory, 'Linked.md');
    await writeFile(notePath, '---\ntitle: Linked\n---\n\n# Linked\n');
    const snapshot = await vault.selectVault();
    // A note needs its durable document identity before a relation can target it.
    const identity = await vault.ensureStableDocumentIdentity({
      bindingId: snapshot!.binding.id,
      relativePath: 'Linked.md',
      expectedContentHash: createHash('sha256')
        .update(await readFile(notePath, 'utf8'))
        .digest('hex'),
    });
    const noteId = KnowledgeDocumentIdSchema.parse(identity.documentId);
    const relationService = new RelationService(new PowerSyncRelationRepository(db));
    const { invoke, definitions } = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: {
        getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
      },
      knowledge: new DesktopKnowledgeSourceAdapter(vault),
      knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
      relations: {
        service: relationService,
        knowledge: new LocalVaultKnowledgeDocumentRefResolver(vault),
      },
    });
    const caller: T3BusinessCaller = {
      agentId: 'agent',
      threadId: 'thread',
      runId: 'run',
      signal: new AbortController().signal,
      ask: async () => 'allow',
    };
    const goalId = GatewayGoalReceiptSchema.parse(
      await invoke(
        'goal_create',
        { idempotencyKey: 'linked-goal', goal: { name: 'Linked goal' } },
        caller,
      ),
    ).result.goalId;
    const taskId = 'ITaskPlanId_00000000-0000-4000-8000-000000000777';
    sql
      .prepare(
        "INSERT INTO task_plans(id,identity_id,name,status,outcome,completion_policy,importance,schedule,version,created_at,updated_at) VALUES(?,?,'Linked task','Active','Open','AllowCorrection','Moderate',?,1,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')",
      )
      .run(
        taskId,
        identityId,
        JSON.stringify({ kind: 'OneTime', date: '2026-11-02', timing: { kind: 'AllDay' } }),
      );
    const link = (subject: unknown, object: unknown) =>
      relationService.add(
        identityId,
        CreateRelationReqSchema.parse({ subject, relationType: 'related', object }),
      );
    const goalEdge = await link(
      { type: 'goal', id: goalId },
      { type: 'note', id: identity.documentId },
    );
    const taskEdge = await link(
      { type: 'task', id: taskId },
      { type: 'note', id: identity.documentId },
    );
    // A real edge to a note this Vault cannot resolve must be stored but hidden.
    await link(
      { type: 'goal', id: goalId },
      { type: 'note', id: 'kdoc_00000000-0000-4000-8000-0000000000ff' },
    );
    expect(
      sql.prepare('SELECT COUNT(*) AS n FROM relations WHERE subject_id = ?').get(goalId),
    ).toMatchObject({ n: 2 });

    expect(definitions.map((tool) => tool.name)).toContain('relation_neighbors');
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'goal', id: goalId }, targetType: 'knowledge' },
        caller,
      ),
    ).resolves.toMatchObject({
      items: [
        {
          relationId: goalEdge.id,
          relationType: 'related',
          direction: 'outgoing',
          targetNode: { type: 'knowledge', id: identity.documentId },
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'task', id: taskId }, targetType: 'knowledge' },
        caller,
      ),
    ).resolves.toMatchObject({
      items: [
        {
          relationId: taskEdge.id,
          targetNode: { type: 'knowledge', id: identity.documentId },
        },
      ],
    });
    const reverse = await invoke(
      'relation_neighbors',
      { node: { type: 'knowledge', id: identity.documentId }, direction: 'incoming' },
      caller,
    );
    expect(reverse.items.map((item) => item.targetNode)).toEqual(
      expect.arrayContaining([
        { type: 'goal', id: goalId },
        { type: 'task', id: taskId },
      ]),
    );
    expect(reverse.items.every((item) => item.direction === 'incoming')).toBe(true);
    // No matching relation type is an explicit empty page, never a guessed edge.
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'goal', id: goalId }, relationType: 'depends_on' },
        caller,
      ),
    ).resolves.toMatchObject({ items: [], hasMore: false });

    await new PermissionLocalRepository(db).saveRule(identityId, {
      id: 'deny-relation',
      agentId: caller.agentId,
      object: 'relation',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(
      invoke('relation_neighbors', { node: { type: 'goal', id: goalId } }, caller),
    ).rejects.toThrow('PERMISSION_DENIED');
  });

  it('opens a linked business note by stable document id with controlled read and explicit denial', async () => {
    const { db, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-open-linked-note-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'vault');
    await mkdir(directory);
    const vault = createLocalVaultRuntime({
      bindingFilePath: join(root, 'binding.json'),
      writeLedgerFilePath: join(root, 'ledger.json'),
      localProfileId: 'p_fixture',
      platform: { selectDirectory: async () => directory, openExternal: async () => {} },
    });
    cleanups.push(() => vault.dispose());
    const notePath = join(directory, 'Linked.md');
    const body = '---\ntitle: Linked\n---\n\n# Linked\n\n受控正文';
    await writeFile(notePath, body);
    const snapshot = await vault.selectVault();
    const identity = await vault.ensureStableDocumentIdentity({
      bindingId: snapshot!.binding.id,
      relativePath: 'Linked.md',
      expectedContentHash: createHash('sha256')
        .update(await readFile(notePath, 'utf8'))
        .digest('hex'),
    });
    const noteId = KnowledgeDocumentIdSchema.parse(identity.documentId);
    const relationService = new RelationService(new PowerSyncRelationRepository(db));
    const { invoke } = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: {
        getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
      },
      knowledge: new DesktopKnowledgeSourceAdapter(vault),
      knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
      relations: {
        service: relationService,
        knowledge: new LocalVaultKnowledgeDocumentRefResolver(vault),
      },
    });
    const caller: T3BusinessCaller = {
      agentId: 'agent',
      threadId: 'thread',
      runId: 'run',
      signal: new AbortController().signal,
      ask: async () => 'allow',
    };
    const goalId = GatewayGoalReceiptSchema.parse(
      await invoke(
        'goal_create',
        { idempotencyKey: 'open-linked-goal', goal: { name: 'Linked goal' } },
        caller,
      ),
    ).result.goalId;
    // A Goal with no stored edge answers an explicit empty page, never a text guess.
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'goal', id: goalId }, targetType: 'knowledge' },
        caller,
      ),
    ).resolves.toMatchObject({ items: [], hasMore: false, nextCursor: null });
    await relationService.add(
      identityId,
      CreateRelationReqSchema.parse({
        subject: { type: 'goal', id: goalId },
        relationType: 'related',
        object: { type: 'note', id: identity.documentId },
      }),
    );
    const searched = await invoke('knowledge_search', { query: '受控正文' }, caller);
    expect(searched.items).toMatchObject([{ documentId: noteId, path: 'Linked.md' }]);
    const linked = await invoke(
      'relation_neighbors',
      { node: { type: 'goal', id: goalId }, targetType: 'knowledge' },
      caller,
    );
    expect(linked.items).toMatchObject([{ targetNode: { type: 'knowledge', id: noteId } }]);
    const [{ targetNode }] = linked.items as { targetNode: { id: string } }[];
    const opened = await invoke('knowledge_get', { documentId: targetNode!.id }, caller);
    expect(opened.note).toMatchObject({
      documentId: noteId,
      path: 'Linked.md',
      partial: false,
      source: { bindingId: snapshot!.binding.id, relativePath: 'Linked.md' },
    });
    expect((opened.note as { content: string }).content).toContain('受控正文');
    const permissions = new PermissionLocalRepository(db);
    await permissions.saveRule(identityId, {
      id: 'deny-knowledge-read',
      agentId: caller.agentId,
      object: 'knowledge',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('knowledge_get', { documentId: targetNode!.id }, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    await expect(invoke('knowledge_search', { query: '受控正文' }, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    expect(await permissions.listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId: 'knowledge.get', decision: 'deny' }),
        expect.objectContaining({ operationId: 'knowledge.search', decision: 'deny' }),
      ]),
    );
  });
});

const routineId = '5b5d8a2b-9934-4be8-8e07-3f62ed122e15';
const notificationFact = {
  id: 'notification-1',
  workflowKey: 'routine',
  topic: 'routine',
  title: 'Review',
  content: 'body',
  type: 'Info',
  category: 'System',
  importance: 'Moderate',
  urgency: 'Low',
  isRead: false,
  readAt: null,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
  version: 1,
  relatedEntityType: null,
  relatedEntityId: null,
};

/** Owner-port stub: the wiring, the scope and the receipt contract are under test. */
function notificationInbox(): NotificationInboxPort {
  return {
    createNotification: vi.fn(async () => ({ ok: true, data: notificationFact })),
    listNotifications: vi.fn(async () => ({
      ok: true,
      data: { items: [notificationFact], total: 1 },
    })),
    getNotification: vi.fn(async () => ({ ok: true, data: notificationFact })),
    getUnreadCount: vi.fn(async () => ({ ok: true, data: { count: 3 } })),
    getPreferences: vi.fn(async () => ({
      ok: true,
      data: {
        globalChannels: {},
        workflowOverrides: {},
        quietHours: null,
        version: 1,
        updatedAt: 1,
      },
    })),
    markAsRead: vi.fn(async () => ({
      ok: true,
      data: { ...notificationFact, isRead: true, readAt: 2 },
    })),
    markAsUnread: vi.fn(async () => ({ ok: true, data: notificationFact })),
    updatePreferences: vi.fn(async () => ({
      ok: true,
      data: {
        globalChannels: {},
        workflowOverrides: {},
        quietHours: null,
        version: 2,
        updatedAt: 2,
      },
    })),
  } as unknown as NotificationInboxPort;
}

function routineFixture() {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const repositories = createRoutinePowerSyncRepositories(db);
  // The host-selected Routine projection: the same live query the desktop
  // Routine runtime owns, not a second divergent owner.
  const routineQuery = createRoutineConfigurationQueryService({
    occurrenceTruthStore: repositories.routineOccurrenceTruthStore,
    routineProfileStore: repositories.routineProfileStore,
    routinePreferencesStore: repositories.routinePreferencesStore,
    runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
    temporaryOverrideStore: repositories.routineTemporaryOverrideStore,
    localRuntimeAvailable: true,
  });
  const notifications = notificationInbox();
  const isActive = vi.fn(() => true);
  const ask = vi.fn(async (_operationId: string) => 'allow' as const);
  const caller: T3BusinessCaller = {
    agentId: 'provider-1',
    threadId: 'thread-1',
    runId: 'run-1',
    signal: new AbortController().signal,
    ask,
  };
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive,
    time: {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    },
    routineQuery,
    notifications,
  });
  return { ...tools, db, sql, ask, caller, isActive, routineQuery, notifications };
}

describe('T3 Routine and Notification business tools', () => {
  it('publishes the isolated Routine and Notification tool set on the business surface', () => {
    const { definitions } = routineFixture();
    const names = definitions.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...routineNotificationToolNames]));
    expect(names.filter((name) => name.startsWith('routine_'))).toHaveLength(8);
    expect(names.filter((name) => name.startsWith('notification_'))).toHaveLength(7);
    // The deliberately unopened surfaces stay unopened: no action execution,
    // no external send and no permanent notification deletion.
    expect(names).not.toContain('notification_execute_action');
    expect(names).not.toContain('notification_send_external');
    expect(names).not.toContain('notification_delete');
    expect(definitions.find((tool) => tool.name === 'routine_get')).toMatchObject({
      readOnly: true,
    });
    expect(definitions.find((tool) => tool.name === 'routine_delete')).toMatchObject({
      readOnly: false,
    });
    expect(definitions.find((tool) => tool.name === 'notification_mark_read')).toMatchObject({
      readOnly: false,
    });
  });

  it('removes both tool families when the host selects no owner port', () => {
    const { definitions } = fixture();
    const names = definitions.map((tool) => tool.name);
    expect(names).not.toContain('routine_get');
    expect(names).not.toContain('routine_create');
    expect(names).not.toContain('notification_list');
    expect(names).not.toContain('notification_mark_read');
  });

  it('reads an owned Routine through the real owner projection', async () => {
    const { invoke, caller, sql } = routineFixture();
    sql
      .prepare(
        `INSERT INTO routine_definitions(id, identity_id, name, description, enabled, trigger_json, version, created_at, updated_at)
         VALUES (?, ?, 'Review', NULL, 1, NULL, 1, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z')`,
      )
      .run(routineId, identityId);
    await expect(invoke('routine_get', { id: routineId }, caller)).resolves.toMatchObject({
      routine: { id: routineId, name: 'Review' },
    });
    await expect(invoke('routine_list', {}, caller)).resolves.toMatchObject({
      items: [{ id: routineId }],
    });
    await expect(invoke('routine_get', { id: `${routineId}x` }, caller)).rejects.toThrow(
      'VALIDATION_ERROR',
    );
  });

  it('creates an owned Routine through the confirmed owner write', async () => {
    const { invoke, caller, ask, sql } = routineFixture();
    await expect(
      invoke(
        'routine_create',
        {
          idempotencyKey: 'routine-create-1',
          name: 'Review',
          trigger: {
            type: 'WallClock',
            localTime: '09:00',
            timeZone: 'Asia/Shanghai',
            startDate: '2026-12-23',
          },
        },
        caller,
      ),
    ).resolves.toMatchObject({ receiptId: expect.any(String) });
    expect(ask).toHaveBeenCalledWith('routine.create');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM routine_definitions').get()).toMatchObject({
      n: 1,
    });
  });

  it('keeps a permanent Routine delete on the high-risk confirmation path', async () => {
    const { invoke, caller, ask, db, sql } = routineFixture();
    sql
      .prepare(
        `INSERT INTO routine_definitions(id, identity_id, name, description, enabled, trigger_json, version, created_at, updated_at)
         VALUES (?, ?, 'Review', NULL, 1, NULL, 1, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z')`,
      )
      .run(routineId, identityId);
    await expect(
      invoke(
        'routine_delete',
        { idempotencyKey: 'routine-delete-1', routineId, expectedVersion: 1 },
        caller,
      ),
    ).resolves.toMatchObject({ result: { routineId } });
    expect(ask).toHaveBeenCalledWith('routine.delete_permanent');
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId: 'routine.delete_permanent', decision: 'allow' }),
      ]),
    );
    sql
      .prepare(
        `INSERT INTO routine_definitions(id, identity_id, name, description, enabled, trigger_json, version, created_at, updated_at)
         VALUES (?, ?, 'Review', NULL, 1, NULL, 1, '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z')`,
      )
      .run(routineId, identityId);
    await expect(
      invoke(
        'routine_delete',
        { idempotencyKey: 'routine-delete-2', routineId, expectedVersion: 1 },
        { ...caller, ask: async () => 'deny' },
      ),
    ).rejects.toThrow('PERMISSION_DENIED');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM routine_definitions').get()).toMatchObject({
      n: 1,
    });
  });

  it('reads owned notifications and marks them read through the inbox owner', async () => {
    const { invoke, caller, ask, notifications } = routineFixture();
    await expect(invoke('notification_unread_count', {}, caller)).resolves.toEqual({ count: 3 });
    await expect(invoke('notification_list', {}, caller)).resolves.toMatchObject({
      items: [{ id: 'notification-1' }],
      total: 1,
    });
    await expect(invoke('notification_preferences_get', {}, caller)).resolves.toMatchObject({
      version: 1,
    });
    await expect(
      invoke('notification_mark_read', { id: 'notification-1' }, caller),
    ).resolves.toMatchObject({ id: 'notification-1', isRead: true });
    expect(notifications.markAsRead).toHaveBeenCalledWith('notification-1', identityId);
    expect(ask).toHaveBeenCalledWith('notification.update');
  });

  it('denies a notification read that the owner policy refuses', async () => {
    const { invoke, caller, db } = routineFixture();
    await new PermissionLocalRepository(db).saveRule(identityId, {
      id: 'deny-notification',
      agentId: caller.agentId,
      object: 'notification',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('notification_unread_count', {}, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
  });
});

it.runIf(process.env.MEMOFLOW_T3_SMOKE === '1')(
  'exercises the packaged T3 MCP toolkit via the upstream ACP fixture',
  async () => {
    const { definitions, invoke, sql, vault } = await ownerFixture();
    await vault.selectVault();
    const { pathToFileURL } = await import('node:url');
    const { resolve } = await import('node:path');
    const root = resolve(import.meta.dirname, '../../../../..');
    const { smoke } = await import(
      /* @vite-ignore */ pathToFileURL(resolve(root, 'tools/runtime/t3/smoke.mjs')).href
    );
    const attempts: { intent?: string; rows: number }[] = [];
    await smoke(resolve(root, 'dist/t3'), {
      definitions,
      async invoke(...args: Parameters<typeof invoke>) {
        const [name, , caller] = args;
        try {
          return await invoke(...args);
        } finally {
          if (name === 'goal_create' || name === 'goal_update') {
            const rows = sql.prepare('SELECT COUNT(*) AS n FROM goals').get() as { n: number };
            attempts.push({ intent: caller.goalIntent, rows: rows.n });
          }
        }
      },
    });
    expect(attempts).toEqual([0, 1, 1].map((rows) => ({ intent: 'MemoFlow smoke', rows })));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 1 });
  },
  180000,
);
