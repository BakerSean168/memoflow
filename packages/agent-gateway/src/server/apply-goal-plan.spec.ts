import type { McpServer } from '@modelcontextprotocol/server';
import { registerGoalPlanTools } from './register-goal-plan-tools';
import { describe, expect, it, vi } from 'vitest';
import { GatewayGoalPlanApplySchema, validateGoalPlan } from '../contracts/goal-plan';
import { describeGoalPlan, goalPlanStepScopes } from './goal-plan-precheck';
import { GatewayReadError, type GatewayWritePort } from '../ports';
import { applyGoalPlan, type GoalPlanApplyOptions } from './apply-goal-plan';
import type { ReadToolCall } from './register-read-tools';

const goalId = 'GoalId_00000000-0000-4000-8000-000000000001';
const krA = 'KeyResultId_00000000-0000-4000-8000-000000000001';
const krB = 'KeyResultId_00000000-0000-4000-8000-000000000002';
function input() {
  return GatewayGoalPlanApplySchema.parse({
    idempotencyKey: 'release-plan',
    plan: {
      target: { mode: 'create', goal: { name: 'Release 1.0' } },
      keyResults: [
        { ref: 'kr:b', keyResult: { title: 'Publish release', targetValue: 1 } },
        { ref: 'kr:a', keyResult: { title: 'Verify core paths', targetValue: 3 } },
      ],
      tasks: ['a', 'b'].map((ref) => ({
        ref: 'task:' + ref,
        keyResultRef: 'kr:' + ref,
        plan: {
          name: 'Action ' + ref,
          importance: 'Moderate',
          schedule: { kind: 'OneTime', date: '2026-12-01', timing: { kind: 'AllDay' } },
        },
      })),
    },
  });
}
function fixture() {
  let taskNumber = 0;
  const goalCreate = vi.fn(async (_input: Record<string, any>) => ({
    receiptId: 'goal-receipt',
    result: {
      goalId,
      goalVersion: 1,
      affectedEntityIds: {
        goalIds: [goalId],
        recordIds: [],
        reviewIds: [],
        keyResultIds: [krA, krB],
      },
    },
  }));
  const keyResultCreate = vi.fn(async (_input: Record<string, any>) => ({
    receiptId: 'kr-receipt',
    result: {
      goalId,
      goalVersion: 2,
      affectedEntityIds: { goalIds: [goalId], recordIds: [], reviewIds: [], keyResultIds: [krA] },
    },
  }));
  const taskCreate = vi.fn(async (_input: Record<string, any>) => ({
    receiptId: 'task-receipt-' + ++taskNumber,
    result: {
      kind: 'plan' as const,
      plan: {
        id: 'TaskPlanId_00000000-0000-4000-8000-' + String(taskNumber).padStart(12, '0'),
        version: 1,
      },
    },
  }));
  const writes = { goalCreate, keyResultCreate, taskCreate } as unknown as GatewayWritePort;
  const calls: string[] = [];
  const scopes: string[] = [];
  let denied: string | undefined;
  const call: ReadToolCall = async (name, scope, work) => {
    calls.push(name);
    scopes.push(scope);
    if (name === denied)
      return { isError: true, content: [{ type: 'text', text: 'PERMISSION_DENIED: denied' }] };
    try {
      return { content: [], structuredContent: await work() };
    } catch (error) {
      return {
        isError: true,
        content: [
          { type: 'text', text: error instanceof GatewayReadError ? error.code : 'INTERNAL_ERROR' },
        ],
      };
    }
  };
  const options: GoalPlanApplyOptions = {
    writes,
    call,
    context: {
      identityId: 'owner',
      requestId: 'request',
      traceId: 'request',
      startedAt: Date.now(),
      source: 'http',
    },
    authority: {
      connectionId: 'connection',
      credentialType: 'pat',
      scopes: ['goals:write', 'tasks:write'],
      authorize: async () => {},
    },
  };
  return {
    options,
    goalCreate,
    keyResultCreate,
    taskCreate,
    calls,
    scopes,
    deny: (tool: string) => {
      denied = tool;
    },
  };
}
describe('deterministic Goal plan composition', () => {
  it('maps real returned KR IDs to Tasks and checks each business operation', async () => {
    const f = fixture();
    const result = await applyGoalPlan(input(), f.options);
    expect(result.status).toBe('success');
    expect(result.referenceMap).toMatchObject({ goal: goalId, 'kr:a': krA, 'kr:b': krB });
    expect(f.goalCreate.mock.calls[0][0].goal.initialKeyResults.map((kr) => kr.title)).toEqual([
      'Verify core paths',
      'Publish release',
    ]);
    expect(
      f.taskCreate.mock.calls.map(([request]) => request.plan.goalBinding.keyResultId),
    ).toEqual([krA, krB]);
    expect(f.calls).toEqual([
      'goal_create',
      'goal_key_result_create',
      'task_plan_create',
      'task_plan_create',
    ]);
    expect(JSON.stringify(result)).not.toContain('Release 1.0');
  });
  it('validates the entire input and required scopes before any write', async () => {
    const f = fixture();
    const invalid = input();
    invalid.plan.tasks[1]!.keyResultRef = 'kr:missing';
    expect(validateGoalPlan(invalid.plan)).toMatchObject({ valid: false });
    await expect(applyGoalPlan(invalid, f.options)).rejects.toThrow();
    f.options.authority = { ...f.options.authority, scopes: ['goals:write'] };
    expect(await applyGoalPlan(input(), f.options)).toMatchObject({
      status: 'failed',
      failures: [{ code: 'INSUFFICIENT_SCOPE', retryable: false }],
    });
    expect(f.goalCreate).not.toHaveBeenCalled();
  });
  it('does not bypass a KR deny inside an atomic Goal create', async () => {
    const f = fixture();
    f.deny('goal_key_result_create');
    const result = await applyGoalPlan(input(), f.options);
    expect(result).toMatchObject({
      status: 'failed',
      failures: [{ code: 'PERMISSION_DENIED', retryable: false }],
    });
    expect(f.goalCreate).not.toHaveBeenCalled();
    expect(f.taskCreate).not.toHaveBeenCalled();
  });
  it('returns successful receipts when Task permission is denied without writing Tasks', async () => {
    const f = fixture();
    f.deny('task_plan_create');
    const result = await applyGoalPlan(input(), f.options);
    expect(result).toMatchObject({
      status: 'partial',
      referenceMap: { goal: goalId },
      failures: [{ ref: 'task:a', code: 'PERMISSION_DENIED' }],
    });
    expect(f.taskCreate).not.toHaveBeenCalled();
  });
  it('extends an existing Goal with the exact version chain and never creates a replacement', async () => {
    const f = fixture();
    const plan = input();
    plan.plan.target = { mode: 'existing', goalId, expectedVersion: 7 };
    f.keyResultCreate.mockResolvedValueOnce({
      receiptId: 'kr-a',
      result: {
        goalId,
        goalVersion: 8,
        affectedEntityIds: { goalIds: [goalId], recordIds: [], reviewIds: [], keyResultIds: [krA] },
      },
    });
    f.keyResultCreate.mockRejectedValueOnce(new GatewayReadError('CONFLICT'));
    const result = await applyGoalPlan(plan, f.options);
    expect(result).toMatchObject({
      status: 'partial',
      goalVersion: 8,
      failures: [{ ref: 'kr:b', code: 'CONFLICT' }],
    });
    expect(f.goalCreate).not.toHaveBeenCalled();
    expect(
      f.keyResultCreate.mock.calls.map(([request]) => request.keyResult.expectedVersion),
    ).toEqual([7, 8]);
    expect(f.taskCreate).not.toHaveBeenCalled();
  });
  it('keeps child retry keys stable across reordering and stops after cancellation', async () => {
    const f = fixture();
    const plan = input();
    await applyGoalPlan(plan, f.options);
    plan.plan.keyResults.reverse();
    plan.plan.tasks.reverse();
    await applyGoalPlan(plan, f.options);
    expect(f.goalCreate.mock.calls[0][0].idempotencyKey).toBe(
      f.goalCreate.mock.calls[1][0].idempotencyKey,
    );
    expect(f.taskCreate.mock.calls[0][0].idempotencyKey).toBe(
      f.taskCreate.mock.calls[2][0].idempotencyKey,
    );
    const controller = new AbortController();
    f.options.signal = controller.signal;
    f.goalCreate.mockImplementationOnce(async () => {
      controller.abort();
      return {
        receiptId: 'created',
        result: {
          goalId,
          goalVersion: 1,
          affectedEntityIds: {
            goalIds: [goalId],
            recordIds: [],
            reviewIds: [],
            keyResultIds: [krA, krB],
          },
        },
      };
    });
    expect(await applyGoalPlan(plan, f.options)).toMatchObject({
      status: 'partial',
      failures: [{ code: 'TIMEOUT', retryable: true }],
    });
    expect(f.taskCreate).toHaveBeenCalledTimes(4);
  });
  it('warns rather than forbids intentional simple Goals, and rejects injected workflow identity', () => {
    expect(
      validateGoalPlan({ target: { mode: 'create', goal: { name: 'Simple' } } }),
    ).toMatchObject({
      valid: true,
      warnings: [expect.any(String), expect.any(String)],
    });
    expect(
      GatewayGoalPlanApplySchema.safeParse({ ...input(), conversationId: 'foreign' }).success,
    ).toBe(false);
    const bad = input();
    bad.plan.keyResults.push(bad.plan.keyResults[0]!);
    expect(validateGoalPlan(bad.plan).valid).toBe(false);
  });
});

