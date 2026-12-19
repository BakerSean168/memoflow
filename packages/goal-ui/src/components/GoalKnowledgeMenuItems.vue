<template>
  <div class="px-2 py-1.5">
    <Input
      v-model="query"
      class="h-8"
      :placeholder="t('goal.detail.searchKnowledge')"
      :disabled="disabled"
      @keydown.stop
    />
  </div>

  <DropdownMenuSeparator />

  <DropdownMenuItem v-if="loading" disabled>
    <Loader2 class="mr-2 h-4 w-4 animate-spin" />
    {{ t('common.loading') }}
  </DropdownMenuItem>

  <template v-else>
    <DropdownMenuCheckboxItem
      v-for="note in visibleCandidates"
      :key="candidateKey(note)"
      :model-value="Boolean(note.documentId && linkedIds.includes(note.documentId))"
      :disabled="disabled || savingDocumentId === candidateKey(note)"
      @update:model-value="toggleKnowledge(note)"
      @select.prevent
    >
      <Loader2
        v-if="savingDocumentId === candidateKey(note)"
        class="mr-2 h-3.5 w-3.5 animate-spin text-muted-foreground"
      />
      <FileText v-else class="mr-2 h-3.5 w-3.5 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate">{{ note.title }}</span>
    </DropdownMenuCheckboxItem>
  </template>

  <DropdownMenuItem v-if="!loading && visibleCandidates.length === 0" disabled>
    {{ query.trim() ? t('goal.detail.noKnowledgeMatches') : t('goal.detail.noStableKnowledge') }}
  </DropdownMenuItem>

  <p v-if="!referenceableKnowledge.complete.value" class="px-2 py-1.5 text-xs" role="status">
    {{ t('goal.detail.knowledgeIncomplete') }}
  </p>
  <DropdownMenuItem
    v-if="referenceableKnowledge.cursor.value"
    :disabled="loading"
    @select.prevent="referenceableKnowledge.loadMore()"
    >{{ t('goal.detail.loadMoreKnowledge') }}</DropdownMenuItem
  >
  <DropdownMenuSeparator />
  <DropdownMenuItem @click="openKnowledge">
    <BookOpen class="mr-2 h-4 w-4 text-muted-foreground" />
    {{ t('goal.detail.openKnowledgeToManage') }}
  </DropdownMenuItem>

  <DropdownMenuItem
    v-if="displayErrorMessage"
    :disabled="loading || Boolean(savingDocumentId)"
    @select.prevent="retryKnowledge"
    >{{ t('common.retry') }}</DropdownMenuItem
  >
  <p v-if="displayErrorMessage" class="px-2 py-1.5 text-xs text-destructive" role="alert">
    {{ displayErrorMessage }}
  </p>
</template>

<script setup lang="ts">
import { useGoalUiHost } from '../goal-ui-host';
const goalHost = useGoalUiHost();
const { GOAL_KNOWLEDGE_SERVICE_KEY } = goalHost;
const { useStrictInject } = goalHost;
const { useKnowledgeNoteCollection } = goalHost;
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { BookOpen, FileText, Loader2 } from '@lucide/vue';
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  Input,
} from '@memoflow/ui-vue-shadcn';
import {
  BindGoalKnowledgeNoteReqSchema,
  GoalKnowledgeLinkReqSchema,
  GoalKnowledgeListReqSchema,
} from '@memoflow/relation-contracts';

type KnowledgeCandidate = import('../goal-ui-host').KnowledgeCollectionCandidate;
function candidateKey(note: KnowledgeCandidate) {
  return note.documentId ?? `${note.bindingId}:${note.relativePath}`;
}

const props = withDefaults(
  defineProps<{
    goalId: string;
    linkedDocumentIds: string[];
    disabled?: boolean;
  }>(),
  { disabled: false },
);

const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const router = useRouter();
const relations = useStrictInject(GOAL_KNOWLEDGE_SERVICE_KEY, 'GoalKnowledgeService');
const referenceableKnowledge = useKnowledgeNoteCollection();

const linkedIds = ref<string[]>([...props.linkedDocumentIds]);
const savingDocumentId = ref<string | null>(null);
const errorMessage = ref('');
const query = ref('');
let searchTimer: ReturnType<typeof setTimeout> | null = null;

const loading = computed(() => referenceableKnowledge.isLoading.value);
const displayErrorMessage = computed(
  () => errorMessage.value || referenceableKnowledge.error.value || '',
);
const visibleCandidates = computed(() => referenceableKnowledge.notes.value);

async function loadLinkedKnowledge(): Promise<void> {
  try {
    const linkedResult = await relations.listGoalKnowledge(
      GoalKnowledgeListReqSchema.parse({ goalId: props.goalId }),
    );
    if (!linkedResult.ok) {
      errorMessage.value = linkedResult.error.message;
      return;
    }
    linkedIds.value = linkedResult.data.map((relation) => relation.knowledgeDocument.documentId);
  } catch {
    errorMessage.value = t('common.operationFailed');
  }
}
async function retryKnowledge() {
  await Promise.all([loadCandidates(), loadLinkedKnowledge()]);
}

async function loadCandidates(search = query.value): Promise<void> {
  errorMessage.value = '';
  await referenceableKnowledge.load({ query: search, limit: 24 });
}

async function toggleKnowledge(note: KnowledgeCandidate): Promise<void> {
  if (props.disabled || savingDocumentId.value) return;
  savingDocumentId.value = candidateKey(note);
  errorMessage.value = '';
  try {
    const wasLinked = Boolean(note.documentId && linkedIds.value.includes(note.documentId));
    if (wasLinked) {
      const result = await relations.unlinkGoalKnowledge(
        GoalKnowledgeLinkReqSchema.parse({
          goalId: props.goalId,
          knowledgeDocument: {
            knowledgeSpaceId: note.knowledgeSpaceId,
            documentId: note.documentId,
          },
        }),
      );
      if (!result.ok) {
        errorMessage.value = result.error.message;
        return;
      }
      linkedIds.value = linkedIds.value.filter((id) => id !== note.documentId);
    } else {
      const result = await relations.bindGoalKnowledgeNote(
        BindGoalKnowledgeNoteReqSchema.parse({
          goalId: props.goalId,
          candidate: {
            bindingId: note.bindingId,
            relativePath: note.relativePath,
            contentHash: note.contentHash,
            ...(note.documentId ? { documentId: note.documentId } : {}),
          },
          requestId: crypto.randomUUID(),
        }),
      );
      if (!result.ok) {
        errorMessage.value = result.error.message;
        return;
      }
      note.documentId = result.data.documentId;
      if (result.data.status === 'partial') {
        await referenceableKnowledge.load({ query: query.value, limit: 24 });
        errorMessage.value = t('goal.detail.knowledgePartial');
        return;
      }
      linkedIds.value = [...linkedIds.value, result.data.documentId];
    }
    emit('changed');
  } catch {
    errorMessage.value = t('common.operationFailed');
  } finally {
    savingDocumentId.value = null;
  }
}

function openKnowledge(): void {
  void router.push('/repository');
}

watch(
  () => props.linkedDocumentIds,
  (value) => {
    linkedIds.value = [...value];
  },
);

watch(query, (value) => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void loadCandidates(value);
  }, 180);
});

onMounted(() => {
  void Promise.all([loadLinkedKnowledge(), loadCandidates()]);
});

onBeforeUnmount(() => {
  referenceableKnowledge.cancel();
  if (searchTimer) clearTimeout(searchTimer);
});
</script>
