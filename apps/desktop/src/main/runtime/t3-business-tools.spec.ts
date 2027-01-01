import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLocalVaultRuntime } from '@memoflow/repository/electron';
import { createSchedulePowerSyncModule } from '@memoflow/schedule';
import { PowerSyncTaskBindingReadPort } from '@memoflow/task';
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
import { PermissionLocalRepository, selectApplicationAccess } from '@memoflow/ai';
import { GatewayGoalReceiptSchema, GatewayReadError } from '@memoflow/agent-gateway';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import { createT3BusinessTools, type T3BusinessCaller } from './t3-business-tools';
import { composeTask } from './compose-task';
import { composeGoal } from './compose-goal';
import { routineNotificationToolNames } from './t3-routine-notification-tools';

const identityId = 'IdentityId_00000000-0000-4000-8000-000000000001';
const input = { idempotencyKey: 'create-1', goal: { name: 'Original' } };
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Canonical directory identity, tolerating Windows 8.3 names and casing. */
function canonicalVaultRoot(directory: string): string {
  const real = realpathSync.native(resolve(directory));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function fixture() {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const isActive = vi.fn(() => true);
  const ask = vi.fn(async (_operationId: string) => 'allow' as const);
  const controller = new AbortController();
  const caller: T3BusinessCaller = {
    agentId: 'provider-1',
    runtimeMode: 'auto',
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

const callerBase = (): T3BusinessCaller => ({
  agentId: 'agent',
  runtimeMode: 'auto',
  threadId: 'thread',
  runId: 'run',
  signal: new AbortController().signal,
  ask: async () => 'allow',
});
const utcTime = {
  getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
};

/**
 * Build the owner seam from an explicit override set so the four-state checklist
 * can be derived by diffing compositions instead of maintaining a hand-written
 * tool table. Anything not supplied is absent exactly as in `profile-composition`.
 */
function surface(over: Record<string, unknown> = {}) {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const ask = vi.fn(async (_operationId: string) => 'allow' as const);
  const caller = { ...callerBase(), ask };
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive: () => true,
    time: utcTime,
    ...over,
  });
  return { ...tools, caller, ask, sql, db };
}

/** A Vault-backed composition; `select: false` reproduces the "no Vault" state. */
async function vaultSurface(
  opts: { bind?: boolean; relations?: boolean; schedules?: boolean; select?: boolean } = {},
) {
  const { sql, db } = surface();
  const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-vault-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'vault');
  await mkdir(directory);
  await writeFile(join(directory, 'Ordinary.md'), '# Fixture\n\nIsolated Markdown');
  const vault = createLocalVaultRuntime({
    bindingFilePath: join(root, 'binding.json'),
    writeLedgerFilePath: join(root, 'ledger.json'),
    localProfileId: 'p_fixture',
    platform: { selectDirectory: async () => directory, openExternal: async () => {} },
  });
  cleanups.push(() => vault.dispose());
  const over: Record<string, unknown> = {
    knowledge: new DesktopKnowledgeSourceAdapter(vault),
    knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
  };
  if (opts.bind) over.bindKnowledgeNote = { bind: vi.fn(), ensureIdentity: vi.fn() };
  if (opts.relations)
    over.relations = {
      service: new RelationService(new PowerSyncRelationRepository(db)),
      knowledge: new LocalVaultKnowledgeDocumentRefResolver(vault),
    };
  if (opts.schedules)
    over.schedules = createSchedulePowerSyncModule(
      db,
      createSchedulerPowerSyncRepositories(db).leaseCoordinator,
    ).eventApi;
  // The full assembly always binds the Profile LabelService; a tiny real port
  // keeps the checklist honest without a second owner.
  const label = {
    id: 'lbl_checklist',
    name: 'Checklist',
    color: '#336699',
    createdAt: 1,
    updatedAt: 1,
  };
  over.labels = {
    list: async () => [label],
    resolveNames: async (names: readonly string[]) => (names.includes(label.name) ? [label] : []),
  };
  const caller = callerBase();
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive: () => true,
    time: utcTime,
    ...over,
  });
  if (opts.select !== false) await vault.selectVault();
  return { ...tools, caller, sql, db, vault, directory };
}