it('rejects malformed existing KR IDs before any plan step', async () => {
  const f = fixture();
  const plan = {
    ...input().plan,
    target: { mode: 'existing', goalId, expectedVersion: 1 },
    existingKeyResults: [{ ref: 'kr:existing', keyResultId: 'malformed' }],
  };
  expect(validateGoalPlan(plan).valid).toBe(false);
  await expect(
    applyGoalPlan({ idempotencyKey: 'invalid-binding', plan }, f.options),
  ).rejects.toThrow();
  expect(f.goalCreate).not.toHaveBeenCalled();
  expect(f.keyResultCreate).not.toHaveBeenCalled();
  expect(f.taskCreate).not.toHaveBeenCalled();
});
it.each(['UNAVAILABLE', 'OPERATION_IN_PROGRESS'] as const)(
  'reports %s as a recoverable partial plan',
  async (code) => {
    const f = fixture();
    f.taskCreate.mockRejectedValueOnce(new GatewayReadError(code));
    expect(await applyGoalPlan(input(), f.options)).toMatchObject({
      status: 'partial',
      retryable: true,
      referenceMap: { goal: goalId },
      failures: [{ ref: 'task:a', code, retryable: true }],
    });
    expect(f.taskCreate).toHaveBeenCalledTimes(1);
  },
);

