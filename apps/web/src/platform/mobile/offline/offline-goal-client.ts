import {
  createGoalClientService,
  type IGoalApiClient,
  type GoalClientPort,
} from '@memoflow/goal-client';
import {
  AddKeyResultSchema,
  BatchUpdateKeyResultWeightsReqSchema,
  CreateGoalRecordSchema,
  GoalClientDTOSchema,
  GoalMutationReceiptSchema,
  GoalRecordListResSchema,
  GoalReviewListResSchema,
  GoalReviewSystemContextSchema,
  KeyResultListResSchema,
  QueryGoalsResSchema,
} from '@memoflow/goal-contracts';
import {
  createGoalTransportHandlers,
  GoalController,
  type GoalApplicationPort,
  type GoalWorkspaceQueryService,
} from '@memoflow/goal/mobile';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { error, ok, type Result } from '@memoflow/transport-contracts/result';
import { offlineContext } from './offline-context';

type Call<T> = (cx: ExecutionContext) => Promise<Result<T>>;

export function createOfflineGoalClient(
  api: GoalApplicationPort,
  workspace: GoalWorkspaceQueryService,
  getIdentityId: () => string,
  requestSync: () => void,
): GoalClientPort {
  const controller = new GoalController(createGoalTransportHandlers(api));
  async function run<T>(call: Call<T>): Promise<Result<T>> {
    const identity = getIdentityId();
    if (!identity) return error('UNAUTHORIZED', 'No matching identity for offline Goal access');
    return call(offlineContext(identity));
  }

  // The shared controller erases several response types. Decode only successes.
  async function read<T>(
    schema: { parse(value: unknown): T },
    call: Call<unknown>,
  ): Promise<Result<T>> {
    const result = await run(call);
    return result.ok ? ok(schema.parse(result.data)) : result;
  }

  async function write(call: Call<unknown>) {
    const result = await read(GoalMutationReceiptSchema, call);
    if (result.ok) requestSync();
    return result;
  }

  const client: IGoalApiClient = {
    getGoals: (params) =>
      read(QueryGoalsResSchema, (cx) =>
        controller.list({ ...params, includeKeyResults: params?.includeChildren }, cx),
      ),
    getHomeSummary: () => run((cx) => controller.homeSummary(cx)),
    getGoalById: (id, children) =>
      read(GoalClientDTOSchema, (cx) => controller.get(id, cx, children)),
    searchGoals: (params) =>
      read(QueryGoalsResSchema, (cx) => controller.search(params.query, cx, params.systemView)),
    getGoalAggregateView: (id) => run((cx) => controller.getAggregate(id, cx)),
    getGoalWorkspace: (id, input) => run((cx) => workspace.getWorkspace(cx.identityId, id, input)),
    getGoalWorkspaceTasks: (id, input) =>
      run((cx) => workspace.listTasks(cx.identityId, id, input)),
    getGoalWorkspaceKnowledge: (id, input) =>
      run((cx) => workspace.listKnowledge(cx.identityId, id, input)),
    createGoal: (input) => write((cx) => controller.create(input, cx)),
    updateGoal: (id, input) => write((cx) => controller.update(id, input, cx)),
    deleteGoal: (id, input) => write((cx) => controller.delete(id, input.expectedVersion, cx)),
    cloneGoal: (id, input) => write((cx) => controller.cloneGoal(id, input, cx)),
    planGoal: (id, version) => write((cx) => controller.plan(id, version, cx)),
    activateGoal: (id, version) => write((cx) => controller.activate(id, version, cx)),
    completeGoal: (id, version) => write((cx) => controller.complete(id, version, cx)),
    archiveGoal: (id, version) => write((cx) => controller.archive(id, version, cx)),
    abandonGoal: (id, version) => write((cx) => controller.abandon(id, version, cx)),
    getKeyResultsByGoal: (id) =>
      read(KeyResultListResSchema, (cx) => controller.getKeyResults(id, cx)),
    addKeyResultForGoal: (id, input) =>
      write(async (cx) => {
        const parsed = AddKeyResultSchema.safeParse({ ...input, goalId: id });
        return parsed.success
          ? controller.addKeyResult(id, parsed.data, cx)
          : error('VALIDATION_ERROR', parsed.error.message);
      }),
    updateKeyResultForGoal: (id, kr, input) =>
      write((cx) => controller.updateKeyResult(id, kr, input, cx)),
    deleteKeyResultForGoal: (id, kr, input) =>
      write((cx) => controller.deleteKeyResult(id, kr, input, cx)),
    batchUpdateKeyResultWeights: (id, input) =>
      write(async (cx) => {
        const parsed = BatchUpdateKeyResultWeightsReqSchema.safeParse(input);
        return parsed.success
          ? controller.batchUpdateKeyResultWeights(id, parsed.data, cx)
          : error('VALIDATION_ERROR', parsed.error.message);
      }),
    createGoalReview: (id, input) => write((cx) => controller.addReview(id, input, cx)),
    getGoalReviewsByGoal: (id) =>
      read(GoalReviewListResSchema, (cx) => controller.listReviews(id, cx)),
    getGoalReviewContext: (id, input) =>
      read(GoalReviewSystemContextSchema, (cx) => controller.getReviewContext(id, input, cx)),
    updateGoalReview: (id, review, input) =>
      write((cx) => controller.updateReview(id, review, input, cx)),
    deleteGoalReview: (id, review, input) =>
      write((cx) => controller.deleteReview(id, review, input, cx)),
    createGoalRecord: (id, kr, input) =>
      write(async (cx) => {
        const parsed = CreateGoalRecordSchema.safeParse({ ...input, keyResultId: kr });
        return parsed.success
          ? controller.createRecord(id, kr, parsed.data, cx)
          : error('VALIDATION_ERROR', parsed.error.message);
      }),
    updateGoalRecord: (id, kr, record, input) =>
      write((cx) => controller.updateRecord(id, kr, record, input, cx)),
    getGoalRecordsByKeyResult: (id, kr, params) =>
      read(GoalRecordListResSchema, (cx) => controller.listRecordsByKeyResult(id, kr, params, cx)),
    getGoalRecordsByGoal: (id, params) =>
      read(GoalRecordListResSchema, (cx) => controller.listRecordsByGoal(id, params, cx)),
    deleteGoalRecord: (id, kr, record, input) =>
      write((cx) => controller.deleteRecord(id, kr, record, input, cx)),
  };
  return createGoalClientService(client);
}