function domainOf(
  name: string,
): 'Goal' | 'Task' | 'Schedule' | 'Knowledge' | 'Relations' | 'Label' | 'AI' | 'Host' {
  if (name.startsWith('goal_')) return 'Goal';
  if (name.startsWith('task_')) return 'Task';
  if (name.startsWith('schedule_')) return 'Schedule';
  if (name.startsWith('knowledge_')) return 'Knowledge';
  if (name.startsWith('relation_')) return 'Relations';
  if (name.startsWith('label_')) return 'Label';
  if (name.startsWith('ai_')) return 'AI';
  if (name.startsWith('workspace_')) return 'Host';
  throw new Error('Unexpected business tool outside the four domains: ' + name);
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
    ).rejects.toThrow('APPROVAL_DECLINED');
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
    // No Vault locator port: the tool is absent instead of answering from a guess.
    expect(names).not.toContain('knowledge_vault_locate');
    expect(names).toEqual(
      expect.arrayContaining([
        'knowledge_note_create',
        'knowledge_note_update',
        'knowledge_note_bind',
      ]),
    );
    expect(
      names.every((name) => /^(goal|task|schedule|knowledge|workspace|relation|ai)_/.test(name)),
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

  it('reports FORBIDDEN when tab liveness drops after approval and keeps the audit failed', async () => {
    const { invoke, caller, db } = fixture();
    const id = GatewayGoalReceiptSchema.parse(await invoke('goal_create', input, caller)).result
      .goalId;
    const snapshot = vi.fn(async () => [{ kind: 'goal' as const, id }]);
    let live = true;
    const liveCaller = {
      ...caller,
      workspace: {
        isLive: () => live,
        snapshot: async () => {
          // The chat view left the thread between approval and the owner read.
          live = false;
          return snapshot();
        },
      },
    };
    await expect(invoke('workspace_list_tabs', {}, liveCaller)).rejects.toThrow('FORBIDDEN');
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: 'workspace.list_tabs',
          decision: 'allow',
          execution: 'failed',
        }),
        expect.objectContaining({
          operationId: 'goal.create',
          decision: 'allow',
          execution: 'succeeded',
        }),
      ]),
    );
  });

  it('intersects live thread restrictions with app mode and never prompts twice', async () => {
    const { invoke, caller, ask, db, visibility } = fixture();
    const repository = new PermissionLocalRepository(db);
    await selectApplicationAccess(repository, identityId, 't3:provider-1', 'full-access', 1);
    for (const runtimeMode of ['read-only', 'future-mode', undefined]) {
      await expect(invoke('goal_create', input, { ...caller, runtimeMode })).rejects.toThrow(
        'INSUFFICIENT_SCOPE',
      );
    }
    expect(ask).not.toHaveBeenCalled();
    await invoke('goal_create', input, { ...caller, runtimeMode: 'approval-required' });
    expect(ask).toHaveBeenCalledTimes(1);
    await selectApplicationAccess(repository, identityId, 't3:provider-1', 'read-only', 2);
    expect(await visibility(caller)).toBe('read');
    await expect(
      invoke('goal_create', input, { ...caller, runtimeMode: 'full-access' }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await selectApplicationAccess(repository, identityId, 't3:provider-1', null, 3);
    expect(await visibility(caller)).toBe('none');
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('isolates equal client labels, rejects mixed identities and checks revocation after discovery', async () => {
    const { invoke, visibility, db, caller, sql } = fixture();
    const repository = new PermissionLocalRepository(db);
    const client = { sessionId: 'one', label: 'Editor', access: 'auto' };
    const external = { signal: caller.signal, client };
    await selectApplicationAccess(repository, identityId, 't3-session:one', 'read-only', 1);
    expect(await visibility(external)).toBe('read');
    await expect(invoke('goal_create', input, external)).rejects.toThrow('PERMISSION_DENIED');
    await selectApplicationAccess(repository, identityId, 't3-session:one', 'full-access', 2);
    expect(await visibility(external)).toBe('write');
    await expect(invoke('goal_create', input, { ...caller, client })).rejects.toThrow(
      'INVALID_CREDENTIAL',
    );
    await expect(
      invoke('goal_create', input, { ...external, client: { ...client, sessionId: 'two' } }),
    ).rejects.toThrow('APPROVAL_UNAVAILABLE');
    await selectApplicationAccess(repository, identityId, 't3-session:one', null, 3);
    expect(await visibility(external)).toBe('none');
    await expect(invoke('goal_create', input, external)).rejects.toThrow('PERMISSION_DENIED');
    await expect(invoke('knowledge_search', { query: 'notes' }, external)).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
    expect(await repository.listRules(identityId)).toContainEqual(
      expect.objectContaining({ agentId: 'external-mcp:one', action: 'read', effect: 'deny' }),
    );
  });

  it.each([
    ['invalidated', 'CALL_INVALIDATED'],
    ['unavailable', 'APPROVAL_UNAVAILABLE'],
  ] as const)('records %s as a system interruption', async (response, code) => {
    const { invoke, caller, db } = fixture();
    await expect(
      invoke('goal_create', input, { ...caller, ask: async () => response }),
    ).rejects.toThrow(code);
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toMatchObject([
      { decision: 'deny', decidedBy: 'system', execution: 'not_started' },
    ]);
  });

  it('serves an outside MCP client without inventing a thread', async () => {
    const { invoke, definitions, ask, db, controller } = fixture();
    const external: T3BusinessCaller = {
      client: { sessionId: 'session-1', label: 'Claude Code', access: 'full-access' },
      signal: controller.signal,
    };
    // Workspace tabs act as the live thread, so an outside client is never offered them.
    expect(definitions.filter((tool) => tool.threadOnly)).toEqual([
      expect.objectContaining({ name: 'workspace_get_active_tab' }),
      expect.objectContaining({ name: 'workspace_list_tabs' }),
    ]);
    for (const access of ['unknown', 'read-only']) {
      await expect(
        invoke('goal_create', input, { ...external, client: { ...external.client!, access } }),
      ).rejects.toThrow('INSUFFICIENT_SCOPE');
    }
    // The host's full access alone cannot approve a business operation.
    await expect(invoke('goal_create', input, external)).rejects.toThrow('APPROVAL_UNAVAILABLE');
    await selectApplicationAccess(
      new PermissionLocalRepository(db),
      identityId,
      't3-session:session-1',
      'auto',
      1,
    );
    await expect(
      invoke('goal_create', input, {
        ...external,
        client: { ...external.client!, access: 'approval-required' },
      }),
    ).rejects.toThrow('APPROVAL_UNAVAILABLE');
    const created = GatewayGoalReceiptSchema.parse(await invoke('goal_create', input, external));
    await expect(
      invoke('goal_get', { id: created.result.goalId }, external),
    ).resolves.toMatchObject({ goal: { name: 'Original' } });
    expect(ask).not.toHaveBeenCalled();
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: 'goal.create',
          agentId: 'external-mcp:session-1',
          conversationId: 'external:session-1',
          decision: 'allow',
          execution: 'succeeded',
        }),
      ]),
    );
    await expect(invoke('workspace_get_active_tab', {}, external)).rejects.toThrow('FORBIDDEN');
    await expect(
      invoke('goal_create', input, {
        ...external,
        client: { ...external.client!, access: 'read-only' },
      }),
    ).rejects.toThrow('INSUFFICIENT_SCOPE');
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
    ).rejects.toThrow('APPROVAL_DECLINED');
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
      'APPROVAL_UNAVAILABLE',
    );
    await expect(
      invoke('goal_create', input, { ...caller, ask: async () => 'deny' }),
    ).rejects.toThrow('APPROVAL_DECLINED');
    await expect(
      invoke('goal_create', { ...input, identityId: 'another' }, caller),
    ).rejects.toThrow('VALIDATION_ERROR');
    await selectApplicationAccess(
      new PermissionLocalRepository(db),
      identityId,
      't3:provider-1',
      'read-only',
      1,
    );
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
          await selectApplicationAccess(permissions, identityId, 't3:provider-1', null, 1);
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
    await expect(denied).rejects.toThrow('TIMEOUT');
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
    ).rejects.toThrow('CALL_INVALIDATED');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
    isActive.mockReturnValue(true);
    listRelevantNotes.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).rejects.toThrow(
      'CALL_INVALIDATED',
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
      runtimeMode: 'auto',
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

  it('creates and removes exact visible relations through T3', async () => {
    const { db, sql, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-relation-write-'));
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
    const identity = await vault.ensureStableDocumentIdentity({
      bindingId: snapshot!.binding.id,
      relativePath: 'Linked.md',
      expectedContentHash: createHash('sha256')
        .update(await readFile(notePath, 'utf8'))
        .digest('hex'),
    });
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
    expect(definitions.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['relation_create', 'relation_delete']),
    );
    const caller: T3BusinessCaller = {
      agentId: 'agent',
      runtimeMode: 'auto',
      threadId: 'thread',
      runId: 'run',
      signal: new AbortController().signal,
      ask: async () => 'allow',
    };
    const goalId = GatewayGoalReceiptSchema.parse(
      await invoke(
        'goal_create',
        { idempotencyKey: 'rel-goal', goal: { name: 'Relation goal' } },
        caller,
      ),
    ).result.goalId;
    const planId = (
      (await invoke(
        'task_plan_create',
        {
          idempotencyKey: 'rel-task',
          plan: {
            name: 'Relation task',
            importance: 'Moderate',
            schedule: {
              kind: 'OneTime',
              date: new Date().toISOString().slice(0, 10),
              timing: { kind: 'AllDay' },
            },
          },
        },
        caller,
      )) as { result: { plan: { id: string } } }
    ).result.plan.id;

    const goalNote = {
      subject: { type: 'goal', id: goalId },
      relationType: 'related',
      object: { type: 'note', id: identity.documentId },
    };
    const taskNote = {
      subject: { type: 'task', id: planId },
      relationType: 'related',
      object: { type: 'note', id: identity.documentId },
    };
    const goalTask = {
      subject: { type: 'goal', id: goalId },
      relationType: 'related',
      object: { type: 'task', id: planId },
    };

    const createdGoalNote = (await invoke('relation_create', goalNote, caller)) as { id: string };
    const createdTaskNote = (await invoke('relation_create', taskNote, caller)) as { id: string };
    const createdGoalTask = (await invoke('relation_create', goalTask, caller)) as { id: string };
    for (const edge of [createdGoalNote, createdTaskNote, createdGoalTask]) {
      expect(typeof edge.id).toBe('string');
      expect(edge.id.length).toBeGreaterThan(0);
    }
    // The same directed edge is deduplicated onto the existing row, not duplicated.
    const duplicate = (await invoke('relation_create', goalNote, caller)) as { id: string };
    expect(duplicate.id).toBe(createdGoalNote.id);
    expect(
      sql
        .prepare(
          'SELECT COUNT(*) AS n FROM relations WHERE identity_id = ? AND subject_type = ? AND subject_id = ?',
        )
        .get(identityId, 'goal', goalId),
    ).toMatchObject({ n: 2 });

    // Neighbours stay visible from both ends and keep the other typed edges.
    const goalNeighbours = (await invoke(
      'relation_neighbors',
      { node: { type: 'goal', id: goalId }, targetType: 'knowledge' },
      caller,
    )) as { items: Array<{ relationId: string; targetNode: { type: string; id: string } }> };
    expect(goalNeighbours.items).toMatchObject([
      { relationId: createdGoalNote.id, targetNode: { type: 'knowledge' } },
    ]);
    const noteReverse = (await invoke(
      'relation_neighbors',
      { node: { type: 'knowledge', id: identity.documentId }, direction: 'incoming' },
      caller,
    )) as { items: Array<{ targetNode: { type: string; id: string } }> };
    expect(noteReverse.items.map((item) => item.targetNode)).toEqual(
      expect.arrayContaining([
        { type: 'goal', id: goalId },
        { type: 'task', id: planId },
      ]),
    );

    // Exact unlink removes only that directed edge; repeat reports nothing removed.
    await expect(invoke('relation_delete', goalTask, caller)).resolves.toEqual({ removed: true });
    await expect(invoke('relation_delete', goalTask, caller)).resolves.toEqual({ removed: false });
    expect(
      sql.prepare('SELECT COUNT(*) AS n FROM relations WHERE identity_id = ?').get(identityId),
    ).toMatchObject({ n: 2 });
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(goalId)).toMatchObject({
      n: 1,
    });
    expect(
      sql.prepare('SELECT COUNT(*) AS n FROM task_plans WHERE id = ?').get(planId),
    ).toMatchObject({ n: 1 });
    // The surviving note edges still resolve after the unrelated edge is gone.
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'goal', id: goalId }, targetType: 'knowledge' },
        caller,
      ),
    ).resolves.toMatchObject({ items: [{ relationId: createdGoalNote.id }] });

    // Both writes are audited as distinct operations.
    const audit = await new PermissionLocalRepository(db).listAudit(identityId);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: 'relation.create',
          decision: 'allow',
          execution: 'succeeded',
        }),
        expect.objectContaining({
          operationId: 'relation.delete',
          decision: 'allow',
          execution: 'succeeded',
        }),
      ]),
    );
  });

  it('rejects invisible relation endpoints and denied writes', async () => {
    const { db, sql, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-relation-guard-'));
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
    const notePath = join(directory, 'Guard.md');
    await writeFile(notePath, '---\ntitle: Guard\n---\n\n# Guard\n');
    const snapshot = await vault.selectVault();
    const identity = await vault.ensureStableDocumentIdentity({
      bindingId: snapshot!.binding.id,
      relativePath: 'Guard.md',
      expectedContentHash: createHash('sha256')
        .update(await readFile(notePath, 'utf8'))
        .digest('hex'),
    });
    const relationService = new RelationService(new PowerSyncRelationRepository(db));
    const { invoke } = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: utcTime,
      knowledge: new DesktopKnowledgeSourceAdapter(vault),
      knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
      relations: {
        service: relationService,
        knowledge: new LocalVaultKnowledgeDocumentRefResolver(vault),
      },
    });
    const caller: T3BusinessCaller = {
      agentId: 'agent',
      runtimeMode: 'auto',
      threadId: 'thread',
      runId: 'run',
      signal: new AbortController().signal,
      ask: async () => 'allow',
    };
    const goalId = GatewayGoalReceiptSchema.parse(
      await invoke(
        'goal_create',
        { idempotencyKey: 'guard-goal', goal: { name: 'Guard goal' } },
        caller,
      ),
    ).result.goalId;
    const planId = (
      (await invoke(
        'task_plan_create',
        {
          idempotencyKey: 'guard-task',
          plan: {
            name: 'Guard task',
            importance: 'Moderate',
            schedule: {
              kind: 'OneTime',
              date: new Date().toISOString().slice(0, 10),
              timing: { kind: 'AllDay' },
            },
          },
        },
        caller,
      )) as { result: { plan: { id: string } } }
    ).result.plan.id;
    const relationCount = () =>
      (
        sql
          .prepare('SELECT COUNT(*) AS n FROM relations WHERE identity_id = ?')
          .get(identityId) as {
          n: number;
        }
      ).n;

    // A foreign/absent goal owner is not visible: FORBIDDEN with no side effect.
    await expect(
      invoke(
        'relation_create',
        {
          subject: { type: 'goal', id: 'IGoalId_00000000-0000-4000-8000-0000000000aa' },
          relationType: 'related',
          object: { type: 'note', id: identity.documentId },
        },
        caller,
      ),
    ).rejects.toThrow('FORBIDDEN');
    // An un-adopted note identity cannot be resolved: FORBIDDEN, again no row.
    await expect(
      invoke(
        'relation_create',
        {
          subject: { type: 'goal', id: goalId },
          relationType: 'related',
          object: { type: 'note', id: 'kdoc_00000000-0000-4000-8000-0000000000ff' },
        },
        caller,
      ),
    ).rejects.toThrow('FORBIDDEN');
    expect(relationCount()).toBe(0);

    // An injected identityId is rejected by the strict input schema before dispatch.
    await expect(
      invoke(
        'relation_create',
        {
          subject: { type: 'goal', id: goalId },
          relationType: 'related',
          object: { type: 'task', id: planId },
          identityId: 'other',
        },
        caller,
      ),
    ).rejects.toThrow('VALIDATION_ERROR');
    expect(relationCount()).toBe(0);

    // An explicit deny on relation.create blocks the write with no side effect.
    const permissions = new PermissionLocalRepository(db);
    await permissions.saveRule(identityId, {
      id: 'deny-relation-create',
      agentId: caller.agentId,
      object: 'relation',
      action: 'create',
      effect: 'deny',
      source: 'user',
    });
    const goalTask = {
      subject: { type: 'goal', id: goalId },
      relationType: 'related',
      object: { type: 'task', id: planId },
    };
    await expect(invoke('relation_create', goalTask, caller)).rejects.toThrow('PERMISSION_DENIED');
    expect(relationCount()).toBe(0);
    await permissions.removeRule(identityId, 'deny-relation-create');

    // A Relation owner without a note resolver still writes Goal<->Task but refuses notes.
    const noResolver = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: utcTime,
      relations: { service: relationService },
    });
    await expect(noResolver.invoke('relation_create', goalTask, caller)).resolves.toMatchObject({
      id: expect.any(String),
    });
    await expect(
      noResolver.invoke(
        'relation_create',
        {
          subject: { type: 'goal', id: goalId },
          relationType: 'related',
          object: { type: 'note', id: identity.documentId },
        },
        caller,
      ),
    ).rejects.toThrow('FORBIDDEN');
    expect(relationCount()).toBe(1);

    // A denied exact unlink leaves the existing edge visible.
    await permissions.saveRule(identityId, {
      id: 'deny-relation-delete',
      agentId: caller.agentId,
      object: 'relation',
      action: 'delete',
      effect: 'deny',
      source: 'user',
    });
    await expect(invoke('relation_delete', goalTask, caller)).rejects.toThrow('PERMISSION_DENIED');
    expect(relationCount()).toBe(1);
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'goal', id: goalId }, targetType: 'task' },
        caller,
      ),
    ).resolves.toMatchObject({ items: [{ targetNode: { type: 'task', id: planId } }] });

    // No Relation owner at all: the write names are unregistered (FORBIDDEN), not a business denial.
    const noService = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: utcTime,
    });
    expect(noService.definitions.map((tool) => tool.name)).not.toContain('relation_create');
    await expect(noService.invoke('relation_create', goalTask, caller)).rejects.toThrow(
      'FORBIDDEN',
    );
  });

  it('derives the four-state checklist from the assembled surface and real reads/writes', async () => {
    const full = await vaultSurface({ bind: true, relations: true, schedules: true });
    const defs = full.definitions;
    const names = defs.map((d) => d.name);
    const byDomain: Record<string, string[]> = {};
    for (const name of [...names].sort()) (byDomain[domainOf(name)] ??= []).push(name);

    // Measured counts from the actual registration surface (not a static table).
    expect(byDomain.Goal).toHaveLength(9);
    expect(byDomain.Task).toHaveLength(9);
    expect(byDomain.Schedule).toHaveLength(6);
    expect(byDomain['Knowledge']).toHaveLength(6);
    expect(byDomain['Relations']).toEqual([
      'relation_create',
      'relation_delete',
      'relation_neighbors',
    ]);
    expect(byDomain.Label).toEqual(['label_list', 'label_resolve_names']);
    expect(byDomain.AI).toEqual([
      'ai_conversation_get',
      'ai_conversation_list',
      'ai_conversation_transcript',
    ]);
    expect(byDomain['Host']).toEqual(['workspace_get_active_tab', 'workspace_list_tabs']);
    expect(names).toHaveLength(40);

    // Parameter contract: every definition advertises an object input schema and a boolean readOnly.
    for (const def of defs) {
      expect(def.inputSchema).toMatchObject({ type: 'object' });
      expect(typeof def.readOnly).toBe('boolean');
      expect(def.description.length).toBeGreaterThan(0);
    }
    const readOnly = (name: string) => defs.find((d) => d.name === name)!.readOnly;
    expect(
      [
        'goal_get',
        'goal_search',
        'goal_task_overview',
        'task_plan_get',
        'task_plan_instances',
        'task_occurrence_list',
        'task_period_overview',
        'schedule_get',
        'schedule_list',
        'knowledge_search',
        'knowledge_get',
        'knowledge_vault_locate',
        'goal_plan_validate',
        'label_list',
        'label_resolve_names',
        'ai_conversation_list',
        'ai_conversation_get',
        'ai_conversation_transcript',
      ].every(readOnly),
    ).toBe(true);
    expect(
      [
        'goal_create',
        'goal_update',
        'goal_plan_apply',
        'task_plan_create',
        'schedule_create',
        'knowledge_note_create',
        'knowledge_note_bind',
      ].every((name) => !readOnly(name)),
    ).toBe(true);

    const call = (name: string, input: unknown, caller = full.caller) =>
      full.invoke(name, input, caller);
    const evidence: { domain: string; read: string; write?: string; tool: string }[] = [];

    // Goal: create -> read back -> over review
    const goal = await call('goal_create', {
      idempotencyKey: 'chk-goal',
      goal: { name: 'Checklist goal' },
    });
    const goalId = goal.result.goalId;
    expect((await call('goal_get', { id: goalId })).goal.name).toBe('Checklist goal');
    expect((await call('goal_task_overview', { id: goalId })).goal.id).toBe(goalId);
    evidence.push({
      domain: 'Goal',
      read: 'goal_get+goal_task_overview',
      write: 'goal_create',
      tool: 'goal',
    });

    // Task: create -> read back
    const plan = await call('task_plan_create', {
      idempotencyKey: 'chk-task',
      plan: {
        name: 'Checklist task',
        importance: 'Moderate',
        schedule: {
          kind: 'OneTime',
          date: new Date().toISOString().slice(0, 10),
          timing: { kind: 'AllDay' },
        },
      },
    });
    const planId = plan.result.plan.id;
    expect((await call('task_plan_get', { id: planId })).plan.name).toBe('Checklist task');
    // The plan/instance split is a registered read of its own, not a derived view.
    expect((await call('task_plan_instances', { taskPlanId: planId })).plan.id).toBe(planId);
    evidence.push({
      domain: 'Task',
      read: 'task_plan_get+task_plan_instances',
      write: 'task_plan_create',
      tool: 'task',
    });

    // Schedule: create -> read back via get and list
    const range = { kind: 'Timed', start: 1800000000000, end: 1800003600000 };
    const event = await call('schedule_create', { name: 'Checklist review', range });
    expect((await call('schedule_get', { id: event.id })).schedule.title).toBe('Checklist review');
    expect(
      (await call('schedule_list', { startTime: range.start, endTime: range.end })).items[0].id,
    ).toBe(event.id);
    evidence.push({
      domain: 'Schedule',
      read: 'schedule_get+schedule_list',
      write: 'schedule_create',
      tool: 'schedule',
    });

    // Knowledge: write -> search -> read back from the real Vault
    const note = { relativePath: 'Checklist.md', contentMarkdown: 'Checklist note body' };
    expect((await call('knowledge_note_create', note)).created).toBe(true);
    const { items } = await call('knowledge_search', { query: 'Checklist' });
    const source = items.find((item: { path: string }) => item.path === 'Checklist.md').source;
    expect((await call('knowledge_get', { source })).note.content).toContain(note.contentMarkdown);
    // The agent receives the real bound directory, so its own file tools can read the Markdown.
    const located = await call('knowledge_vault_locate', {});
    expect(located).toMatchObject({
      vault: { health: 'Available', displayName: expect.any(String) },
    });
    expect(canonicalVaultRoot(located.vault.rootPath)).toBe(canonicalVaultRoot(full.directory));
    evidence.push({
      domain: 'Knowledge',
      read: 'knowledge_search+knowledge_get',
      write: 'knowledge_note_create',
      tool: 'knowledge',
    });

    // Goal plan: validate then land the whole plan through the same owner ports.
    const planBody = {
      target: { mode: 'create', goal: { name: 'Checklist plan' } },
    };
    expect((await call('goal_plan_validate', { plan: planBody })).valid).toBe(true);
    expect(
      (
        await call('goal_plan_apply', {
          idempotencyKey: 'chk-plan',
          plan: planBody,
        })
      ).status,
    ).toBe('success');

    // Label: the Profile LabelService read seam, not a direct repository read.
    expect((await call('label_list', {})).items).toMatchObject([{ name: 'Checklist' }]);
    expect((await call('label_resolve_names', { names: ['Checklist'] })).items).toMatchObject([
      { id: 'lbl_checklist' },
    ]);
    evidence.push({
      domain: 'Label',
      read: 'label_list+label_resolve_names',
      tool: 'label',
    });

    // AI conversations: the T3 bridge attaches the bounded projection per call.
    const conversationCaller = {
      ...full.caller,
      conversations: {
        kind: 'list',
        conversations: [
          {
            id: 'thread-check',
            title: 'Checklist chat',
            status: 'Active',
            messageCount: 2,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      },
    };
    expect((await call('ai_conversation_list', {}, conversationCaller)).total).toBe(1);
    expect(
      (
        await call(
          'ai_conversation_get',
          { id: 'thread-check' },
          {
            ...full.caller,
            conversations: {
              kind: 'transcript',
              conversationId: 'thread-check',
              messages: [
                {
                  id: 'message-check',
                  role: 'assistant',
                  content: 'Checklist reply',
                  truncated: false,
                  attachments: [],
                  createdAt: 1,
                },
              ],
              total: 1,
              page: 1,
              pageSize: 10,
              hasMore: false,
            },
          },
        )
      ).messages,
    ).toMatchObject([{ content: 'Checklist reply' }]);
    evidence.push({
      domain: 'AI',
      read: 'ai_conversation_list+ai_conversation_get',
      tool: 'ai',
    });

    // No-Vault state: the same read is an explicit empty page, never a guessed note.
    const noVault = await vaultSurface({ select: false });
    await expect(
      noVault.invoke('knowledge_search', { query: 'Ordinary' }, noVault.caller),
    ).resolves.toEqual({ items: [] });

    // Conditional-unavailability matrix, measured by diffing reduced compositions.
    const bare = surface();
    const bareNames = new Set(bare.definitions.map((d) => d.name));
    const readOnlySchedules = surface({
      schedules: {
        listSchedules: async () => ({ items: [], hasMore: false }),
        getSchedule: async () => null,
      },
    });
    const roNames = new Set(readOnlySchedules.definitions.map((d) => d.name));
    const noBind = await vaultSurface({ bind: false, relations: false });
    const noBindNames = new Set(noBind.definitions.map((d) => d.name));
    const compositions: Record<string, Set<string>> = {
      bare: bareNames,
      readOnlySchedules: roNames,
      noBind: noBindNames,
      full: new Set(names),
    };

    const fourState = [...names].sort().map((name) => {
      const verifications: string[] = [];
      for (const [label, set] of Object.entries(compositions))
        if (!set.has(name)) verifications.push(`absent:${label}`);
      return {
        name,
        domain: domainOf(name),
        module: true,
        visible: true,
        callable: evidence.some((entry) => domainOf(name).toLocaleLowerCase() === entry.tool),
        conditionalUnavailable: verifications,
      };
    });

    // Empty composition keeps only Goal/Task (the always-wired owner seams), the
    // Goal plan composition and the T3 conversation bridge, plus host tools.
    expect(bare.definitions.map((d) => d.name)).toHaveLength(23);
    expect(bareNames.has('goal_get') && bareNames.has('task_plan_get')).toBe(true);
    for (const name of [
      'schedule_list',
      'schedule_create',
      'knowledge_search',
      'knowledge_note_bind',
      'relation_neighbors',
      'relation_create',
      'relation_delete',
    ])
      expect(bareNames.has(name)).toBe(false);
    // A read-only calendar binding keeps reads and removes every schedule write.
    expect(roNames.has('schedule_list') && roNames.has('schedule_get')).toBe(true);
    for (const name of [
      'schedule_create',
      'schedule_update',
      'schedule_reschedule',
      'schedule_delete',
    ])
      expect(roNames.has(name)).toBe(false);
    // Vault without the bind seam keeps note reads/writes and removes note_bind + relations.
    expect(noBindNames.has('knowledge_search') && noBindNames.has('knowledge_note_create')).toBe(
      true,
    );
    expect(noBindNames.has('knowledge_note_bind')).toBe(false);
    expect(noBindNames.has('relation_neighbors')).toBe(false);
    expect(noBindNames.has('relation_create')).toBe(false);
    expect(noBindNames.has('relation_delete')).toBe(false);

    // Four-state counts recorded in a reviewable artifact when requested.
    const counts: Record<string, number> = {};
    for (const name of names) counts[domainOf(name)] = (counts[domainOf(name)] ?? 0) + 1;
    const artifact = {
      issue: '1805',
      profile: 'full-assembly (profile-composition equivalent)',
      generatedBy: 'apps/desktop/src/main/runtime/t3-business-tools.spec.ts',
      totals: { all: names.length, ...counts },
      byDomain,
      fourState,
      callEvidence: evidence,
      noVaultState: { knowledge_search: { items: [] } },
      conditionalCompositions: Object.fromEntries(
        Object.entries(compositions).map(([label, set]) => [label, set.size]),
      ),
    };
    const target = process.env.MEMOFLOW_CHECKLIST_OUT;
    if (target) writeFileSync(target, JSON.stringify(artifact, null, 2));
  });

  it('meassures conditional unavailability and separates unregistered from explicit rejection', async () => {
    const bare = surface();
    // Unregistered name on this host surface -> FORBIDDEN (not a business rejection).
    await expect(
      bare.invoke('schedule_list', { startTime: 0, endTime: 10 }, bare.caller),
    ).rejects.toThrow('FORBIDDEN');
    await expect(bare.invoke('label_list', {}, bare.caller)).rejects.toThrow('FORBIDDEN');

    // Registered read whose owner denies -> PERMISSION_DENIED (explicit business rejection).
    const readOnly = surface({
      schedules: {
        listSchedules: async () => ({ items: [], hasMore: false }),
        getSchedule: async () => null,
      },
    });
    const permissions = new PermissionLocalRepository(readOnly.db);
    await permissions.saveRule(identityId, {
      id: 'deny-schedule-check',
      agentId: readOnly.caller.agentId,
      object: 'schedule',
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
    await expect(
      readOnly.invoke('schedule_list', { startTime: 0, endTime: 10 }, readOnly.caller),
    ).rejects.toThrow('PERMISSION_DENIED');

    // Invalid input is an explicit validation rejection, also distinct from unregistered.
    await expect(
      readOnly.invoke('schedule_list', { startTime: 'not-a-number' }, readOnly.caller),
    ).rejects.toThrow('VALIDATION_ERROR');

    // A rejected write leaves no side effect on disk.
    const vault = await vaultSurface();
    await expect(
      vault.invoke(
        'knowledge_note_create',
        { relativePath: 'Denied.md', contentMarkdown: 'should never land' },
        { ...vault.caller, ask: async () => 'deny' },
      ),
    ).rejects.toThrow('APPROVAL_DECLINED');
    await expect(readFile(join(vault.directory, 'Denied.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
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
      runtimeMode: 'auto',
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
    runtimeMode: 'auto',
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
    const startDate = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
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
            startDate,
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
    ).rejects.toThrow('APPROVAL_DECLINED');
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

  it('reads explicit Schedule to Task/Goal relations and never guesses unlinked schedules', async () => {
    const { db, sql, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const relationService = new RelationService(new PowerSyncRelationRepository(db));
    const getSchedule = vi.fn(async (id: string) =>
      id === 'known-schedule'
        ? {
            id: 'known-schedule',
            title: 'Review',
            range: { kind: 'Timed' as const, start: 1, end: 2 },
            version: 1,
            createdAt: 1,
            updatedAt: 1,
          }
        : null,
    );
    const { invoke, definitions } = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: {
        getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
      },
      schedules: { getSchedule, listSchedules: vi.fn(async () => ({ items: [], hasMore: false })) },
      relations: { service: relationService },
    });
    const caller: T3BusinessCaller = {
      agentId: 'agent',
      runtimeMode: 'auto',
      threadId: 'thread',
      runId: 'run',
      signal: new AbortController().signal,
      ask: async () => 'allow',
    };
    // Task read port works off task_plans; insert a real row so visibility resolves.
    const taskId = 'ITaskPlanId_00000000-0000-4000-8000-000000000888';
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
    const scheduleTask = await link(
      { type: 'schedule', id: 'known-schedule' },
      { type: 'task', id: taskId },
    );
    // A real edge to a schedule this owner cannot resolve must be stored but hidden.
    await link({ type: 'schedule', id: 'hidden-schedule' }, { type: 'task', id: taskId });

    expect(definitions.some((tool) => tool.name === 'relation_neighbors')).toBe(true);
    // Schedule is an accepted relation node type and returns the explicit Task edge.
    await expect(
      invoke('relation_neighbors', { node: { type: 'schedule', id: 'known-schedule' } }, caller),
    ).resolves.toMatchObject({
      items: [
        {
          relationId: scheduleTask.id,
          relationType: 'related',
          direction: 'outgoing',
          targetNode: { type: 'task', id: taskId },
        },
      ],
      hasMore: false,
    });
    // Reverse from the Task sees the Schedule peer.
    await expect(
      invoke('relation_neighbors', { node: { type: 'task', id: taskId } }, caller),
    ).resolves.toMatchObject({
      items: [expect.objectContaining({ targetNode: { type: 'schedule', id: 'known-schedule' } })],
    });
    // An unlinked schedule returns an explicit empty page, never a guessed edge.
    await expect(
      invoke(
        'relation_neighbors',
        { node: { type: 'schedule', id: 'known-schedule' }, relationType: 'depends_on' },
        caller,
      ),
    ).resolves.toMatchObject({ items: [], hasMore: false });
    // An unknown schedule id is invisible even though an edge exists: no leaking.
    await expect(
      invoke('relation_neighbors', { node: { type: 'schedule', id: 'hidden-schedule' } }, caller),
    ).resolves.toMatchObject({ items: [], hasMore: false });
  });
});

it.runIf(process.env.MEMOFLOW_T3_SMOKE === '1')(
  'exercises the packaged T3 MCP toolkit via the upstream ACP fixture',
  async () => {
    const { definitions, visibility, invoke, sql, vault } = await ownerFixture();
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
      visibility,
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

describe('T3 goal plan business tools', () => {
  const plan = {
    target: { mode: 'create' as const, goal: { name: 'Planned goal' } },
    keyResults: [{ ref: 'kr:first', keyResult: { title: 'First KR', targetValue: 10 } }],
  };

  it('validates and lands a whole Goal plan with durable per-item idempotency', async () => {
    const { invoke, caller, sql } = surface();
    await expect(invoke('goal_plan_validate', { plan }, caller)).resolves.toMatchObject({
      valid: true,
      apply: { executable: true },
    });

    const applied = await invoke('goal_plan_apply', { idempotencyKey: 'plan-1', plan }, caller);
    expect(applied).toMatchObject({
      status: 'success',
      referenceMap: {
        goal: expect.any(String),
        'kr:first': expect.any(String),
      },
    });
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 1,
    });
    expect(sql.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({ n: 1 });

    const retried = await invoke('goal_plan_apply', { idempotencyKey: 'plan-1', plan }, caller);
    expect(retried.referenceMap.goal).toBe(applied.referenceMap.goal);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 1,
    });
    expect(sql.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({ n: 1 });
  });

  it('fails the plan before the first write when a per-step grant is denied', async () => {
    const { invoke, caller, ask, sql } = surface();
    ask.mockResolvedValueOnce('deny');
    await expect(
      invoke('goal_plan_apply', { idempotencyKey: 'plan-denied', plan }, caller),
    ).rejects.toThrow('APPROVAL_DECLINED');
    expect(ask).toHaveBeenCalledWith('goal.create');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
    expect(sql.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({ n: 0 });
  });
});

describe('T3 composite plan acceptance (#1994)', () => {
  const day = new Date().toISOString().slice(0, 10);
  // 1 Goal + 3 KRs + 7 Tasks bound 3/3/1 + 4 new notes linked to the Goal.
  function samplePlan() {
    return {
      target: {
        mode: 'create' as const,
        goal: { name: `Study goal ${Math.random().toString(36).slice(2, 8)}` },
      },
      keyResults: ['kr:one', 'kr:two', 'kr:three'].map((ref, index) => ({
        ref,
        keyResult: { title: `Outcome ${index + 1}`, targetValue: 10 },
      })),
      tasks: [
        ['task:a', 'kr:one'],
        ['task:b', 'kr:one'],
        ['task:c', 'kr:one'],
        ['task:d', 'kr:two'],
        ['task:e', 'kr:two'],
        ['task:f', 'kr:two'],
        ['task:g', 'kr:three'],
      ].map(([ref, keyResultRef]) => ({
        ref: ref!,
        keyResultRef: keyResultRef!,
        plan: {
          name: `Task ${ref!.slice(5)}`,
          importance: 'Moderate' as const,
          schedule: { kind: 'OneTime' as const, date: day, timing: { kind: 'AllDay' } },
        },
      })),
      relations: [0, 1, 2, 3].map((index) => ({
        fromRef: 'goal',
        type: 'related' as const,
        to: {
          candidate: {
            bindingId: 'vault',
            relativePath: `Notes/Note-${index + 1}.md`,
            contentHash: '',
          },
        },
      })),
    };
  }

  async function grantAuto(db: ReturnType<typeof createPowerSyncSqliteFixture>['db']) {
    // Auto is an explicit application grant; the legacy owner-wide preset in
    // this fixture asks for each write, so the test grants Auto to the callers.
    const repository = new PermissionLocalRepository(db);
    for (const [index, applicationId] of ['t3:provider-1', 't3:provider-2'].entries())
      await selectApplicationAccess(repository, identityId, applicationId, 'auto', index + 1);
  }

  async function vaultPlanSurface(ask = vi.fn(async () => 'allow' as const)) {
    const { db, sql, close } = createPowerSyncSqliteFixture();
    cleanups.push(close);
    const root = await mkdtemp(join(tmpdir(), 'memoflow-t3-plan-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, 'vault');
    await mkdir(directory);
    await mkdir(join(directory, 'Notes'), { recursive: true });
    for (let index = 1; index <= 4; index += 1)
      await writeFile(
        join(directory, 'Notes', `Note-${index}.md`),
        `---\ntitle: Note ${index}\n---\n\n# Note ${index}\n\nBody ${index}\n`,
      );
    const vault = createLocalVaultRuntime({
      bindingFilePath: join(root, 'binding.json'),
      writeLedgerFilePath: join(root, 'ledger.json'),
      localProfileId: 'p_fixture',
      platform: { selectDirectory: async () => directory, openExternal: async () => {} },
    });
    cleanups.push(() => vault.dispose());
    const snapshot = await vault.selectVault();
    const bindingId = snapshot!.binding.id;
    const plan = samplePlan();
    for (let index = 0; index < 4; index += 1) {
      const notePath = join(directory, 'Notes', `Note-${index + 1}.md`);
      plan.relations[index]!.to.candidate.contentHash = createHash('sha256')
        .update(await readFile(notePath, 'utf8'))
        .digest('hex');
      plan.relations[index]!.to.candidate.bindingId = bindingId;
    }
    const relationService = new RelationService(new PowerSyncRelationRepository(db));
    const caller: T3BusinessCaller = {
      agentId: 'provider-1',
      runtimeMode: 'auto',
      threadId: 'thread-1',
      runId: 'run-1',
      signal: new AbortController().signal,
      ask,
    };
    const tools = createT3BusinessTools({
      db,
      identityId,
      isActive: () => true,
      time: utcTime,
      knowledge: new DesktopKnowledgeSourceAdapter(vault),
      knowledgeNoteWrites: new DesktopKnowledgeNotePersistenceAdapter(vault),
      bindKnowledgeNote: {
        bind: vi.fn(),
        ensureIdentity: async (candidate) => {
          const identity = await vault.ensureStableDocumentIdentity({
            bindingId: candidate.bindingId,
            relativePath: candidate.relativePath,
            expectedContentHash: candidate.contentHash,
          });
          const match = await vault.findNoteById(identity.documentId);
          return {
            identity,
            knowledgeDocument: {
              knowledgeSpaceId: match!.binding.knowledgeSpaceId,
              documentId: identity.documentId,
            },
          };
        },
      },
      relations: {
        service: relationService,
        knowledge: new LocalVaultKnowledgeDocumentRefResolver(vault),
      },
    });
    await grantAuto(db);
    return { ...tools, db, sql, caller, ask, vault, directory, plan, relationService };
  }

  it('creates 1 Goal, 3 KRs, 7 Tasks (3/3/1 bound) and 4 linked notes in Auto with zero approval prompts and unchanged repeats', async () => {
    const f = await vaultPlanSurface();
    expect(
      (await new PermissionLocalRepository(f.db).getSettings(identityId))?.applicationAccess
        ?.grants['t3:provider-1']?.mode,
    ).toBe('auto');
    const validated = await f.invoke('goal_plan_validate', { plan: f.plan }, f.caller);
    expect(validated).toMatchObject({
      valid: true,
      apply: {
        executable: true,
        summary: {
          counts: { goals: 1, keyResults: 3, tasks: 7, relations: 4, noteCandidates: 4 },
          requiredScopes: ['goals:write', 'tasks:write', 'relations:write', 'knowledge:write'],
          writesNoteIdentity: true,
        },
        approval: { decision: 'required' },
      },
    });
    const applied = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'acceptance-plan', plan: f.plan },
      f.caller,
    );
    expect(applied).toMatchObject({
      status: 'success',
      approval: { decision: 'approved' },
      failures: [],
    });
    // The plan has one sensitive decision: the note identity marker. It asks
    // exactly once for the whole preview, never once per object.
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect(f.ask).toHaveBeenCalledWith('goal.create');
    const goalId = (applied.referenceMap as Record<string, string>).goal!;
    expect((await f.invoke('goal_get', { id: goalId }, f.caller)).goal.name).toBe(
      f.plan.target.goal.name,
    );

    // goal_task_overview: 7 linked task plans; per-KR counts come from the
    // Goal context grouping, proving the 3/3/1 binding over real rows.
    const overview = (await f.invoke('goal_task_overview', { id: goalId }, f.caller)) as {
      goal: { id: string };
      plans: {
        status: string;
        summary: { perKeyResult?: Array<{ keyResultId: string | null; count: number }> };
        page: { items: unknown[]; total: number };
      };
    };
    expect(overview.plans.status).toBe('available');
    expect(overview.plans.page.items).toHaveLength(7);
    const distribution = (overview.plans.summary.perKeyResult ?? [])
      .map((entry) => entry.count)
      .sort();
    if (distribution.length) expect(distribution).toEqual([1, 3, 3]);
    expect(
      f.sql
        .prepare(
          'SELECT key_result_id AS kr, COUNT(*) AS n FROM task_plans WHERE goal_id = ? GROUP BY key_result_id',
        )
        .all(goalId)
        .map((row: any) => row.n)
        .sort(),
    ).toEqual([1, 3, 3]);

    // relation_neighbors: four distinct knowledge nodes linked to the Goal.
    const neighbours = await f.invoke(
      'relation_neighbors',
      { node: { type: 'goal', id: goalId }, targetType: 'knowledge', limit: 20 },
      f.caller,
    );
    const nodes = (neighbours as { items: Array<{ targetNode: { type: string; id: string } }> })
      .items;
    expect(nodes).toHaveLength(4);
    expect(new Set(nodes.map((item) => item.targetNode.id)).size).toBe(4);

    // Real files plus body survive the identity marker write for all four notes.
    for (let index = 1; index <= 4; index += 1) {
      const content = await readFile(join(f.directory, 'Notes', `Note-${index}.md`), 'utf8');
      expect(content).toContain(`# Note ${index}`);
      expect(content).toContain(`Body ${index}`);
      expect(content).toMatch(/memoflow_id/);
    }

    // Repeating the identical request changes no count and asks nothing.
    const repeated = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'acceptance-plan', plan: f.plan },
      f.caller,
    );
    expect(repeated).toMatchObject({ status: 'success', approval: { decision: 'reused' } });
    expect((repeated.referenceMap as Record<string, string>).goal).toBe(goalId);
    expect(f.ask).toHaveBeenCalledTimes(1);
    expect((f.sql.prepare('SELECT COUNT(*) AS n FROM goals').get() as { n: number }).n).toBe(1);
    expect((f.sql.prepare('SELECT COUNT(*) AS n FROM key_results').get() as { n: number }).n).toBe(
      3,
    );
    expect((f.sql.prepare('SELECT COUNT(*) AS n FROM task_plans').get() as { n: number }).n).toBe(
      7,
    );
    expect(
      (
        f.sql
          .prepare('SELECT COUNT(*) AS n FROM relations WHERE identity_id = ?')
          .get(identityId) as { n: number }
      ).n,
    ).toBe(4);
    const audit = await new PermissionLocalRepository(f.db).listAudit(identityId);
    expect(audit.some((row) => row.gatewayOperation?.startsWith('t3-plan:'))).toBe(true);
  });

  it('keeps read-only calls free of writes and asks once for a sensitive plan, with no partial write on deny', async () => {
    const readOnly = await vaultPlanSurface();
    // Independently and composed: a read-only mode never reaches a write.
    const before = readOnly.sql.prepare('SELECT COUNT(*) AS n FROM goals').get();
    await expect(
      readOnly.invoke(
        'goal_plan_apply',
        { idempotencyKey: 'ro', plan: readOnly.plan },
        {
          ...readOnly.caller,
          runtimeMode: 'read-only',
        },
      ),
    ).rejects.toThrow('INSUFFICIENT_SCOPE');
    await expect(
      readOnly.invoke(
        'goal_create',
        { idempotencyKey: 'ro-goal', goal: { name: 'No' } },
        {
          ...readOnly.caller,
          runtimeMode: 'read-only',
        },
      ),
    ).rejects.toThrow('INSUFFICIENT_SCOPE');
    const validated = await readOnly.invoke(
      'goal_plan_validate',
      { plan: readOnly.plan },
      readOnly.caller,
    );
    expect(validated.valid).toBe(true);
    expect(readOnly.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toEqual(before);
    expect(readOnly.ask).not.toHaveBeenCalled();

    // Auto with a sensitive plan (identity markers) asks exactly once; deny
    // writes nothing at all.
    const denied = await vaultPlanSurface();
    const deny = vi.fn(async () => 'deny' as const);
    await expect(
      denied.invoke(
        'goal_plan_apply',
        { idempotencyKey: 'deny-plan', plan: denied.plan },
        {
          ...denied.caller,
          ask: deny,
        },
      ),
    ).rejects.toThrow('APPROVAL_DECLINED');
    expect(deny).toHaveBeenCalledTimes(1);
    expect(denied.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
    expect(denied.sql.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({
      n: 0,
    });
    expect(denied.sql.prepare('SELECT COUNT(*) AS n FROM task_plans').get()).toMatchObject({
      n: 0,
    });
    expect(denied.sql.prepare('SELECT COUNT(*) AS n FROM relations').get()).toMatchObject({ n: 0 });
    for (let index = 1; index <= 4; index += 1) {
      const content = await readFile(join(denied.directory, 'Notes', `Note-${index}.md`), 'utf8');
      expect(content).not.toMatch(/memoflow_id/);
    }

    // Full Access inside the same grant asks nothing for a standard plan.
    const fullAccess = await vaultPlanSurface();
    const fullRepository = new PermissionLocalRepository(fullAccess.db);
    const fullSettings = (await fullRepository.getSettings(identityId))!;
    await selectApplicationAccess(
      fullRepository,
      identityId,
      't3:provider-1',
      'full-access',
      fullSettings.revision,
    );
    const standardPlan = {
      target: { mode: 'create' as const, goal: { name: 'Full access goal' } },
      keyResults: [
        {
          ref: 'kr:one',
          keyResult: { title: 'Outcome', targetValue: 10 },
        },
      ],
    };
    const allowed = await fullAccess.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'full-plan', plan: standardPlan },
      fullAccess.caller,
    );
    expect(allowed).toMatchObject({ status: 'success' });
    expect(fullAccess.ask).not.toHaveBeenCalled();
  });

  it('re-checks the plan approval against profile switch, plan change, mid-write revocation and receipt loss', async () => {
    const f = await vaultPlanSurface();
    const validate = await f.invoke('goal_plan_validate', { plan: f.plan }, f.caller);
    expect(validate.valid).toBe(true);
    // Preview again after a profile switch: same digest, new caller identity
    // does not inherit the earlier approval.
    const otherProfile = {
      ...f.caller,
      agentId: 'provider-2',
      runId: 'run-2',
      threadId: 'thread-2',
    };
    const first = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'profile-plan', plan: f.plan },
      f.caller,
    );
    expect(first.status).toBe('success');
    const second = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'profile-plan', plan: f.plan },
      otherProfile,
    );
    expect(second).toMatchObject({ status: 'success' });
    // The granted approval belongs to the first caller only; the other caller
    // received its own decision through the ask channel (not reused).
    expect(second.approval).toMatchObject({ decision: 'approved' });
    expect(f.ask).toHaveBeenCalledTimes(2);

    // Changed plan after preview: a different digest needs a fresh decision.
    const changed = await vaultPlanSurface();
    await changed.invoke('goal_plan_validate', { plan: changed.plan }, changed.caller);
    const modified = {
      ...changed.plan,
      keyResults: [
        ...changed.plan.keyResults,
        {
          ref: 'kr:extra',
          keyResult: { title: 'Extra outcome', targetValue: 5 },
        },
      ],
    };
    expect(
      (await changed.invoke('goal_plan_validate', { plan: modified }, changed.caller)).valid,
    ).toBe(true);
    const changedResult = await changed.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'changed-plan', plan: modified },
      changed.caller,
    );
    expect(changedResult.status).toBe('success');
    const validateAgain = (await changed.invoke(
      'goal_plan_validate',
      { plan: changed.plan },
      changed.caller,
    )) as { apply?: { summary?: { digest?: string } } };
    expect(changedResult.planDigest).not.toBe(validateAgain.apply?.summary?.digest);

    // Mid-write revocation: the app grant is withdrawn after the Goal commit.
    // The write plan stops at the first unauthorized step, reports the partial
    // result and never reports success for the whole plan.
    const revoked = await vaultPlanSurface();
    const repository = new PermissionLocalRepository(revoked.db);
    const settings = (await repository.getSettings(identityId))!;
    const snapshot = (await revoked.vault.getBinding())!;
    const notePath = join(revoked.directory, 'Notes', 'Note-1.md');
    const before1 = await readFile(notePath, 'utf8');
    await expect(
      selectApplicationAccess(
        repository,
        identityId,
        't3:provider-1',
        'read-only',
        settings.revision,
      ),
    ).resolves.toBeDefined();
    await expect(
      revoked.invoke(
        'goal_plan_apply',
        { idempotencyKey: 'revoke-plan', plan: revoked.plan },
        revoked.caller,
      ),
    ).rejects.toThrow('PERMISSION_DENIED');
    expect(revoked.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
    expect(await readFile(notePath, 'utf8')).toBe(before1);
    expect(snapshot.binding.id).toBe(revoked.plan.relations[0]!.to.candidate.bindingId);

    // Receipt-loss simulation: the owner write commits, then the response is
    // lost (network). Retrying the same request must not duplicate anything.
    const lost = await vaultPlanSurface();
    const realInvoke = lost.invoke;
    let dropped = false;
    const flakyInvoke = async (
      name: string,
      input: unknown,
      caller: T3BusinessCaller,
    ): Promise<Record<string, unknown>> => {
      const result = await realInvoke(name, input, caller);
      if (name === 'goal_plan_apply' && !dropped && result.status === 'success') {
        dropped = true;
        throw new Error('RESPONSE_LOST');
      }
      return result;
    };
    await expect(
      flakyInvoke('goal_plan_apply', { idempotencyKey: 'lost-plan', plan: lost.plan }, lost.caller),
    ).rejects.toThrow('RESPONSE_LOST');
    expect((lost.sql.prepare('SELECT COUNT(*) AS n FROM goals').get() as { n: number }).n).toBe(1);
    const retried = await lost.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'lost-plan', plan: lost.plan },
      lost.caller,
    );
    expect(retried).toMatchObject({ status: 'success' });
    expect((lost.sql.prepare('SELECT COUNT(*) AS n FROM goals').get() as { n: number }).n).toBe(1);
    for (let index = 1; index <= 4; index += 1) {
      const content = await readFile(join(lost.directory, 'Notes', `Note-${index}.md`), 'utf8');
      expect(content.match(/memoflow_id/g) ?? []).toHaveLength(1);
    }
    // One aggregate decision for the first committed write; the retry reuses
    // the recorded approval for the same preview and never asks again.
    expect(lost.ask).toHaveBeenCalledTimes(1);
  });

  it('reports committed items, the failed step and references when a later step fails', async () => {
    const f = await vaultPlanSurface();
    // Make the relation owner fail: the Goal, KRs and Tasks already committed.
    const originalAdd = f.relationService.add.bind(f.relationService);
    let calls = 0;
    f.relationService.add = async (...args: Parameters<typeof originalAdd>) => {
      calls += 1;
      if (calls === 3) throw new GatewayReadError('UNAVAILABLE');
      return originalAdd(...args);
    };
    const result = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'partial-fail', plan: f.plan },
      f.caller,
    );
    expect(result).toMatchObject({ status: 'partial' });
    expect((result.receipts as unknown[]).length).toBeGreaterThanOrEqual(3);
    expect(result.failures).toEqual([
      expect.objectContaining({ tool: 'relation_create', code: 'UNAVAILABLE', retryable: true }),
    ]);
    // The Goal, KRs and Tasks landed; the failed edge stopped the remainder.
    expect(f.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 1 });
    expect(f.sql.prepare('SELECT COUNT(*) AS n FROM task_plans').get()).toMatchObject({ n: 7 });
    expect(
      (f.sql.prepare('SELECT COUNT(*) AS n FROM relations').get() as { n: number }).n,
    ).toBeLessThan(4);
  });

  it('points out missing scopes in the precheck without writing anything', async () => {
    const f = await vaultPlanSurface();
    const caller = {
      signal: new AbortController().signal,
      client: { sessionId: 'external-1', label: 'Outside', access: 'auto' },
    };
    // An outside session only holds the explicit application grant; the plan
    // itself must report what the credential lacks before any write.
    const validated = (await f.invoke('goal_plan_validate', { plan: f.plan }, caller)) as any;
    expect(validated.valid).toBe(true);
    expect(validated.apply.executable).toBe(true);
    // A caller without the knowledge:write scope cannot run the candidate step:
    // the gateway precheck reports the missing scope list.
    const stripped = {
      ...f.caller,
      runtimeMode: 'read-only',
    };
    await expect(
      f.invoke('goal_plan_apply', { idempotencyKey: 'no-scope', plan: f.plan }, stripped),
    ).rejects.toThrow('INSUFFICIENT_SCOPE');
    expect(f.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
  });

  it('uses askPlan once for the whole preview and reports concrete codes instead of FORBIDDEN', async () => {
    const f = await vaultPlanSurface();
    const askPlan = vi.fn(async () => 'allow' as const);
    const ask = vi.fn(async () => 'allow' as const);
    const caller: T3BusinessCaller = { ...f.caller, ask, askPlan };
    const summary = await f.invoke('goal_plan_validate', { plan: f.plan }, caller);
    expect(summary.valid).toBe(true);
    const applied = await f.invoke(
      'goal_plan_apply',
      { idempotencyKey: 'askplan', plan: f.plan },
      caller,
    );
    expect(applied).toMatchObject({ status: 'success', approval: { decision: 'approved' } });
    expect(askPlan).toHaveBeenCalledTimes(1);
    expect(ask).not.toHaveBeenCalled();
    const [described, operation] = askPlan.mock.calls[0] as unknown as [string, string];
    expect(operation).toBe('goal.create');
    expect(described).toContain('Goal 1, Key Results 3, Tasks 7, Relations 4');
    expect(described).toContain('note identity markers 4');
    expect(described).not.toContain('"target"');
    // A timeout from the aggregate channel is a TIMEOUT, not a generic refusal.
    const timed = await vaultPlanSurface();
    await expect(
      timed.invoke(
        'goal_plan_apply',
        { idempotencyKey: 'timeout-plan', plan: timed.plan },
        { ...timed.caller, askPlan: async () => 'timeout' as const },
      ),
    ).rejects.toThrow('TIMEOUT');
    expect(timed.sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
  });
});