it.each(['GOAL_PANEL_REQUIRED', 'GOAL_PANEL_REQUIRED: ' + 'private secret '.repeat(100)])(
  'bounds and redacts nested failure diagnostics (%s)',
  async (message) => {
    const f = fixture();
    const call = f.options.call;
    f.options.call = async (name, scope, work) =>
      name === 'goal_key_result_create'
        ? { isError: true, content: [{ type: 'text', text: message }] }
        : call(name, scope, work);
    const result = await applyGoalPlan(input(), f.options);
    expect(result.failures[0]).toMatchObject({
      code: 'GOAL_PANEL_REQUIRED',
      message: message === 'GOAL_PANEL_REQUIRED' ? message : 'GOAL_PANEL_REQUIRED: [redacted]',
    });
    expect(result.failures[0]!.message!.length).toBeLessThanOrEqual(240);
    expect(JSON.stringify(result)).not.toContain('private secret');
    expect(f.goalCreate).not.toHaveBeenCalled();
  },
);

it.each([
  {
    scopes: undefined,
    valid: true,
    executable: false,
    missing: ['WRITE_PORT_UNAVAILABLE'],
  },
  { scopes: ['tasks:write'], valid: true, executable: false, missing: ['goals:write'] },
  { scopes: ['goals:write'], valid: true, executable: false, missing: ['tasks:write'] },
  { scopes: ['goals:write', 'tasks:write'], valid: true, executable: true, missing: [] },
  { scopes: ['goals:write', 'tasks:write'], valid: false, executable: false, missing: [] },
])('reports validate apply prerequisites: %j', ({ scopes, valid, executable, missing }) => {
  const f = fixture();
  const handlers = new Map<string, (input: any) => any>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: any) => handlers.set(name, handler),
  };
  f.options.authority = { ...f.options.authority, scopes: scopes ?? [] };
  registerGoalPlanTools(server as unknown as McpServer, scopes ? f.options : undefined);
  const plan = input().plan;
  if (!valid) plan.tasks[0]!.keyResultRef = 'kr:missing';
  const result = handlers.get('goal_plan_validate')!({ plan }).structuredContent;
  expect(result.valid).toBe(valid);
  expect(result.apply.executable).toBe(executable);
  expect(result.apply.prerequisites.slice(0, -1)).toEqual(missing);
  expect(f.goalCreate).not.toHaveBeenCalled();
});

