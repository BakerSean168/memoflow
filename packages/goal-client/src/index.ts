/**
 * Goal client seam.
 *
 * Public goal contracts stay centralized in
 * `@memoflow/goal-contracts`.
 * Callers depend on this seam instead of the old application-client /
 * infrastructure-client layered exports.
 */

import type { IResultHttpClient } from '@memoflow/http-client';
import {
  GoalClientService,
  createGoalClientService,
  createGoalServiceFromHttpClient,
  type GoalClientPort,
} from './application-client';
import {
  GoalHttpAdapter,
  createGoalHttpAdapters,
  type GoalHttpAdapters,
} from './infrastructure-client/adapters/http';
import {
  GoalIpcAdapter,
  createGoalIpcAdapters,
  type GoalIpcAdapters,
} from './infrastructure-client/adapters/ipc';
import type { IGoalApiClient, IResultIpcClient } from './infrastructure-client/adapters/types';

export type {
  GoalClientPort,
  GoalHttpAdapters,
  GoalIpcAdapters,
  IGoalApiClient,
  IResultHttpClient,
  IResultIpcClient,
};

/**
 * Owner-native editing protocol. The Goal renderer implements it; AI surfaces
 * consume it through the host. It lives with the client seam because the
 * provider (goal-ui) cannot be a dependency of other UI packages.
 */
export type {
  GoalDraftKeyResult,
  GoalNativeDraft,
  GoalNativeDraftState,
  GoalNativeEditSession,
  GoalNativeField,
  GoalNativePatch,
  GoalNativeSubmitContext,
} from './application-client';

export function createGoalHttpClient(httpClient: IResultHttpClient): GoalClientPort {
  return createGoalServiceFromHttpClient(httpClient);
}

export function createGoalIpcClient(ipcClient: IResultIpcClient): GoalClientPort {
  const adapters = createGoalIpcAdapters(ipcClient);
  return createGoalClientService(adapters.goal);
}

export {
  GoalClientService,
  GoalHttpAdapter,
  GoalIpcAdapter,
  createGoalClientService,
  createGoalHttpAdapters,
  createGoalIpcAdapters,
};

// Runtime-neutral Goal arithmetic now lives in @memoflow/goal-contracts; these
// named re-exports keep the client seam stable without widening its surface.
export {
  appendGoalRecordSnapshot,
  calculateKeyResultProgress,
  createGoalRecordAggregationSnapshot,
  previewGoalRecord,
} from '@memoflow/goal-contracts';
export type {
  GoalRecordPreview,
  KeyResultProgressCalculation,
  KeyResultProgressDirection,
} from '@memoflow/goal-contracts';
