/**
 * List Goals Use Case
 *
 * 获取用户目标列表的应用服务
 * 遵循共享 Result<T> contract
 */

import type { IGoalRepository } from '../../../domain';
import { Goal } from '../../../domain';
import type { ListGoalsQuery, QueryGoalsRes } from '@memoflow/goal-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { ok } from '@memoflow/transport-contracts/result';

/**
 * List Goals Use Case
 */
export class ListGoalsUseCase {
  constructor(private readonly goalRepository: IGoalRepository) {}

  async execute(input: ListGoalsQuery): Promise<Result<QueryGoalsRes>> {
    // List summaries always report key-result counts derived from the loaded
    // aggregate; `includeKeyResults` only controls whether the response also
    // exposes the full keyResults detail list.
    const goals = await this.goalRepository.findByIdentityId(input.identityId, {
      includeChildren: true,
      status: input.status?.[0],
      systemView: input.systemView,
      labelIdsAll: input.labelIdsAll,
    });

    const normalizedQuery = input.query?.trim().toLowerCase();
    const filteredGoals = normalizedQuery
      ? goals.filter(
          (g) =>
            g.name.toLowerCase().includes(normalizedQuery) ||
            g.summary?.toLowerCase().includes(normalizedQuery),
        )
      : goals;

    const page = input.page ?? 1;
    const pageSize = input.pageSize ?? filteredGoals.length;
    const total = filteredGoals.length;

    return ok({
      data: filteredGoals.map((g: Goal) => g.toClientDTO(Boolean(input.includeKeyResults))),
      pagination: {
        page,
        pageSize,
        total,
        hasMore: page * pageSize < total,
        totalPages: pageSize > 0 ? Math.ceil(total / pageSize) : 0,
      },
    });
  }
}