it('keeps executable independent of the informational prerequisites note', () => {
  const f = fixture();
  const handlers = new Map<string, (input: any) => any>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: any) => handlers.set(name, handler),
  };
  registerGoalPlanTools(server as unknown as McpServer, f.options);
  const validate = (plan: unknown) =>
    handlers.get('goal_plan_validate')!({ plan }).structuredContent.apply;
  const plan = input().plan;
  // A valid plan whose scopes and ports are all present stays executable even
  // though the prerequisites list always carries the recheck note.
  const ready = validate(plan);
  expect(ready.executable).toBe(true);
  expect(ready.prerequisites).toHaveLength(1);
  expect(ready.prerequisites[0]).toContain('rechecked during apply');
  // A missing scope is a real prerequisite, never masked by the note.
  f.options.authority = { ...f.options.authority, scopes: ['goals:write'] };
  expect(validate(plan)).toMatchObject({
    executable: false,
    prerequisites: ['tasks:write', expect.stringContaining('rechecked during apply')],
  });
});

it('shares one step scope map between precheck and apply', () => {
  expect(goalPlanStepScopes).toEqual({
    goal_create: 'goals:write',
    goal_key_result_create: 'goals:write',
    task_plan_create: 'tasks:write',
    knowledge_note_bind: 'knowledge:write',
    relation_create: 'relations:write',
  });
});

it.each(['goal', 'task:a'])(
  'preserves owner receipts when relation from %s fails',
  async (fromRef) => {
    const f = fixture();
    const relationCreate = vi.fn().mockRejectedValue(new GatewayReadError('PERMISSION_DENIED'));
    f.options.writes.relationCreate = relationCreate;
    f.options.authority.scopes = [...f.options.authority.scopes, 'relations:write'];
    const request = input();
    request.plan.relations = [
      {
        fromRef,
        type: 'related',
        to: { type: 'note', id: 'kdoc_00000000-0000-4000-8000-000000000001' },
      },
    ];
    const result = await applyGoalPlan(request, f.options);
    expect(result.status).toBe('partial');
    expect(result.receipts).toHaveLength(3);
    expect(result.failures).toEqual([
      expect.objectContaining({
        ref: 'relation:0',
        tool: 'relation_create',
        code: 'PERMISSION_DENIED',
      }),
    ]);
    expect(relationCreate).toHaveBeenCalledWith(
      {
        subject: { type: fromRef === 'goal' ? 'goal' : 'task', id: result.referenceMap[fromRef] },
        relationType: 'related',
        object: { type: 'note', id: 'kdoc_00000000-0000-4000-8000-000000000001' },
      },
      f.options.context,
      f.options.authority,
    );
  },
);