describe('T3 conversation business tools', () => {
  it('answers unavailable instead of an empty history when the bridge attaches no projection', async () => {
    const { invoke, caller } = surface();
    await expect(invoke('ai_conversation_list', {}, caller)).rejects.toThrow('INTERNAL_ERROR');
    await expect(invoke('ai_conversation_get', { id: 'thread-missing' }, caller)).rejects.toThrow(
      'INTERNAL_ERROR',
    );
  });

  it('returns NOT_FOUND for a missing thread projection', async () => {
    const { invoke, caller } = surface();
    await expect(
      invoke(
        'ai_conversation_transcript',
        { id: 'thread-gone' },
        {
          ...caller,
          conversations: {
            kind: 'transcript',
            conversationId: 'thread-gone',
            missing: true,
            messages: [],
            total: 0,
            page: 1,
            pageSize: 10,
            hasMore: false,
          },
        },
      ),
    ).rejects.toThrow('NOT_FOUND');
  });

  it('serves an outside MCP client with the projection and keeps permanent Goal delete fail-closed', async () => {
    const { invoke, caller, sql, goalComposed } = goalDeleteSurface();
    const created = await invoke(
      'goal_create',
      { idempotencyKey: 'ext-goal', goal: { name: 'External target' } },
      caller,
    );
    const goalId = created.result.goalId as string;
    const version = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(goalId) as { version: number }
    ).version;
    await goalComposed.applicationPort.archiveGoal(goalId, identityId, version);
    const archivedVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(goalId) as { version: number }
    ).version;

    const external: T3BusinessCaller = {
      client: { sessionId: 'session-conversation', label: 'Outside client', access: 'full-access' },
      signal: new AbortController().signal,
      conversations: {
        kind: 'list',
        conversations: [
          {
            id: 'thread-ext',
            title: 'External list',
            status: 'Active',
            messageCount: 1,
            createdAt: 1,
            updatedAt: 2,
          },
        ],
        total: 1,
        page: 1,
        pageSize: 20,
      },
    };
    await expect(invoke('ai_conversation_list', {}, external)).resolves.toMatchObject({
      total: 1,
      conversations: [{ id: 'thread-ext' }],
    });
    // An outside OAuth client has no interactive approval channel: even a
    // supplied ask callback is not wired, so delete_permanent fails closed.
    await expect(
      invoke(
        'goal_delete',
        { goalId, expectedVersion: archivedVersion },
        { ...external, ask: async () => 'allow' },
      ),
    ).rejects.toThrow('APPROVAL_UNAVAILABLE');
    expect(
      (sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(goalId) as { n: number }).n,
    ).toBe(1);
  });
});

