<script setup lang="ts">
import { ref } from 'vue';
import type { T3QuestionRequest } from '@memoflow/ai-client';
const props = defineProps<{
  request: T3QuestionRequest;
  respond: (type: string, fields: Record<string, unknown>) => Promise<boolean>;
}>();
const busy = ref(false);
const drafts = ref(
  props.request.questions.map((q) => ({
    customAnswer: q.initialAnswer ?? '',
    selectedOptionValues: [] as string[],
  })),
);
async function submit(dismiss = false) {
  if (busy.value) return;
  busy.value = true;
  try {
    const requestId = props.request.requestId;
    if (dismiss) await props.respond('thread.user-input.dismiss', { requestId });
    else
      await props.respond('runtime-request.respond', {
        requestId,
        drafts: Object.fromEntries(
          props.request.questions.map((q, i) => [
            q.id,
            {
              customAnswer: drafts.value[i]!.customAnswer,
              selectedOptionValues: [...drafts.value[i]!.selectedOptionValues],
            },
          ]),
        ),
      });
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <form
    class="mb-2 max-h-72 space-y-3 overflow-auto rounded-xl border p-3 text-sm"
    @submit.prevent="submit()"
  >
    <fieldset
      v-for="(q, i) in request.questions"
      :key="q.id"
      :disabled="busy || request.responseCapability === 'not_resumable'"
    >
      <legend class="font-medium">{{ q.header }}</legend>
      <p class="mb-2 whitespace-pre-wrap">
        {{ q.question }} <span v-if="q.minSelections">至少选择 {{ q.minSelections }} 项</span>
      </p>
      <label
        v-for="option in q.options"
        :key="option.value ?? option.label"
        class="flex cursor-pointer gap-2 rounded-lg p-2 hover:bg-muted"
      >
        <input
          v-if="q.multiSelect"
          v-model="drafts[i]!.selectedOptionValues"
          type="checkbox"
          :value="option.value ?? option.label"
          @change="drafts[i]!.customAnswer = ''"
        />
        <input
          v-else
          type="radio"
          :name="q.id"
          :checked="drafts[i]!.selectedOptionValues.includes(option.value ?? option.label)"
          @change="
            drafts[i]! = { customAnswer: '', selectedOptionValues: [option.value ?? option.label] }
          "
        />
        <span
          >{{ option.label }} <span class="text-muted-foreground">{{ option.description }}</span>
          <pre v-if="option.preview" class="whitespace-pre-wrap">{{ option.preview }}</pre>
        </span>
      </label>
      <textarea
        v-if="q.allowCustomAnswer !== false"
        v-model="drafts[i]!.customAnswer"
        :aria-label="q.question"
        class="mt-1 w-full rounded-lg border bg-transparent p-2"
        placeholder="输入回答"
        @input="drafts[i]!.selectedOptionValues = []"
      />
    </fieldset>
    <span v-if="request.responseCapability === 'not_resumable'">此请求已无法恢复。</span>
    <button
      v-else
      type="submit"
      class="rounded-lg bg-primary px-3 py-1 text-primary-foreground"
      :disabled="busy"
    >
      提交回答
    </button>
    <button
      v-if="request.dismissible"
      type="button"
      class="ml-3"
      :disabled="busy"
      @click="submit(true)"
    >
      跳过
    </button>
  </form>
</template>
