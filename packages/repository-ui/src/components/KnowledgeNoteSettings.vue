<template>
  <section
    class="space-y-4"
    :aria-label="t('repository.collection.settings')"
    data-testid="knowledge-note-settings"
  >
    <div class="space-y-1">
      <h3 class="text-sm font-semibold">{{ t('repository.collection.settings') }}</h3>
      <p class="break-all text-xs text-muted-foreground">{{ rootPath }}</p>
    </div>
    <div class="space-y-2">
      <label class="block text-sm font-medium" for="knowledge-included-folder-select">
        {{ t('repository.collection.includedFolders') }}
      </label>
      <Popover v-model:open="folderPickerOpen">
        <PopoverTrigger as-child>
          <Button
            id="knowledge-included-folder-select"
            variant="outline"
            role="combobox"
            :aria-expanded="folderPickerOpen"
            :disabled="busy || !loaded || !addableFolders.length"
            class="w-full justify-between font-normal"
            data-testid="knowledge-folder-select"
          >
            <span class="truncate">{{ t('repository.collection.addFolderPlaceholder') }}</span>
            <ChevronsUpDown class="ml-2 size-4 shrink-0 opacity-50" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent class="w-[var(--radix-popover-trigger-width)] p-0" align="start">
          <Command :model-value="pendingFolder" @update:model-value="addFolder">
            <CommandInput
              :placeholder="t('repository.collection.searchFolderPlaceholder')"
              data-testid="knowledge-folder-search"
            />
            <CommandList class="max-h-72">
              <CommandEmpty>{{ t('repository.collection.noFolderResults') }}</CommandEmpty>
              <CommandGroup>
                <CommandItem
                  v-for="folder in addableFolders"
                  :key="folder"
                  :value="folder"
                  :text-value="folder"
                >
                  {{ folderLabel(folder) }}
                </CommandItem>
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      <ul class="divide-y divide-border/60" data-testid="knowledge-included-folders">
        <li
          v-for="folder in included"
          :key="folder"
          class="flex items-center justify-between gap-2 py-2"
          :data-folder="folder"
        >
          <span class="min-w-0 break-all text-sm">{{ folderLabel(folder) }}</span>
          <Button
            v-if="canRemove(folder)"
            variant="ghost"
            size="icon"
            class="size-7 shrink-0 text-muted-foreground hover:text-destructive"
            :aria-label="t('repository.collection.removeFolder', { folder: folderLabel(folder) })"
            data-testid="knowledge-folder-remove"
            @click="removeFolder(folder)"
          >
            <X class="size-3.5" aria-hidden="true" />
          </Button>
          <span v-else class="shrink-0 text-xs text-muted-foreground">{{
            t('repository.collection.rootProtected')
          }}</span>
        </li>
      </ul>
      <p class="text-xs text-muted-foreground">{{ t('repository.collection.folderHint') }}</p>
    </div>
    <p class="text-xs text-muted-foreground">
      {{ t('repository.collection.builtinExcludedHint', { names: builtinExcluded.join('、') }) }}
    </p>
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
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { X, ChevronsUpDown } from '@lucide/vue';
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@memoflow/ui-vue-shadcn';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import {
  KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES,
  isKnowledgeBuiltinExcludedDirectoryName,
  type KnowledgeNoteCollectionSettings,
} from '@memoflow/repository-contracts';
import { repositoryUiHost } from '../repository-ui-host';
import { refreshKnowledgeNoteCollection } from '../composables/useKnowledgeNoteCollection';
defineProps<{ rootPath: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const { t } = useI18n();
const service = repositoryUiHost.useStrictInject(
  repositoryUiHost.REPOSITORY_SERVICE_KEY,
  'RepositoryService',
);
const ROOT_FOLDER = '.';
const builtinExcluded = KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES;
const included = ref<string[]>([ROOT_FOLDER]);
const availableFolders = ref<string[]>([ROOT_FOLDER]);
const pendingFolder = ref('');
const folderPickerOpen = ref(false);
const busy = ref(false);
const loaded = ref(false);
const error = ref('');
const addableFolders = computed(() =>
  availableFolders.value.filter((folder) => !included.value.includes(folder)),
);
function folderLabel(folder: string) {
  return folder === ROOT_FOLDER ? t('repository.collection.rootFolder') : folder;
}
function canRemove(folder: string) {
  return folder !== ROOT_FOLDER || included.value.length > 1;
}
function collectFolders(notes: Array<{ relativePath: string }>): string[] {
  const folders = new Set<string>([ROOT_FOLDER]);
  for (const note of notes) {
    const segments = note.relativePath.replace(/\\/g, '/').split('/').filter(Boolean);
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestors = segments.slice(0, depth);
      if (ancestors.some(isKnowledgeBuiltinExcludedDirectoryName)) continue;
      folders.add(ancestors.join('/'));
    }
  }
  return [...folders].sort((left, right) =>
    left === ROOT_FOLDER ? -1 : right === ROOT_FOLDER ? 1 : left.localeCompare(right),
  );
}
function mergeOptions(folders: string[]) {
  availableFolders.value = [...new Set([...folders, ...included.value])].sort((left, right) =>
    left === ROOT_FOLDER ? -1 : right === ROOT_FOLDER ? 1 : left.localeCompare(right),
  );
}
function show(settings: KnowledgeNoteCollectionSettings) {
  included.value = settings.includedFolders.length ? [...settings.includedFolders] : [ROOT_FOLDER];
  mergeOptions(availableFolders.value);
}
function addFolder(folder: unknown) {
  const value = typeof folder === 'string' ? folder : '';
  pendingFolder.value = '';
  folderPickerOpen.value = false;
  if (!value || included.value.includes(value)) return;
  // The root means "the whole Vault": picking a concrete folder narrows it, and
  // picking the root again collapses the list back to the default.
  if (value === ROOT_FOLDER) included.value = [ROOT_FOLDER];
  else included.value = included.value.includes(ROOT_FOLDER) ? [value] : [...included.value, value];
}
function removeFolder(folder: string) {
  if (!canRemove(folder)) return;
  included.value = included.value.filter((candidate) => candidate !== folder);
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
    if (!included.value.length) {
      error.value = t('repository.collection.invalidPath');
      return;
    }
    show(
      unwrapOrThrowError(
        await service.updateNoteCollectionSettings({
          settings: {
            includedFolders: [...included.value],
            excludedDirectoryNames: [...builtinExcluded],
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
    try {
      const scan = unwrapOrThrowError(await service.scanLocalVault());
      mergeOptions(collectFolders(scan.notes));
    } catch {
      // Folder discovery is best effort: the current inclusions remain editable.
    }
  }),
);
</script>
