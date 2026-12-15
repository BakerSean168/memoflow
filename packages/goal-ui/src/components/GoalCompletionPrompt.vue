<template>
  <AlertDialog :open="promptGoal !== null" @update:open="(open: boolean) => !open && dismiss()">
    <AlertDialogContent data-testid="goal-completion-prompt-dialog">
      <AlertDialogHeader>
        <AlertDialogTitle>{{ t('goal.list.completionPromptTitle') }}</AlertDialogTitle>
        <AlertDialogDescription>
          {{ t('goal.list.completionPromptDescription', { name: promptGoal?.name ?? '' }) }}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <Button
          variant="outline"
          data-testid="goal-completion-prompt-cancel"
          :disabled="confirming"
          @click="dismiss"
        >
          {{ t('common.cancel') }}
        </Button>
        <Button
          data-testid="goal-completion-prompt-confirm"
          :disabled="confirming"
          @click="confirm"
        >
          {{ t('goal.list.completionPromptConfirm') }}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
</template>

<script setup lang="ts">
import { toRef } from 'vue';
import { useI18n } from 'vue-i18n';
import type { GoalClientDTO } from '@memoflow/goal-contracts';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from '@memoflow/ui-vue-shadcn';
import { useGoalCompletionPrompt } from '../composables/useGoalCompletionPrompt';

const props = defineProps<{
  goals: readonly GoalClientDTO[];
  completeGoal: (id: string) => Promise<boolean>;
}>();

const { t } = useI18n();
const { promptGoal, confirming, dismiss, confirm } = useGoalCompletionPrompt(
  toRef(props, 'goals'),
  props.completeGoal,
);
</script>