it.each(['goal', 'task:a'])('sequences a successful note relation from %s', async (fromRef) => {
  const f = fixture();
  const relationCreate = vi.fn(async (request) => ({ ...request, id: 'relation-1', createdAt: 1 }));
  f.options.writes.relationCreate = relationCreate;
  f.options.authority.scopes = [...f.options.authority.scopes, 'relations:write'];
  const request = input();
  request.plan.relations = [
    {
      fromRef,
      type: 'related',
      to: { type: 'note', id: 'kdoc_00000000-0000-4000-8000-000000000001' },
    },
  ];
  const result = await applyGoalPlan(request, f.options);
  expect(result.status).toBe('success');
  expect(result.failures).toEqual([]);
  expect(result.receipts).toHaveLength(4);
  expect(result.receipts[3]).toMatchObject({
    tool: 'relation_create',
    receipt: {
      subject: { type: fromRef === 'goal' ? 'goal' : 'task', id: result.referenceMap[fromRef] },
      id: 'relation-1',
    },
  });
});

it.each(['goal', 'task:a'])('establishes candidate identity before linking %s', async (fromRef) => {
  const f = fixture();
  const object = { type: 'note' as const, id: 'kdoc_00000000-0000-4000-8000-000000000001' };
  const order: string[] = [];
  f.options.writes.knowledgeEnsureIdentity = vi.fn(async () => {
    order.push('identity');
    return object;
  });
  const create = vi.fn(async (request) => {
    order.push('edge');
    return { ...request, id: 'edge', createdAt: 1 };
  });
  f.options.writes.relationCreate = create;
  f.options.authority.scopes.push('relations:write', 'knowledge:write');
  const request = input();
  request.plan.relations = [
    {
      fromRef,
      type: 'related',
      to: {
        candidate: { bindingId: 'vault', relativePath: 'note.md', contentHash: 'a'.repeat(64) },
      },
    },
  ];
  const result = await applyGoalPlan(request, f.options);
  expect(result.status).toBe('success');
  expect(order).toEqual(['identity', 'edge']);
  expect(f.calls.slice(-2)).toEqual(['knowledge_note_bind', 'relation_create']);
  expect(f.scopes.slice(-2)).toEqual(['knowledge:write', 'relations:write']);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0]).toMatchObject({
    subject: { type: fromRef === 'goal' ? 'goal' : 'task', id: result.referenceMap[fromRef] },
    object,
  });
  f.options.writes.knowledgeEnsureIdentity = vi
    .fn()
    .mockRejectedValue(new GatewayReadError('CONFLICT'));
  create.mockClear();
  const failed = await applyGoalPlan(request, f.options);
  expect(failed.status).toBe('partial');
  expect(failed.receipts).toHaveLength(3);
  expect(failed.failures).toEqual([
    expect.objectContaining({ ref: 'relation:0', tool: 'knowledge_note_bind', code: 'CONFLICT' }),
  ]);
  expect(create).not.toHaveBeenCalled();
});

it('refuses a note candidate without knowledge:write before any owner write', async () => {
  const f = fixture();
  const ensureIdentity = vi.fn(async () => ({
    type: 'note' as const,
    id: 'kdoc_00000000-0000-4000-8000-000000000001',
  }));
  f.options.writes.knowledgeEnsureIdentity = ensureIdentity;
  f.options.writes.relationCreate = vi.fn(async (request) => ({
    ...request,
    id: 'edge',
    createdAt: 1,
  }));
  f.options.authority.scopes.push('relations:write');
  const request = input();
  request.plan.relations = [
    {
      fromRef: 'goal',
      type: 'related',
      to: {
        candidate: { bindingId: 'vault', relativePath: 'note.md', contentHash: 'a'.repeat(64) },
      },
    },
  ];
  const result = await applyGoalPlan(request, f.options);
  expect(result.status).toBe('failed');
  expect(result.failures).toEqual([expect.objectContaining({ code: 'INSUFFICIENT_SCOPE' })]);
  expect(ensureIdentity).not.toHaveBeenCalled();
  expect(f.options.writes.relationCreate).not.toHaveBeenCalled();
});

