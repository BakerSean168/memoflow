import { useGoalUiHost } from '../goal-ui-host';
import {
  computed,
  inject,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  reactive,
  ref,
  watch,
} from 'vue';
import { useI18n } from 'vue-i18n';
import {
  GoalStatus,
  type GoalStatus as GoalStatusValue,
  type GoalReminderConfigDTO,
  type GoalClientDTO,
  type GoalTimeframe,
} from '@memoflow/goal-contracts';

import { validateGoalNativePatch } from './validateGoalNativePatch';

import { useGoal } from './useGoal';

import { useGoalDraftCheckpoint } from './useGoalDraftCheckpoint';

import type {
  GoalDraftKeyResult as DraftKeyResult,
  GoalNativeDraft,
  GoalNativeSubmitContext,
  GoalNativeEditSession,
} from '@memoflow/goal-client';

import { createGoalSubmission } from './goalSubmission';
export interface GoalEditSessionProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly goal: GoalClientDTO | null;
  readonly presentation: 'dialog' | 'panel';
}
export interface GoalEditSessionEmit {
  (event: 'session-change', value: GoalNativeEditSession | null): void;
  (event: 'update:open', value: boolean): void;
  (event: 'dirty-change', value: boolean): void;
  (event: 'busy-change', value: boolean): void;
  (event: 'created', value: GoalClientDTO): void;
  (event: 'updated', value: GoalClientDTO): void;
}
export function useGoalNativeEditSession(props: GoalEditSessionProps, emit: GoalEditSessionEmit) {
  const goalHost = useGoalUiHost();
  const { useLabelCatalog } = goalHost;
  const { useTransientFeedback } = goalHost;
  const { useDialogCloseGuard } = goalHost;
  const { GOAL_DRAFT_CHECKPOINT_KEY } = goalHost;
  const { GOAL_SERVICE_KEY } = goalHost;
  const { AI_WORKFLOW_RUNTIME_KEY } = goalHost;
  const { subscribeWorkspaceEvents } = goalHost;
  const { t } = useI18n();
  const { createGoal, updateGoal, transitionGoalStatus, isSaving, lastCreateRejected } = useGoal();
  const checkpointStore = inject(GOAL_DRAFT_CHECKPOINT_KEY, undefined);
  const checkpoint = useGoalDraftCheckpoint(checkpointStore);
  const ownerService = inject(GOAL_SERVICE_KEY, undefined);
  const workflowRuntime = inject(AI_WORKFLOW_RUNTIME_KEY, undefined);
  const checkpointLoading = ref(false);
  const checkpointMessage = computed(() => {
    const status = checkpoint.status.value;
    if (status === 'idle') return '';
    if (krEditorOpen.value && (status === 'saved' || status === 'saving'))
      return t('goal.dialog.checkpointKeyResultEditing');
    return t(`goal.dialog.checkpoint${status[0]!.toUpperCase()}${status.slice(1)}`);
  });
  const restoredWorkflowRunId = ref<string | null>(null);
  const controlOwnerId = ref<string | null>(null);
  let checkpointEpoch = 0;
  const submitting = ref(false);
  const editingBlocked = ref(false);
  // Session-local capability: the scoped AI handle can mutate while user commands cannot.
  // Reload invalidates the handle; the durable workflow restores only through a fresh safety check.
  const control = ref<symbol | null>(null);
  // Once the AI has projected a draft and coordinated submit/cancel, the owner must be
  // able to confirm or dismiss it even though the AI capability still holds `control`.
  // `isBusy` keeps inputs locked during AI patching; `interactionBusy` gates only the
  // Save and guarded header-close affordances so the owner can always settle a review.
  const coordinated = ref(false);
  const isBusy = computed(
    () =>
      checkpointLoading.value ||
      submitting.value ||
      isSaving.value ||
      editingBlocked.value ||
      control.value !== null,
  );
  const fieldsBusy = computed(() => isBusy.value || checkpoint.blocked.value);
  const interactionBusy = computed(
    () =>
      submitting.value ||
      isSaving.value ||
      editingBlocked.value ||
      (control.value !== null && !coordinated.value),
  );
  watch(isBusy, (busy) => emit('busy-change', busy), { immediate: true, flush: 'sync' });
  const {
    options: labelOptions,
    isLoading: labelsLoading,
    createLabel,
    resolveNames,
  } = useLabelCatalog();

  const draft = reactive<GoalNativeDraft>({
    name: '',
    summary: '',
    description: '',
    status: GoalStatus.Planned as GoalStatusValue,
    start: null as GoalTimeframe | null,
    target: null as GoalTimeframe | null,
    reminderConfig: null as GoalReminderConfigDTO | null,
    labelIds: [] as string[],
    keyResults: [] as DraftKeyResult[],
  });
  const nameInput = ref<{ $el: HTMLTextAreaElement } | null>(null);
  const summaryInput = ref<{ $el: HTMLTextAreaElement } | null>(null);
  const descriptionInput = ref<{ $el: HTMLTextAreaElement } | null>(null);
  let submitCoordinator: (() => Promise<void>) | null = null;
  let cancelCoordinator: (() => Promise<void>) | null = null;
  let invalidateSession: (() => void) | null = null;

  // Only JSON value fields enter this owner contract; detach inbound and outbound values.
  function copyValue<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }
  function publishSession(): void {
    invalidateSession?.();
    let active = true;
    invalidateSession = () => {
      active = false;
    };
    function makeSession(capability?: symbol): GoalNativeEditSession {
      function assertActive(): void {
        if (!active || !props.open || (capability && control.value !== capability))
          throw new Error('Goal edit session is closed');
      }
      function assertAuthority(): void {
        assertActive();
        if (control.value !== null && control.value !== capability)
          throw new Error('Goal edit session is controlled by AI');
      }
      function assertEditable(): void {
        assertAuthority();
        if (checkpointLoading.value || submitting.value || isSaving.value || editingBlocked.value)
          throw new Error('Goal edit session is busy');
      }
      const session: GoalNativeEditSession = {
        claimControl(ownerId) {
          assertEditable();
          if (checkpoint.blocked.value) {
            if (restoredWorkflowRunId.value === ownerId && checkpoint.adoptWorkflow(ownerId))
              restoredWorkflowRunId.value = null;
            else throw new Error('Goal draft requires checkpoint reconciliation');
          }
          if (!ownerId.trim() || control.value !== null || krEditorOpen.value)
            throw new Error('Goal edit session cannot be claimed');
          const token = Symbol(ownerId);
          control.value = token;
          controlOwnerId.value = ownerId;
          return makeSession(token);
        },
        releaseControl() {
          assertAuthority();
          if (!capability) return;
          if (submitting.value || isSaving.value) throw new Error('Goal edit session is busy');
          control.value = null;
          editingBlocked.value = false;
        },
        detachWorkflow() {
          assertAuthority();
          if (submitting.value || isSaving.value) throw new Error('Goal edit session is busy');
          // Unlike review handoff, a terminated run must never coordinate a later Save/Cancel.
          submitCoordinator = null;
          cancelCoordinator = null;
          coordinated.value = false;
          editingBlocked.value = false;
          control.value = null;
          controlOwnerId.value = null;
        },
        setEditingBlocked(blocked) {
          assertAuthority();
          editingBlocked.value = blocked;
        },
        patch(changes) {
          assertEditable();
          // Preflight the whole patch before touching the canonical draft.
          if (changes.keyResults && krEditorOpen.value)
            throw new Error('Finish the native Key Result editor first');
          if (changes.keyResult) {
            if (krEditorOpen.value) throw new Error('Finish the native Key Result editor first');
            const { index } = changes.keyResult;
            if (!Number.isInteger(index) || !(changes.keyResults ?? draft.keyResults)[index])
              throw new Error('Key Result position is invalid');
          }
          const detached = copyValue(changes);
          if (capability) validateGoalNativePatch(draft, detached, persistedStatus.value);
          changes = detached;
          // Explicit field allowlist: arbitrary component state cannot be patched.
          if (changes.keyResults !== undefined) draft.keyResults = copyValue(changes.keyResults);
          if (changes.name !== undefined) draft.name = changes.name;
          if (changes.summary !== undefined) draft.summary = changes.summary;
          if (changes.description !== undefined) draft.description = changes.description;
          if (changes.status !== undefined) draft.status = changes.status;
          if (changes.start !== undefined) draft.start = copyValue(changes.start);
          if (changes.target !== undefined) draft.target = copyValue(changes.target);
          if (changes.reminderConfig !== undefined)
            draft.reminderConfig = copyValue(changes.reminderConfig);
          if (changes.labelIds !== undefined) draft.labelIds = [...changes.labelIds];
          if (changes.keyResult) {
            const { index, changes: childChanges } = changes.keyResult;
            const child = draft.keyResults[index];
            const fields = [
              'title',
              'description',
              'calculationMethod',
              'initialValue',
              'currentValue',
              'targetValue',
              'target',
              'unit',
              'weight',
            ] as const;
            for (const field of fields) {
              if (childChanges[field] !== undefined) {
                Object.assign(child, { [field]: copyValue(childChanges[field]) });
              }
            }
          }
        },
        addChild(child) {
          assertEditable();
          if (krEditorOpen.value) throw new Error('Finish the native Key Result editor first');
          const {
            id,
            title,
            description,
            calculationMethod,
            initialValue,
            currentValue,
            targetValue,
            target,
            unit,
            weight,
          } = child;
          if (capability)
            validateGoalNativePatch(
              draft,
              { keyResults: [...draft.keyResults, child] },
              persistedStatus.value,
            );
          draft.keyResults.push(
            copyValue({
              ...(id ? { id } : {}),
              title,
              description,
              calculationMethod,
              initialValue,
              currentValue,
              targetValue,
              target,
              unit,
              weight,
            }),
          );
        },
        removeChild(index) {
          assertEditable();
          if (krEditorOpen.value) throw new Error('Finish the native Key Result editor first');
          if (!Number.isInteger(index) || !draft.keyResults[index])
            throw new Error('Key Result position is invalid');
          if (capability)
            validateGoalNativePatch(
              draft,
              { keyResults: draft.keyResults.filter((_item, position) => position !== index) },
              persistedStatus.value,
            );
          draft.keyResults.splice(index, 1);
        },
        async focus(field) {
          assertActive();
          await nextTick();
          assertActive();
          const inputs = { name: nameInput, summary: summaryInput, description: descriptionInput };
          inputs[field].value?.$el.focus();
        },
        coordinateSubmit(submit, cancel) {
          assertEditable();
          if (props.mode !== 'create')
            throw new Error('Submission coordination requires create mode');
          submitCoordinator = submit;
          cancelCoordinator = cancel;
          coordinated.value = true;
        },
        async requestSubmit(context) {
          assertEditable();
          if (submitCoordinator && !context)
            throw new Error('Coordinated Goal submit requires owner context');
          return saveOwner(context, capability);
        },
        requestCancel() {
          assertEditable();
          // Programmatic owner/workflow cancellation is not a user dismissal.
          // Bypass the dirty-close prompt so automation cannot deadlock on UI confirmation.
          publishOpen(false);
        },
        readDraftState() {
          assertActive();
          return {
            revision: draftRevision.value,
            mode: props.mode,
            goalId: props.mode === 'edit' && props.goal ? String(props.goal.id) : null,
            draft: copyValue(draft),
            dirty: snapshotDraft() !== initialSnapshot.value,
            busy: isBusy.value,
            ...(restoredWorkflowRunId.value
              ? { restoredWorkflowRunId: restoredWorkflowRunId.value }
              : {}),
            error: formError.value,
          };
        },
      };
      return session;
    }
    emit('session-change', makeSession());
  }
  function retireSession(): void {
    control.value = null;
    editingBlocked.value = false;
    coordinated.value = false;
    invalidateSession?.();
    emit('session-change', null);
  }
  onBeforeUnmount(retireSession);
  onDeactivated(retireSession);
  onActivated(() => {
    if (props.open) publishSession();
  });

  const initialSnapshot = ref('');
  const draftRevision = ref(0);
  const isDirty = computed(() => props.open && snapshotDraft() !== initialSnapshot.value);
  const labelCreateError = ref<string | null>(null);
  const formError = ref<string | null>(null);
  const nameLimitFeedback = useTransientFeedback();
  const nameTouched = ref(false);
  const nameError = computed(() =>
    nameTouched.value && !draft.name.trim()
      ? t('goal.dialog.titleRequired')
      : nameLimitFeedback.visible.value
        ? t('goal.dialog.nameLimitExceeded')
        : '',
  );
  const summaryLimitFeedback = useTransientFeedback();
  const descriptionLimitFeedback = useTransientFeedback();
  watch(
    () => draft.name,
    (value) => {
      if (value.length < 80) nameLimitFeedback.hide();
    },
  );
  const krEditorOpen = ref(false);
  const persistedStatus = computed(() =>
    props.mode === 'edit' ? (props.goal?.status ?? GoalStatus.Planned) : GoalStatus.Planned,
  );
  function snapshotDraft(): string {
    return JSON.stringify(draft);
  }
  function mapKeyResult(goalKr: NonNullable<GoalClientDTO['keyResults']>[number]): DraftKeyResult {
    return {
      id: goalKr.id,
      title: goalKr.title,
      description: goalKr.description,
      calculationMethod: goalKr.progress.aggregationMethod,
      initialValue: goalKr.progress.initialValue,
      currentValue: goalKr.progress.currentValue,
      targetValue: goalKr.progress.targetValue,
      target: copyValue(goalKr.target),
      unit: goalKr.progress.unit,
      weight: goalKr.weight,
    };
  }
  function reset(): void {
    const goal = props.mode === 'edit' ? props.goal : null;
    draft.name = goal?.name ?? '';
    draft.summary = goal?.summary ?? '';
    draft.description = goal?.description ?? '';
    draft.status = goal?.status ?? GoalStatus.Planned;
    draft.start = goal?.start ? { ...goal.start } : null;
    draft.target = goal?.target ? { ...goal.target } : null;
    draft.reminderConfig = goal?.reminderConfig
      ? {
          enabled: goal.reminderConfig.enabled,
          triggers: goal.reminderConfig.triggers.map((trigger) => ({ ...trigger })),
        }
      : null;
    draft.labelIds = goal?.labels.map((label) => label.id) ?? [];
    draft.keyResults = goal?.keyResults?.map(mapKeyResult) ?? [];
    labelCreateError.value = null;
    formError.value = null;
    nameTouched.value = false;
    nameLimitFeedback.hide();
    summaryLimitFeedback.hide();
    descriptionLimitFeedback.hide();
    krEditorOpen.value = false;
    submitCoordinator = null;
    cancelCoordinator = null;
    editingBlocked.value = false;
    coordinated.value = false;
    initialSnapshot.value = snapshotDraft();
    emit('dirty-change', false);
  }

  const { persistDraft } = createGoalSubmission({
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
  });

  watch(
    () => [props.open, props.mode, props.goal?.id, props.presentation] as const,
    async ([isOpen]) => {
      const epoch = ++checkpointEpoch;
      checkpoint.stop();
      restoredWorkflowRunId.value = null;
      checkpointLoading.value = false;
      controlOwnerId.value = null;
      retireSession();
      if (isOpen) {
        reset();
        if (props.mode === 'create' && checkpointStore?.scope()) {
          checkpointLoading.value = true;
          const saved = await checkpoint.begin();
          if (epoch !== checkpointEpoch || !props.open) return;
          if (saved) {
            Object.assign(draft, copyValue(saved.draft));
            restoredWorkflowRunId.value = saved.workflowRunId;
            emit('dirty-change', isDirty.value);
          }
          checkpointLoading.value = false;
        }
        publishSession();
        if (checkpoint.content.value && checkpoint.blocked.value) void checkCheckpoint();
      }
    },
    { immediate: true, deep: false },
  );
  watch(
    draft,
    () => {
      draftRevision.value++;
      emit('dirty-change', isDirty.value);
      if (props.open && props.mode === 'create' && !checkpointLoading.value)
        checkpoint.capture(copyValue(draft), controlOwnerId.value);
    },
    { deep: true, flush: 'sync' },
  );
  watch(
    controlOwnerId,
    (owner) => {
      if (props.open && props.mode === 'create' && !checkpointLoading.value)
        checkpoint.capture(copyValue(draft), owner);
    },
    { flush: 'sync' },
  );
  watch(
    () => checkpointStore?.scope(),
    (scope, old) => {
      if (old && scope !== old) {
        checkpointEpoch++;
        checkpoint.stop();
        retireSession();
        reset();
        publishOpen(false);
      }
    },
  );
  watch(
    () => checkpoint.content.value?.workflowRunId,
    (runId, _old, onCleanup) => {
      if (!runId || !workflowRuntime?.streamWorkspaceEvents || !props.open) return;
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      void subscribeWorkspaceEvents(workflowRuntime, {
        signal: controller.signal,
        onEvent: async (event) => {
          if (checkpoint.status.value !== 'workflow' && checkpoint.status.value !== 'pending')
            return;
          if (event.type === 'stream.ready' || event.type === 'stream.reset_required') {
            await checkCheckpoint(undefined, true);
          } else if (
            event.type === 'workflow.updated' &&
            event.data.kind === 'goal.create' &&
            event.data.runId === runId
          )
            await checkCheckpoint(event.data, true);
        },
      }).catch(() => {
        /* Explicit checking remains available; loss is not a failed Goal. */
      });
    },
  );

  async function reloadCheckpoint(): Promise<void> {
    const epoch = ++checkpointEpoch;
    checkpointLoading.value = true;
    const saved = await checkpoint.begin();
    if (epoch !== checkpointEpoch || !props.open) return;
    if (saved) Object.assign(draft, copyValue(saved.draft));
    restoredWorkflowRunId.value = saved?.workflowRunId ?? null;
    checkpointLoading.value = false;
    if (saved && checkpoint.blocked.value) await checkCheckpoint();
    else if (!saved) checkpoint.capture(copyValue(draft), controlOwnerId.value);
  }

  let checkpointCheck: Promise<void> | null = null;
  async function checkCheckpoint(
    run?: import('@memoflow/ai-contracts').AIWorkflowRunView,
    required = false,
  ): Promise<void> {
    const epoch = checkpointEpoch;
    // A pre-watermark read cannot settle a newer event or reconnect boundary.
    // Serialize calibrations, then read again (or apply the terminal payload).
    while (checkpointCheck) {
      try {
        await checkpointCheck;
      } catch {
        /* The next calibration can recover. */
      }
      if (epoch !== checkpointEpoch) return;
    }
    const record = checkpoint.content.value;
    const operation = (async () => {
      if (!record || !props.open || props.mode !== 'create') return;
      const active = () =>
        epoch === checkpointEpoch &&
        props.open &&
        checkpointStore?.scope() === checkpoint.scope.value;
      const settleReceipt = async (id: string, goal: GoalClientDTO) => {
        if (String(goal.id) !== id || !active()) return;
        await checkpoint.complete();
        if (!active()) return;
        emit('created', goal);
        publishOpen(false);
      };
      let receiptMissing = false;
      if (record.phase === 'submit_pending') {
        if (!ownerService) return;
        const result = await ownerService.getGoal(record.createId);
        if (!active()) return;
        if (result.ok) {
          await settleReceipt(record.createId, result.data);
          return;
        }
        if (result.error.code !== 'NOT_FOUND') {
          if (required) throw new Error('Goal receipt unavailable');
          return;
        }
        receiptMissing = true;
        // A missing manual receipt permits replay of this exact ID and payload,
        // never a new create intention or an automatic replacement of the draft.
        if (!record.workflowRunId) return;
      }
      if (
        record.workflowRunId?.startsWith('local-agent:') &&
        restoredWorkflowRunId.value === record.workflowRunId &&
        controlOwnerId.value === null
      ) {
        // Local Agent ownership is renderer-local, not a resumable BYOA run.
        // Any submit_pending receipt has already been checked above. A missing
        // receipt stays pending with its original ID/payload for explicit retry.
        if (await checkpoint.detachTransientWorkflow(record.workflowRunId)) {
          if (active()) restoredWorkflowRunId.value = null;
        }
        return;
      }
      if (!record.workflowRunId || !workflowRuntime) return;
      const snapshot = run ?? (await workflowRuntime.get({ runId: record.workflowRunId }));
      if (!active()) return;
      if (!snapshot) {
        if (!receiptMissing) {
          if (!ownerService) return;
          const receipt = await ownerService.getGoal(record.createId);
          if (!active()) return;
          if (receipt.ok) {
            await settleReceipt(record.createId, receipt.data);
            return;
          }
          if (receipt.error.code !== 'NOT_FOUND') {
            if (required) throw new Error('Goal receipt unavailable');
            return;
          }
        }
        if (await checkpoint.allowEditing()) {
          controlOwnerId.value = null;
          restoredWorkflowRunId.value = null;
        }
        return;
      }
      if (snapshot.kind !== 'goal.create' || snapshot.runId !== record.workflowRunId) return;
      if (snapshot.result?.referenceMap.goal) {
        if (!ownerService) return;
        const id = snapshot.result.referenceMap.goal;
        const receipt = await ownerService.getGoal(id);
        if (receipt.ok) await settleReceipt(id, receipt.data);
        else if (required) throw new Error('Goal receipt unavailable');
        return;
      }
      if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
        if (await checkpoint.allowEditing()) {
          controlOwnerId.value = null;
          restoredWorkflowRunId.value = null;
        }
      } else if (snapshot.status === 'running' || snapshot.status === 'suspended') {
        restoredWorkflowRunId.value = record.workflowRunId;
      }
    })();
    checkpointCheck = operation;
    try {
      await operation;
    } catch (error) {
      // Unknown authority keeps the draft frozen; stream calibration must also
      // reject so the transport cannot ACK a snapshot it failed to establish.
      if (required) throw error;
    } finally {
      if (checkpointCheck === operation) checkpointCheck = null;
    }
  }

  const { requestClose } = useDialogCloseGuard({
    dirty: isDirty,
    busy: interactionBusy,
    onClose: async () => {
      if (cancelCoordinator) {
        await cancelCoordinator();
        return;
      }
      await checkpoint.discard();
      publishOpen(false);
    },
  });

  function setOpen(value: boolean): void {
    if (value) {
      publishOpen(true);
      return;
    }
    void requestClose();
  }

  function publishOpen(value: boolean): void {
    if (!value) retireSession();
    emit('update:open', value);
    if (!value) emit('dirty-change', false);
  }

  async function createAndSelectLabel(name: string): Promise<void> {
    if (isBusy.value) return;
    labelCreateError.value = null;
    try {
      const label = await createLabel(name);
      if (!isBusy.value && !draft.labelIds.includes(label.id)) draft.labelIds.push(label.id);
    } catch {
      labelCreateError.value = t('common.operationFailed');
    }
  }

  async function save(): Promise<void> {
    nameTouched.value = true;
    if (submitting.value || isSaving.value || editingBlocked.value) return;
    if (submitCoordinator) {
      await submitCoordinator();
      return;
    }
    if (control.value !== null) return;
    try {
      await saveOwner();
    } catch {
      // The owner reports the failure inline; native callers still receive the rejection.
    }
  }

  async function saveOwner(
    context?: GoalNativeSubmitContext,
    capability?: symbol,
  ): Promise<GoalClientDTO | null> {
    if (
      submitting.value ||
      isSaving.value ||
      editingBlocked.value ||
      (control.value !== null && control.value !== capability)
    )
      return null;
    submitting.value = true;
    try {
      return (await persistDraft(context)) ?? null;
    } catch (error) {
      formError.value = t('common.operationFailed');
      throw error;
    } finally {
      submitting.value = false;
    }
  }

  return {
    t,
    draft,
    interactionBusy,
    fieldsBusy,
    nameInput,
    summaryInput,
    descriptionInput,
    nameTouched,
    nameError,
    nameLimitFeedback,
    summaryLimitFeedback,
    descriptionLimitFeedback,
    persistedStatus,
    labelOptions,
    labelsLoading,
    createAndSelectLabel,
    formError,
    labelCreateError,
    checkpointMessage,
    checkpoint,
    reloadCheckpoint,
    checkCheckpoint,
    submitting,
    isSaving,
    saveOwner,
    krEditorOpen,
    setOpen,
    save,
  };
}