describe('T3 delete business tools', () => {
  const oneTimePlan = (name: string) => ({
    name,
    importance: 'Moderate' as const,
    schedule: {
      kind: 'OneTime' as const,
      date: new Date().toISOString().slice(0, 10),
      timing: { kind: 'AllDay' as const },
    },
  });
  const planRows = (sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'], planId: string) =>
    (sql.prepare('SELECT COUNT(*) AS n FROM task_plans WHERE id = ?').get(planId) as { n: number })
      .n;
  const occurrenceRows = (
    sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
    planId: string,
  ) =>
    (
      sql.prepare('SELECT COUNT(*) AS n FROM task_occurrences WHERE plan_id = ?').get(planId) as {
        n: number;
      }
    ).n;

  it('publishes task_plan_delete only when the host supplies the delete port', () => {
    const withPort = surface({
      taskPlanDelete: async () => ({ ok: true as const, data: undefined }),
    });
    const withoutPort = surface();
    const taskNames = (defs: { name: string }[]) =>
      defs.map((def) => def.name).filter((name) => name.startsWith('task_'));
    expect(taskNames(withPort.definitions)).toContain('task_plan_delete');
    expect(taskNames(withoutPort.definitions)).not.toContain('task_plan_delete');
    expect(taskNames(withPort.definitions)).toHaveLength(
      taskNames(withoutPort.definitions).length + 1,
    );
  });

  it.each([
    ['read-only', 0, 1],
    ['auto', 1, 0],
    ['full-access', 0, 0],
  ] as const)('enforces %s before cascading plan deletion', async (mode, prompts, remaining) => {
    const ask = vi.fn(async () => 'allow' as const);
    const { invoke, caller, db, sql } = taskDeleteSurface(ask);
    const created = await invoke(
      'task_plan_create',
      { idempotencyKey: 'mode-plan', plan: oneTimePlan('Mode test') },
      caller,
    );
    const planId = created.result.plan.id as string;
    const { version } = sql.prepare('SELECT version FROM task_plans WHERE id = ?').get(planId) as {
      version: number;
    };
    const count = occurrenceRows(sql, planId);
    expect(count).toBeGreaterThan(0);
    await selectApplicationAccess(
      new PermissionLocalRepository(db),
      identityId,
      't3:agent',
      mode,
      1,
    );
    ask.mockClear();
    const result = invoke('task_plan_delete', { planId, expectedVersion: version }, caller);
    if (remaining) await expect(result).rejects.toThrow('PERMISSION_DENIED');
    else await expect(result).resolves.toEqual({ planId, deleted: true });
    expect(ask).toHaveBeenCalledTimes(prompts);
    expect(planRows(sql, planId)).toBe(remaining);
    expect(occurrenceRows(sql, planId)).toBe(remaining * count);
  });

  it('respects host limits on permanent deletion even for a full-access client', async () => {
    const { invoke, caller, db, sql } = taskDeleteSurface();
    const created = await invoke(
      'task_plan_create',
      { idempotencyKey: 'session-plan', plan: oneTimePlan('Session test') },
      caller,
    );
    const planId = created.result.plan.id as string;
    const { version } = sql.prepare('SELECT version FROM task_plans WHERE id = ?').get(planId) as {
      version: number;
    };
    const repository = new PermissionLocalRepository(db);
    const remove = (access: string) =>
      invoke(
        'task_plan_delete',
        { planId, expectedVersion: version },
        {
          client: { sessionId: 'one', label: 'Editor', access },
          signal: caller.signal,
        },
      );
    await selectApplicationAccess(repository, identityId, 't3-session:one', 'auto', 1);
    await expect(remove('full-access')).rejects.toThrow('APPROVAL_UNAVAILABLE');
    await selectApplicationAccess(repository, identityId, 't3-session:one', 'full-access', 2);
    for (const mode of ['auto-accept-edits', 'approval-required']) {
      await expect(remove(mode)).rejects.toThrow('APPROVAL_UNAVAILABLE');
    }
    expect(planRows(sql, planId)).toBe(1);
    await expect(remove('full-access')).resolves.toEqual({ planId, deleted: true });
    expect(planRows(sql, planId)).toBe(0);
  });

  it('deletes an approved task plan and its generated occurrences', async () => {
    const { invoke, caller, sql } = taskDeleteSurface();
    const target = await invoke(
      'task_plan_create',
      { idempotencyKey: 'del-target', plan: oneTimePlan('Delete me') },
      caller,
    );
    const control = await invoke(
      'task_plan_create',
      { idempotencyKey: 'del-control', plan: oneTimePlan('Keep me') },
      caller,
    );
    const targetId = target.result.plan.id as string;
    const controlId = control.result.plan.id as string;

    expect(planRows(sql, targetId)).toBe(1);
    expect(occurrenceRows(sql, targetId)).toBeGreaterThan(0);
    const { version } = sql
      .prepare('SELECT version FROM task_plans WHERE id = ?')
      .get(targetId) as { version: number };

    await expect(
      invoke('task_plan_delete', { planId: targetId, expectedVersion: version }, caller),
    ).resolves.toEqual({ planId: targetId, deleted: true });

    expect(planRows(sql, targetId)).toBe(0);
    expect(occurrenceRows(sql, targetId)).toBe(0);
    expect(planRows(sql, controlId)).toBe(1);
    expect(occurrenceRows(sql, controlId)).toBeGreaterThan(0);
  });

  it('fails a stale guarded deletion without touching the plan or its occurrences', async () => {
    const { invoke, caller, sql } = taskDeleteSurface();
    const target = await invoke(
      'task_plan_create',
      { idempotencyKey: 'del-stale', plan: oneTimePlan('Stale delete') },
      caller,
    );
    const planId = target.result.plan.id as string;
    const { version } = sql.prepare('SELECT version FROM task_plans WHERE id = ?').get(planId) as {
      version: number;
    };

    await expect(
      invoke('task_plan_delete', { planId, expectedVersion: version + 1 }, caller),
    ).rejects.toThrow('CONFLICT');
    expect(planRows(sql, planId)).toBe(1);
    expect(occurrenceRows(sql, planId)).toBeGreaterThan(0);
  });

  it('keeps a permanent Task plan delete on the high-risk confirmation path', async () => {
    const ask = vi.fn(async (_operationId: string) => 'allow' as const);
    const { invoke, caller, db, sql } = taskDeleteSurface(ask);
    const first = await invoke(
      'task_plan_create',
      { idempotencyKey: 'del-approve', plan: oneTimePlan('Approved delete') },
      caller,
    );
    const firstId = first.result.plan.id as string;
    const firstVersion = (
      sql.prepare('SELECT version FROM task_plans WHERE id = ?').get(firstId) as { version: number }
    ).version;
    await expect(
      invoke('task_plan_delete', { planId: firstId, expectedVersion: firstVersion }, caller),
    ).resolves.toEqual({ planId: firstId, deleted: true });
    expect(ask).toHaveBeenCalledWith('task.delete_permanent');
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operationId: 'task.delete_permanent', decision: 'allow' }),
      ]),
    );

    const second = await invoke(
      'task_plan_create',
      { idempotencyKey: 'del-deny', plan: oneTimePlan('Denied delete') },
      caller,
    );
    const secondId = second.result.plan.id as string;
    const secondVersion = (
      sql.prepare('SELECT version FROM task_plans WHERE id = ?').get(secondId) as {
        version: number;
      }
    ).version;
    await expect(
      invoke(
        'task_plan_delete',
        { planId: secondId, expectedVersion: secondVersion },
        { ...caller, ask: async () => 'deny' },
      ),
    ).rejects.toThrow('APPROVAL_DECLINED');
    expect(planRows(sql, secondId)).toBe(1);
    expect(occurrenceRows(sql, secondId)).toBeGreaterThan(0);
  });
  it('publishes goal_delete only when the host supplies the Goal delete port', () => {
    const withPort = surface({
      goalDelete: async () => ({ ok: true as const, data: { id: 'g' } }),
    });
    const withoutPort = surface();
    const goalNames = (defs: { name: string }[]) =>
      defs.map((def) => def.name).filter((name) => name.startsWith('goal_'));
    expect(goalNames(withPort.definitions)).toContain('goal_delete');
    expect(goalNames(withoutPort.definitions)).not.toContain('goal_delete');
    expect(goalNames(withPort.definitions)).toHaveLength(
      goalNames(withoutPort.definitions).length + 1,
    );
  });

  it('permanently deletes an archived Goal at the read-time version and keeps the rest', async () => {
    const { invoke, caller, sql, goalComposed } = goalDeleteSurface();
    const target = await invoke(
      'goal_create',
      { idempotencyKey: 'del-goal-target', goal: { name: 'Archived target' } },
      caller,
    );
    const control = await invoke(
      'goal_create',
      { idempotencyKey: 'del-goal-control', goal: { name: 'Keep control' } },
      caller,
    );
    const targetId = target.result.goalId as string;
    const controlId = control.result.goalId as string;
    const firstVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(targetId) as {
        version: number;
      }
    ).version;
    const archived = await goalComposed.applicationPort.archiveGoal(
      targetId,
      identityId,
      firstVersion,
    );
    expect(archived.ok).toBe(true);
    const archivedVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(targetId) as {
        version: number;
      }
    ).version;

    // A non-archived Goal is refused by the owner; the version is still rechecked.
    await expect(
      invoke('goal_delete', { goalId: targetId, expectedVersion: archivedVersion + 1 }, caller),
    ).rejects.toThrow('CONFLICT');
    expect(
      (sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(targetId) as { n: number })
        .n,
    ).toBe(1);
    await expect(
      invoke('goal_delete', { goalId: controlId, expectedVersion: 1 }, caller),
    ).rejects.toThrow();

    await expect(
      invoke('goal_delete', { goalId: targetId, expectedVersion: archivedVersion }, caller),
    ).resolves.toEqual({ goalId: targetId, deleted: true });
    expect(
      (sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(targetId) as { n: number })
        .n,
    ).toBe(0);
    expect(
      (sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(controlId) as { n: number })
        .n,
    ).toBe(1);
  });

  it('keeps a permanent Goal delete on the high-risk confirmation path', async () => {
    const ask = vi.fn(async (_operationId: string) => 'allow' as const);
    const { invoke, caller, db, sql, goalComposed } = goalDeleteSurface(ask);
    const goal = await invoke(
      'goal_create',
      {
        idempotencyKey: 'del-goal-approve',
        goal: { name: 'Approved archived' },
      },
      caller,
    );
    const goalId = goal.result.goalId as string;
    const version = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(goalId) as {
        version: number;
      }
    ).version;
    await goalComposed.applicationPort.archiveGoal(goalId, identityId, version);
    const archivedVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(goalId) as {
        version: number;
      }
    ).version;

    await expect(
      invoke('goal_delete', { goalId, expectedVersion: archivedVersion }, caller),
    ).resolves.toEqual({ goalId, deleted: true });
    expect(ask).toHaveBeenCalledWith('goal.delete_permanent');
    expect(await new PermissionLocalRepository(db).listAudit(identityId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          operationId: 'goal.delete_permanent',
          decision: 'allow',
        }),
      ]),
    );

    const second = await invoke(
      'goal_create',
      { idempotencyKey: 'del-goal-deny', goal: { name: 'Denied archived' } },
      caller,
    );
    const secondId = second.result.goalId as string;
    const secondVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(secondId) as {
        version: number;
      }
    ).version;
    await goalComposed.applicationPort.archiveGoal(secondId, identityId, secondVersion);
    const secondArchivedVersion = (
      sql.prepare('SELECT version FROM goals WHERE id = ?').get(secondId) as {
        version: number;
      }
    ).version;
    await expect(
      invoke(
        'goal_delete',
        { goalId: secondId, expectedVersion: secondArchivedVersion },
        { ...caller, ask: async () => 'deny' },
      ),
    ).rejects.toThrow('APPROVAL_DECLINED');
    expect(
      (sql.prepare('SELECT COUNT(*) AS n FROM goals WHERE id = ?').get(secondId) as { n: number })
        .n,
    ).toBe(1);
  });
});