const noteObject = { type: 'note' as const, id: 'kdoc_00000000-0000-4000-8000-000000000001' };
const candidateObject = {
  candidate: { bindingId: 'vault', relativePath: 'note.md', contentHash: 'a'.repeat(64) },
};
function validateHandler(options: GoalPlanApplyOptions | undefined) {
  const handlers = new Map<string, (input: any) => any>();
  const server = {
    registerTool: (name: string, _definition: unknown, handler: any) => handlers.set(name, handler),
  };
  registerGoalPlanTools(server as unknown as McpServer, options);
  return handlers.get('goal_plan_validate')!;
}
function withPorts(f: ReturnType<typeof fixture>) {
  f.options.writes.relationCreate = vi.fn(async (request) => ({
    ...request,
    id: 'edge',
    createdAt: 1,
  }));
  f.options.writes.knowledgeEnsureIdentity = vi.fn(async () => noteObject);
  return f;
}
const allScopes = ['goals:write', 'tasks:write', 'relations:write', 'knowledge:write'];
const relationCases = [
  {
    name: 'ordinary relation without relations:write',
    to: noteObject,
    scopes: ['goals:write', 'tasks:write'],
    ports: true,
    missing: ['relations:write'],
  },
  {
    name: 'ordinary relation without the relationCreate port',
    to: noteObject,
    scopes: allScopes,
    ports: false,
    missing: ['RELATION_CREATE_PORT_UNAVAILABLE'],
  },
  {
    name: 'candidate note without knowledge:write',
    to: candidateObject,
    scopes: ['goals:write', 'tasks:write', 'relations:write'],
    ports: true,
    missing: ['knowledge:write'],
  },
  {
    name: 'candidate note without the knowledgeEnsureIdentity port',
    to: candidateObject,
    scopes: allScopes,
    ports: false,
    missing: ['RELATION_CREATE_PORT_UNAVAILABLE', 'KNOWLEDGE_ENSURE_IDENTITY_PORT_UNAVAILABLE'],
  },
  {
    name: 'candidate note without relations:write',
    to: candidateObject,
    scopes: ['goals:write', 'tasks:write', 'knowledge:write'],
    ports: true,
    missing: ['relations:write'],
  },
  {
    name: 'candidate note with every scope and port',
    to: candidateObject,
    scopes: allScopes,
    ports: true,
    missing: [],
  },
];

it.each(relationCases)(
  'prechecks $name without writing and keeps apply in sync',
  async ({ to, scopes, ports, missing }) => {
    const f = fixture();
    if (ports) withPorts(f);
    const relationCreate = f.options.writes.relationCreate;
    const ensureIdentity = f.options.writes.knowledgeEnsureIdentity;
    f.options.authority = { ...f.options.authority, scopes };
    const request = input();
    request.plan.relations = [{ fromRef: 'goal', type: 'related', to }];
    const result = validateHandler(f.options)({ plan: request.plan }).structuredContent;
    expect(result.valid).toBe(true);
    expect(result.apply.executable).toBe(missing.length === 0);
    expect(result.apply.prerequisites.slice(0, -1)).toEqual(missing);
    expect(result.apply.prerequisites.at(-1)).toContain('rechecked during apply');
    const before = result.apply.prerequisites;
    if (missing.length) {
      const failed = await applyGoalPlan(request, f.options);
      expect(failed).toMatchObject({
        status: 'failed',
        receipts: [],
        failures: [{ code: 'INSUFFICIENT_SCOPE', retryable: false }],
      });
      expect(f.goalCreate).not.toHaveBeenCalled();
      expect(f.keyResultCreate).not.toHaveBeenCalled();
      expect(f.taskCreate).not.toHaveBeenCalled();
      if (ports) {
        expect(relationCreate).not.toHaveBeenCalled();
        expect(ensureIdentity).not.toHaveBeenCalled();
      } else {
        expect(relationCreate).toBeUndefined();
        expect(ensureIdentity).toBeUndefined();
      }
    } else {
      expect((await applyGoalPlan(request, f.options)).status).toBe('success');
      expect(relationCreate).toHaveBeenCalledTimes(1);
    }
    expect(
      validateHandler(f.options)({ plan: request.plan }).structuredContent.apply.prerequisites,
    ).toEqual(before);
  },
);

