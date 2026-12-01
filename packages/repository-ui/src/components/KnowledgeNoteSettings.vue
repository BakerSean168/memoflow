<template>
  <section
    class="space-y-3 rounded-lg border p-4"
    :aria-label="t('repository.collection.settings')"
  >
    <h2 class="text-sm font-medium">{{ t('repository.collection.settings') }}</h2>
    <p class="break-all text-xs text-muted-foreground">{{ rootPath }}</p>
    <label class="block text-sm"
      >{{ t('repository.collection.included') }}
      <textarea
        v-model="included"
        class="mt-1 block w-full rounded border bg-background p-2"
        rows="4"
        :disabled="busy"
      />
    </label>
    <p class="text-xs text-muted-foreground">{{ t('repository.collection.pathHint') }}</p>
    <label class="block text-sm"
      >{{ t('repository.collection.excluded') }}
      <input
        :value="protectedNames.join(', ')"
        disabled
        class="my-1 block w-full rounded border bg-muted p-2 text-muted-foreground"
      />
      <textarea
        v-model="excluded"
        class="block w-full rounded border bg-background p-2"
        rows="3"
        :disabled="busy"
      />
    </label>
    <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
    <div class="flex gap-2">
      <Button size="sm" :disabled="busy || !loaded" @click="save">{{ t('common.save') }}</Button>
      <Button size="sm" variant="outline" :disabled="busy || !loaded" @click="reset">{{
        t('repository.collection.reset')
      }}</Button>
      <Button size="sm" variant="ghost" @click="$emit('close')">{{ t('common.cancel') }}</Button>
    </div>
  </section>
</template>
<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { KnowledgeNoteCollectionSettings } from '@memoflow/repository-contracts';
import { repositoryUiHost } from '../repository-ui-host';
import { refreshKnowledgeNoteCollection } from '../composables/useKnowledgeNoteCollection';
defineProps<{ rootPath: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const { t } = useI18n();
const service = repositoryUiHost.useStrictInject(
  repositoryUiHost.REPOSITORY_SERVICE_KEY,
  'RepositoryService',
);
const protectedNames = ['.git', '.obsidian', '.trash', '.Trash'];
const included = ref('');
const excluded = ref('');
const busy = ref(false);
const loaded = ref(false);
const error = ref('');
function show(settings: KnowledgeNoteCollectionSettings) {
  included.value = settings.includedFolders.join('\n');
  excluded.value = settings.excludedDirectoryNames
    .filter((name) => !protectedNames.includes(name))
    .join('\n');
}
function lines(value: string) {
  return [
    ...new Set(
      value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}
async function perform(work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await work();
  } catch (cause) {
    error.value = repositoryUiHost.translateResultError(cause, t, {
      fallbackKey: 'common.operationFailed',
    });
  } finally {
    busy.value = false;
  }
}
function save() {
  return perform(async () => {
    const folders = lines(included.value);
    const directories = lines(excluded.value);
    if (
      folders.some(
        (path) =>
          path !== '.' &&
          (path.startsWith('/') ||
            path.includes('\\') ||
            /^[a-z]:/i.test(path) ||
            path.split('/').some((segment) => !segment || segment === '..' || segment === '.')),
      ) ||
      directories.some((name) => /[/\\]/.test(name) || name === '.' || name === '..')
    ) {
      error.value = t('repository.collection.invalidPath');
      return;
    }
    show(
      unwrapOrThrowError(
        await service.updateNoteCollectionSettings({
          settings: {
            includedFolders: folders,
            excludedDirectoryNames: [...protectedNames, ...directories],
          },
        }),
      ),
    );
    refreshKnowledgeNoteCollection();
    emit('saved');
  });
}
function reset() {
  return perform(async () => {
    show(unwrapOrThrowError(await service.resetNoteCollectionSettings()));
    refreshKnowledgeNoteCollection();
    emit('saved');
  });
}
onMounted(() =>
  perform(async () => {
    show(unwrapOrThrowError(await service.getNoteCollectionSettings()));
    loaded.value = true;
  }),
);
</script>
