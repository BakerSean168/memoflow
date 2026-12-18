/**
 * Task Detail section contracts.
 *
 * The detail surface renders through presentational sections. Each section
 * receives one read-only state bag plus explicit events, so the view keeps the
 * only wiring point and every section stays a projection of what it is given.
 */
import type {
  TaskOccurrenceClientDTO,
  TaskPlanClientDTO,
  TaskReminderConfigDTO,
} from '@memoflow/task-contracts';
import type { TaskDetailPropertyEditor } from '../../composables/useTaskDetailEditors';
import type { GoalBindingOption, KeyResultBindingOption, TaskPlanViewModel } from '../types';

/** Label option shape rendered by the host label catalog. */
export interface TaskDetailLabelOption {
  readonly id: string;
  readonly name: string;
  readonly color?: string | null;
}

/** Occurrence summary rendered by the execution section. */
export interface TaskDetailExecutionSummaryState {
  total: number;
  completed: number;
  missed: number;
  skipped: number;
  pending: number;
  inProgress: number;
  completionRate: number;
}

/** Read-only state the property chip row renders. */
export interface TaskDetailPropertyChipsState {
  viewModel: TaskPlanViewModel;
  isSaving: boolean;
  activeProperty: TaskDetailPropertyEditor | null;
  scheduleChipLabel: string;
  hasMorePropertiesMenuItems: boolean;
  goalOptions: GoalBindingOption[];
  loadingGoals: boolean;
  showGoalEditor: boolean;
  labelIds: string[];
  labelOptions: readonly TaskDetailLabelOption[];
  showLabelsEditor: boolean;
  reminderTriggers: TaskReminderConfigDTO['triggers'];
  taskReminderConfig: TaskReminderConfigDTO | null;
  showReminderEditor: boolean;
}

/** Read-only state the overview article (identity + metadata rows) renders. */
export interface TaskDetailOverviewState extends TaskDetailPropertyChipsState {
  keyResultsByGoal: Record<string, KeyResultBindingOption[]>;
  loadingKeyResults: Record<string, boolean>;
  keyResultErrorsByGoal: Record<string, string | null>;
  requestKeyResults: (goalId: string, force?: boolean) => Promise<KeyResultBindingOption[]> | void;
  goalContextAvailable: boolean;
  goalContextText: string;
  goalContextKeyResultName: string | null;
  goalBindingIsLinkOnly: boolean;
  labelsPopoverOpen: boolean;
  labelsLoading: boolean;
  labelCreateError: string | null;
}

/** Read-only state the occurrence history renders. */
export interface TaskDetailOccurrenceHistoryState {
  /** Sorted recent occurrences of the plan (bounded workspace slice). */
  occurrences: TaskOccurrenceClientDTO[];
  /** True when the workspace returned at least one recent occurrence. */
  hasOccurrences: boolean;
  template: TaskPlanClientDTO;
  busyOccurrenceId: string | null;
  summary: TaskDetailExecutionSummaryState;
}