it('separates valid input from executable precheck for invalid references', async () => {
  const f = withPorts(fixture());
  f.options.authority = { ...f.options.authority, scopes: allScopes };
  const plan = input().plan;
  plan.relations = [{ fromRef: 'task:missing', type: 'related', to: noteObject }];
  const result = validateHandler(f.options)({ plan }).structuredContent;
  expect(result.valid).toBe(false);
  expect(result.apply).toEqual({
    executable: false,
    prerequisites: [
      expect.stringContaining('Per-operation authorization is rechecked during apply'),
    ],
  });
  expect(result.issues).toEqual([
    { path: 'relations.0.fromRef', message: 'Unknown Goal or Task ref.' },
  ]);
  expect(f.goalCreate).not.toHaveBeenCalled();
  expect(f.options.writes.relationCreate).not.toHaveBeenCalled();
  await expect(
    applyGoalPlan({ idempotencyKey: 'invalid-relation', plan }, f.options),
  ).rejects.toThrow();
  expect(f.goalCreate).not.toHaveBeenCalled();
  expect(f.options.writes.relationCreate).not.toHaveBeenCalled();
  const noOptions = validateHandler(undefined)({ plan: input().plan }).structuredContent;
  expect(noOptions.valid).toBe(true);
  expect(noOptions.apply.executable).toBe(false);
  expect(noOptions.apply.prerequisites).toEqual([
    'WRITE_PORT_UNAVAILABLE',
    expect.stringContaining('rechecked during apply'),
  ]);
});

