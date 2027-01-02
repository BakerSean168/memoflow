import type { Ref } from 'vue';
import {
  CreateGoalSchema,
  UpdateGoalSchema,
  ReminderTriggerType,
  goalTimeframeEndBoundary,
  goalTimeframeStartBoundary,
  type GoalClientDTO,
  type GoalStatus,
} from '@memoflow/goal-contracts';
import type { GoalNativeDraft, GoalNativeSubmitContext } from '@memoflow/goal-client';
import type { GoalEditSessionProps, GoalEditSessionEmit } from './useGoalNativeEditSession';
import type { useGoal } from './useGoal';
import type { useGoalDraftCheckpoint } from './useGoalDraftCheckpoint';
import type { useGoalUiHost } from '../goal-ui-host';
import type { GoalDraftCheckpointStore } from '../infrastructure/goal-draft-checkpoint.indexeddb';
import { isGoalStatusTransitionAllowed } from './goalStatusTransitions';

type GoalCommands = ReturnType<typeof useGoal>;
export interface GoalSubmissionDependencies {
  props: GoalEditSessionProps;
  emit: GoalEditSessionEmit;
  t: (key: string) => string;
  draft: GoalNativeDraft;
  formError: Ref<string | null>;
  isSaving: Ref<boolean>;
  krEditorOpen: Ref<boolean>;
  persistedStatus: Readonly<Ref<GoalStatus>>;
  checkpointStore: GoalDraftCheckpointStore | undefined;
  checkpoint: ReturnType<typeof useGoalDraftCheckpoint>;
  controlOwnerId: Ref<string | null>;
  createGoal: GoalCommands['createGoal'];
  updateGoal: GoalCommands['updateGoal'];
  transitionGoalStatus: GoalCommands['transitionGoalStatus'];
  lastCreateRejected: GoalCommands['lastCreateRejected'];
  resolveNames: ReturnType<ReturnType<typeof useGoalUiHost>['useLabelCatalog']>['resolveNames'];
  checkCheckpoint: () => Promise<void>;
  publishOpen: (value: boolean) => void;
}
export function createGoalSubmission(deps: GoalSubmissionDependencies) {
  const {
    props,
    t,
    draft,
    formError,
    isSaving,
    krEditorOpen,
    persistedStatus,
    checkpointStore,
    checkpoint,
    controlOwnerId,
    createGoal,
    updateGoal,
    transitionGoalStatus,
    lastCreateRejected,
    resolveNames,
    checkCheckpoint,
    publishOpen,
    emit,
  } = deps;
  const snapshotDraft = () => JSON.stringify(draft);
  const copyValue = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  function validatePlanningWindow(): boolean {
    if (!draft.start || !draft.target) return true;
    if (goalTimeframeStartBoundary(draft.start) <= goalTimeframeEndBoundary(draft.target)) {
      return true;
    }
    formError.value = t('goal.dialog.invalidPlanningWindow');
    return false;
  }

  function validateReminderConfig(): boolean {
    const config = draft.reminderConfig;
    if (!config?.enabled) return true;
    for (const trigger of config.triggers.filter((item) => item.enabled)) {
      if (trigger.type === ReminderTriggerType.RemainingDays && !draft.target) {
        formError.value = t('goal.dialog.reminderRemainingDaysRequiresTargetDate');
        return false;
      }
      if (
        trigger.type === ReminderTriggerType.TimeProgressPercentage &&
        (!draft.start || !draft.target)
      ) {
        formError.value = t('goal.dialog.reminderTimeProgressRequiresRange');
        return false;
      }
    }
    return true;
  }

  async function persistDraft(
    context?: GoalNativeSubmitContext,
  ): Promise<GoalClientDTO | undefined> {
    formError.value = null;
    const identityScope = checkpointStore?.scope();
    const sameIdentity = () => checkpointStore?.scope() === identityScope;
    if (
      context &&
      (props.mode !== 'create' ||
        JSON.stringify(context.expectedDraft) !== snapshotDraft() ||
        context.keyResultIds.length !== draft.keyResults.length)
    ) {
      formError.value = t('common.operationFailed');
      return;
    }
    if (
      isSaving.value ||
      !draft.name.trim() ||
      krEditorOpen.value ||
      !validatePlanningWindow() ||
      !validateReminderConfig()
    )
      return;
    const requestedStatus = draft.status;
    if (!isGoalStatusTransitionAllowed(persistedStatus.value, requestedStatus)) {
      formError.value = t('goal.dialog.invalidStatusTransition');
      return;
    }
    // Semantic edits share the same owner validation as manual submission, including
    // constraints normally enforced while committing a native KR row.
    if (draft.keyResults.some((item) => !item.title.trim())) {
      formError.value = t('common.operationFailed');
      return;
    }
    if (draft.keyResults.some((item) => item.initialValue === item.targetValue)) {
      formError.value = t('goal.dialog.krInitialTargetConflict');
      return;
    }
    const labelIds = [...draft.labelIds];
    const common = {
      name: draft.name.trim(),
      summary: draft.summary.trim() || undefined,
      description: draft.description.trim() || undefined,
      start: draft.start ?? undefined,
      target: draft.target ?? undefined,
      labelIds,
    };

    if (props.mode === 'edit' && props.goal) {
      const req = {
        expectedVersion: props.goal.version,
        ...common,
        summary: common.summary ?? null,
        description: common.description ?? null,
        start: common.start ?? null,
        target: common.target ?? null,
        reminderConfig: draft.reminderConfig,
        // Current is an editable tracking seed only for newly created key results.
        keyResults: draft.keyResults.map(({ id, currentValue, ...definition }) =>
          id ? { ...definition, id } : { ...definition, currentValue },
        ),
      };
      const parsed = UpdateGoalSchema.safeParse(req);
      if (!parsed.success) {
        formError.value = parsed.error.issues[0]?.message ?? t('common.operationFailed');
        return;
      }
      const saved = await updateGoal(String(props.goal.id), parsed.data);
      if (!saved) {
        formError.value = t('common.operationFailed');
        return;
      }
      if (!sameIdentity()) return;
      const finalGoal = await transitionGoalStatus(saved, requestedStatus);
      if (!sameIdentity()) return;
      emit('updated', finalGoal ?? saved);
      publishOpen(false);
      return finalGoal ?? saved;
    }

    const req = {
      ...common,
      ...(context
        ? { id: context.createId, nativeAiLease: context.nativeAiLease }
        : checkpoint.content.value
          ? { id: checkpoint.content.value.createId }
          : {}),
      ...(draft.reminderConfig ? { reminderConfig: draft.reminderConfig } : {}),
      initialKeyResults: draft.keyResults.map(({ id: _id, ...item }, index) => ({
        ...item,
        ...(context ? { id: context.keyResultIds[index] } : {}),
      })),
    };
    const parsed = CreateGoalSchema.safeParse(req);
    if (!parsed.success) {
      formError.value = parsed.error.issues[0]?.message ?? t('common.operationFailed');
      return;
    }
    if (context?.pendingLabelNames.length) {
      const resolved = await resolveNames(context.pendingLabelNames);
      parsed.data.labelIds = [...new Set([...labelIds, ...resolved])];
    }
    if (!(await checkpoint.prepare(copyValue(draft), context?.createId, controlOwnerId.value)))
      return;
    // First save can precede autosave completion; the checkpoint allocates the stable ID.
    if (!context && checkpoint.content.value) parsed.data.id = checkpoint.content.value.createId;
    context?.onCreateAttempt?.();
    const saved = await createGoal(parsed.data);
    if (!saved) {
      formError.value = t('common.operationFailed');
      if (!context && lastCreateRejected?.value) await checkpoint.allowEditing();
      else if (!context) void checkCheckpoint();
      return;
    }
    if (!sameIdentity()) return;
    const finalGoal = await transitionGoalStatus(saved, requestedStatus);
    await checkpoint.complete();
    if (!sameIdentity()) return;
    emit('created', finalGoal ?? saved);
    publishOpen(false);
    return finalGoal ?? saved;
  }

  return { persistDraft };
}