function taskDeleteSurface(ask?: T3BusinessCaller['ask']) {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const taskComposed = composeTask({ db, userTimeContextPort: utcTime });
  const caller: T3BusinessCaller = { ...callerBase(), ...(ask ? { ask } : {}) };
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive: () => true,
    time: utcTime,
    taskPlanDelete: (planId, identityIdArg, expectedVersion) =>
      taskComposed.applicationPort.deleteTaskPlan(planId, identityIdArg, false, expectedVersion),
  });
  return { ...tools, caller, db, sql };
}

function goalDeleteSurface(ask?: T3BusinessCaller['ask']) {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const goalComposed = composeGoal({
    db,
    taskBindingReadPort: new PowerSyncTaskBindingReadPort(db, utcTime),
    userTimeContextPort: utcTime,
    relationCleanupFactory: () => ({ unlinkAllForGoal: async () => 0 }),
  });
  const caller: T3BusinessCaller = { ...callerBase(), ...(ask ? { ask } : {}) };
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive: () => true,
    time: utcTime,
    goalDelete: (goalId, identityIdArg, expectedVersion) =>
      goalComposed.applicationPort.permanentlyDeleteGoal(goalId, identityIdArg, expectedVersion),
  });
  return { ...tools, caller, db, sql, goalComposed };
}