describe('aggregate plan approval (#1994)', () => {
  it('asks once for the whole previewed plan and reuses the approval for the same digest', async () => {
    const f = fixture();
    const approve = vi.fn(async () => 'approved' as const);
    f.options.approval = { approve };
    const first = await applyGoalPlan(input(), f.options);
    expect(first.status).toBe('success');
    expect(approve).toHaveBeenCalledTimes(1);
    expect(approve.mock.calls[0][0]).toMatchObject({
      summary: {
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        counts: { goals: 1, keyResults: 2, tasks: 2, relations: 0, noteCandidates: 0 },
        requiredScopes: ['goals:write', 'tasks:write'],
        effects: {
          creates: [
            { kind: 'goal', ref: 'goal' },
            { kind: 'key_result', ref: 'kr:a' },
            { kind: 'key_result', ref: 'kr:b' },
            { kind: 'task', ref: 'task:a' },
            { kind: 'task', ref: 'task:b' },
          ],
        },
        writesNoteIdentity: false,
      },
      missingScopes: [],
    });
    expect(first.approval).toMatchObject({
      decision: 'approved',
      objects: ['goal.create', 'key_result.create', 'task.create'],
    });
    // A changed plan has a different digest and therefore a different preview.
    const changed = input();
    changed.plan.keyResults[0]!.keyResult.title = 'Different';
    expect(describeGoalPlan(changed.plan).digest).not.toBe(describeGoalPlan(input().plan).digest);
    // Reordering refs does not change the digest.
    const reordered = input();
    reordered.plan.keyResults.reverse();
    reordered.plan.tasks.reverse();
    expect(describeGoalPlan(reordered.plan).digest).toBe(describeGoalPlan(input().plan).digest);
  });

  it.each(['denied', 'timeout', 'unavailable', 'invalidated'] as const)(
    'stops before the first side effect when the aggregate approval is %s',
    async (decision) => {
      const f = fixture();
      f.options.approval = { approve: vi.fn(async () => decision) };
      const result = await applyGoalPlan(input(), f.options);
      expect(result).toMatchObject({
        status: 'skipped',
        receipts: [],
        referenceMap: {},
        approval: { decision },
        failures: [
          {
            ref: 'plan',
            code: {
              denied: 'APPROVAL_DECLINED',
              timeout: 'TIMEOUT',
              unavailable: 'APPROVAL_UNAVAILABLE',
              invalidated: 'CALL_INVALIDATED',
            }[decision],
            retryable: decision === 'timeout',
          },
        ],
      });
      expect(f.goalCreate).not.toHaveBeenCalled();
      expect(f.keyResultCreate).not.toHaveBeenCalled();
      expect(f.taskCreate).not.toHaveBeenCalled();
    },
  );

  it('evaluates note identity writes apart from the relation grant and reports a version conflict', async () => {
    const f = withPorts(fixture());
    f.options.authority = { ...f.options.authority, scopes: allScopes };
    const approve = vi.fn(async () => 'approved' as const);
    f.options.approval = { approve };
    const request = input();
    request.plan.relations = [
      {
        fromRef: 'goal',
        type: 'related',
        to: {
          candidate: { bindingId: 'vault', relativePath: 'note.md', contentHash: 'a'.repeat(64) },
        },
      },
    ];
    expect(await applyGoalPlan(request, f.options)).toMatchObject({ status: 'success' });
    expect(approve.mock.calls[0][0].summary).toMatchObject({
      writesNoteIdentity: true,
      counts: { noteCandidates: 1 },
      requiredScopes: ['goals:write', 'tasks:write', 'relations:write', 'knowledge:write'],
      effects: {
        modifies: [{ kind: 'note', ref: 'note.md', reason: 'identity_marker' }],
      },
    });
    // The real owner reference is resolved before the approval: a moved Goal
    // version is a conflict and blocks the plan before any owner write.
    const stale = fixture();
    const resolve = vi.fn(async () => ({ ownerVersion: 9 }));
    stale.options.approval = { approve: vi.fn(async () => 'approved' as const) };
    stale.options.resolve = { resolve };
    const existing = input();
    existing.plan.target = { mode: 'existing', goalId, expectedVersion: 7 };
    const conflict = await applyGoalPlan(existing, stale.options);
    expect(conflict).toMatchObject({
      status: 'failed',
      receipts: [],
      failures: [{ code: 'CONFLICT', retryable: false }],
    });
    expect(stale.options.approval.approve).not.toHaveBeenCalled();
    expect(stale.goalCreate).not.toHaveBeenCalled();
    expect(stale.keyResultCreate).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { mode: 'existing', goalId, expectedVersion: 7 },
      }),
      expect.objectContaining({ counts: expect.any(Object) }),
    );
  });

  it('reports missing scopes in the validate preview without writing', () => {
    const f = withPorts(fixture());
    f.options.authority = { ...f.options.authority, scopes: ['goals:write'] };
    f.options.approval = { approve: vi.fn() };
    const request = input();
    request.plan.relations = [
      {
        fromRef: 'goal',
        type: 'related',
        to: {
          candidate: { bindingId: 'vault', relativePath: 'note.md', contentHash: 'a'.repeat(64) },
        },
      },
    ];
    const validation = validateHandler(f.options)({ plan: request.plan }).structuredContent;
    expect(validation.apply).toMatchObject({
      executable: false,
      missingScopes: ['tasks:write', 'relations:write', 'knowledge:write'],
    });
    expect(validation.apply.prerequisites.slice(0, -1)).toEqual([
      'tasks:write',
      'relations:write',
      'knowledge:write',
    ]);
    expect(validation.apply.summary).toMatchObject({
      counts: { tasks: 2, relations: 1, noteCandidates: 1 },
    });
    expect(f.goalCreate).not.toHaveBeenCalled();
  });
});
