import { updateBasicInfo, updatePlanningTime, updateSortOrder, updateReminderConfig, enableReminder, disableReminder, addReminderTrigger, removeReminderTrigger } from './goal-basic';
import { plan, activate, abandon, markAsCompleted, archive, softDelete, canBePermanentlyDeleted } from './goal-lifecycle';
import { createAndAddKeyResult, updateKeyResult, reorderKeyResults, getKeyResult, getAllKeyResults, updateKeyResultProgress, removeKeyResult, calculateProgress, areAllKeyResultsCompleted } from './goal-key-results';
import { restoreReview, createAndAddReview, getLatestReview, updateReview, removeReview } from './goal-reviews';
import { recordWeightSnapshot, getAllWeightSnapshots, getWeightSnapshotsByKeyResult } from './goal-weight-snapshots';
import { toServerDTO, toClientDTO } from './goal-serialization';

/** Facade map for aggregate behavior helpers used by direct consumers. */
export const goalAggregateMethods = {
  updateBasicInfo,
  updatePlanningTime,
  updateSortOrder,
  updateReminderConfig,
  enableReminder,
  disableReminder,
  addReminderTrigger,
  removeReminderTrigger,
  plan,
  activate,
  abandon,
  markAsCompleted,
  archive,
  softDelete,
  canBePermanentlyDeleted,
  createAndAddKeyResult,
  updateKeyResult,
  reorderKeyResults,
  getKeyResult,
  getAllKeyResults,
  updateKeyResultProgress,
  removeKeyResult,
  calculateProgress,
  areAllKeyResultsCompleted,
  restoreReview,
  createAndAddReview,
  getLatestReview,
  updateReview,
  removeReview,
  recordWeightSnapshot,
  getAllWeightSnapshots,
  getWeightSnapshotsByKeyResult,
  toServerDTO,
  toClientDTO,
};
