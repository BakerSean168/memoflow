<template>
  <section
    class="pointer-events-auto rounded-xl border bg-background p-3 shadow-lg"
    data-testid="ai-native-request"
  >
    <p role="status">{{ t(`aiAssistant.local.${request.status}`) }}</p>
    <p v-if="request.errorMessage" role="alert">{{ request.errorMessage }}</p>
    <form
      v-if="
        request.request.type === 'user_input' &&
        (request.status === 'pending' || request.status === 'sending')
      "
      class="space-y-3"
      @submit.prevent="answer"
    >
      <label
        v-for="question in request.request.questions"
        :key="question.id"
        class="block space-y-1 text-sm"
      >
        <span>{{ question.prompt }}</span>
        <Select
          v-if="question.options.length"
          :model-value="answers[question.id] as string"
          :disabled="request.status !== 'pending'"
          @update:model-value="setAnswer(question.id, $event)"
        >
          <SelectTrigger class="w-full" :aria-label="question.prompt">
            <SelectValue :placeholder="t('aiAssistant.local.chooseAnswer')" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="option in question.options" :key="option" :value="option">
              {{ option }}
            </SelectItem>
          </SelectContent>
        </Select>
        <Input
          v-else
          v-model="answers[question.id]"
          :disabled="request.status !== 'pending'"
          :maxlength="8000"
          required
        />
        <span v-if="answerErrors[question.id]" role="alert" class="block text-xs text-destructive">
          {{ answerErrors[question.id] }}
        </span>
      </label>
      <Button type="submit" size="sm" :disabled="request.status !== 'pending'">{{
        t('aiAssistant.local.answer')
      }}</Button>
    </form>
  </section>
</template>
<script setup lang="ts">
import { reactive } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@memoflow/ui-vue-shadcn';
import type { LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import type { ChatNativeRequest } from '../composables/types';
const props = defineProps<{ request: ChatNativeRequest }>();
const emit = defineEmits<{ respond: [response: LocalAgentRequestResponse['response']] }>();
const { t } = useI18n();
const answers = reactive<Record<string, string>>({});
const answerErrors = reactive<Record<string, string>>({});

function setAnswer(questionId: string, value: unknown) {
  answers[questionId] = typeof value === 'string' ? value : '';
  if (answers[questionId]!.trim()) delete answerErrors[questionId];
}

function answer() {
  if (props.request.request.type !== 'user_input') return;
  const missing = props.request.request.questions.filter(
    (question) => question.options.length && !(answers[question.id] ?? '').trim(),
  );
  if (missing.length) {
    for (const question of missing) {
      answerErrors[question.id] = t('aiAssistant.local.answerRequired');
    }
    return;
  }
  emit('respond', {
    type: 'user_input',
    answers: props.request.request.questions.map((q) => ({
      questionId: q.id,
      values: [answers[q.id] ?? ''],
    })),
  });
}
</script>
