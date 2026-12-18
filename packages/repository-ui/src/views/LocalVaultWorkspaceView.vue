<template>
  <main
    class="flex h-full min-h-0 flex-col bg-background text-foreground"
    data-testid="local-vault-workspace"
  >
    <ModuleHeader data-testid="knowledge-workspace-toolbar">
      <template #leading>
        <ProductSingleSelectFilter
          v-model="filter"
          :options="filters"
          :accessible-label="t('repository.workspace.filter')"
          :disabled="!available"
          test-id="knowledge-note-filter"
          trigger-class="max-w-32"
        />
      </template>
    </ModuleHeader>
    <section
      class="min-h-0 flex-1 scrollbar-gutter-stable overflow-y-auto px-3 py-4 sm:px-5"
      data-testid="knowledge-workspace-content"
      :aria-label="t('repository.hub.title')"
      :aria-busy="busy"
    >
      <p v-if="error" role="alert" class="mb-4 text-sm text-destructive">{{ error }}</p>
      <ProductSurfaceState
        v-if="!loaded"
        family="collection"
        kind="loading"
        :title="t('common.loading')"
      />
      <ProductSurfaceState
        v-else-if="!snapshot && !error"
        family="collection"
        kind="empty"
        :title="t('repository.workspace.unboundTitle')"
        :description="t('repository.workspace.unboundDescription')"
        test-id="local-vault-empty"
      >
        <template #icon><FolderOpen class="size-8 text-muted-foreground" /></template>
      </ProductSurfaceState>
      <ProductSurfaceState
        v-else-if="snapshot && !available"
        family="collection"
        kind="error"
        :title="t('repository.hub.needsAttention')"
        :description="t('repository.hub.localUnavailable')"
      />
      <template v-else-if="available">
        <div
          v-if="linkFailures.length"
          class="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1"
          role="alert"
          data-testid="knowledge-links-error"
        >
          <p class="text-xs text-destructive">
            {{
              linksReadFailed
                ? t('repository.workspace.linksUnavailable')
                : t('repository.workspace.linksPartiallyUnavailable')
            }}
          </p>
          <Button
            variant="ghost"
            size="sm"
            class="h-7 px-2 text-xs text-destructive"
            :disabled="busy || linkBusy"
            data-testid="knowledge-links-retry"
            @click="retryLinks"
            >{{ t('common.retry') }}</Button
          >
        </div>
        <p
          v-if="gitError || git?.state === 'unavailable'"
          role="status"
          class="mb-4 text-xs text-muted-foreground"
        >
          {{ t('repository.workspace.gitUnavailable') }}
        </p>
        <p
          v-else-if="git?.state === 'not-repository'"
          role="status"
          class="mb-4 text-xs text-muted-foreground"
        >
          {{ t('repository.workspace.notGit') }}
        </p>
        <p
          v-if="!collection.complete.value"
          role="status"
          class="mb-4 text-xs text-muted-foreground"
          data-testid="knowledge-scan-incomplete"
        >
          {{
            collection.skippedCount.value
              ? t('repository.workspace.scanIncompleteCount', {
                  count: collection.skippedCount.value,
                })
              : t('repository.workspace.scanIncomplete')
          }}
        </p>
        <ProductSurfaceState
          v-if="
            !visibleRows.length &&
            !error &&
            !linkFailures.length &&
            !gitError &&
            git?.state !== 'unavailable'
          "
          family="collection"
          kind="empty"
          :title="t('repository.workspace.emptyTitle')"
          :description="t('repository.workspace.emptyDescription')"
          test-id="knowledge-notes-empty"
        />
        <TransitionGroup
          v-else-if="linkedIndex"
          name="vault-note"
          tag="ul"
          class="space-y-0.5"
          data-testid="knowledge-linked-list"
        >
          <li
            v-for="row in visibleRows"
            :key="row.relativePath"
            class="flex h-8 items-center gap-2 rounded-md px-2 hover:bg-muted/40"
            :data-note-path="row.relativePath"
          >
            <span class="min-w-0 shrink truncate text-sm">{{
              noteFileName(row.relativePath)
            }}</span>
            <Badge
              v-for="link in row.links"
              :key="`${link.subjectType}:${link.subjectId}`"
              variant="outline"
              class="h-6 max-w-56 rounded-full px-2 font-normal"
              :class="{ 'text-muted-foreground': link.state === 'missing' }"
              :data-link-state="link.state"
              :data-link-type="link.subjectType"
              :title="
                link.state === 'missing'
                  ? `${link.title} · ${t(link.subjectType === 'task' ? 'repository.workspace.taskLinkMissingReason' : 'repository.workspace.linkMissingReason')}`
                  : link.title
              "
            >
              <span class="truncate" :class="{ 'line-through': link.state === 'missing' }">
                {{ link.title }}
              </span>
              <span v-if="link.state === 'missing'" class="ml-1 shrink-0 text-xs">
                {{ t('repository.workspace.linkMissing') }}
              </span>
            </Badge>
            <Button
              variant="ghost"
              size="icon"
              class="ml-auto size-8 shrink-0 text-muted-foreground hover:text-foreground"
              :aria-label="
                t('repository.workspace.openNote', { title: noteFileName(row.relativePath) })
              "
              data-testid="knowledge-note-open"
              @click="openObsidian(row.relativePath)"
              ><ExternalLink class="size-4" aria-hidden="true"
            /></Button>
          </li>
        </TransitionGroup>
        <TransitionGroup
          v-else
          name="vault-note"
          tag="ul"
          class="space-y-0.5"
          data-testid="knowledge-note-list"
        >
          <li
            v-for="row in treeRows"
            :key="row.relativePath"
            :class="
              plainTree
                ? ''
                : 'group flex h-8 items-center gap-2 rounded-md px-2 transition-colors hover:bg-muted/40 motion-reduce:transition-none'
            "
            :data-note-path="row.relativePath"
            :style="plainTree ? { paddingInlineStart: `${row.depth * 16}px` } : undefined"
          >
            <Button
              v-if="row.folder"
              variant="ghost"
              class="h-8 w-full justify-start gap-1.5 px-2 font-normal"
              :aria-expanded="!collapsed.has(row.relativePath)"
              @click="toggleFolder(row.relativePath)"
            >
              <ChevronRight
                class="size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none"
                :class="{ 'rotate-90': !collapsed.has(row.relativePath) }"
                aria-hidden="true"
              />
              <span class="truncate">{{ row.title }}</span>
            </Button>
            <Button
              v-else-if="plainTree"
              variant="ghost"
              class="h-8 w-full justify-start px-2 text-left font-normal hover:bg-muted/40 motion-reduce:transition-none"
              :disabled="busy || row.change?.status === 'deleted'"
              :aria-label="
                t('repository.workspace.openNote', { title: noteFileName(row.relativePath) })
              "
              :title="t('repository.workspace.openNote', { title: noteFileName(row.relativePath) })"
              data-testid="knowledge-note-open"
              @click="openObsidian(row.relativePath)"
            >
              <span class="truncate">{{ noteFileName(row.relativePath) }}</span>
            </Button>
            <template v-else>
              <span
                class="min-w-0 flex-1 truncate text-sm"
                :class="{
                  'text-muted-foreground line-through': row.change?.status === 'deleted',
                }"
                >{{ noteFileName(row.relativePath) }}</span
              >
              <span
                v-if="row.change"
                class="shrink-0 text-xs font-medium"
                :class="tones[row.change.status]"
                :data-change-status="row.change.status"
                >{{ t(`repository.workspace.status.${row.change.status}`) }}</span
              >
              <Button
                variant="ghost"
                size="icon"
                class="size-8 shrink-0 text-muted-foreground hover:text-foreground"
                :disabled="busy || row.change?.status === 'deleted'"
                :aria-label="
                  t('repository.workspace.openNote', { title: noteFileName(row.relativePath) })
                "
                :title="
                  t(
                    row.change?.status === 'deleted'
                      ? 'repository.workspace.deletedNote'
                      : 'repository.hub.openObsidian',
                  )
                "
                data-testid="knowledge-note-open"
                @click="openObsidian(row.relativePath)"
                ><ExternalLink class="size-4" aria-hidden="true"
              /></Button>
            </template>
          </li>
        </TransitionGroup>
      </template>
    </section>
  </main>
</template>
<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { ChevronRight, ExternalLink, FolderOpen } from '@lucide/vue';
import { Badge, Button } from '@memoflow/ui-vue-shadcn';
import type {
  LocalVaultBindingSnapshotDTO,
  LocalVaultGitChanges,
} from '@memoflow/repository-contracts';
import {
  type KnowledgeDocumentId,
  type KnowledgeDocumentRef,
} from '@memoflow/repository-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { useKnowledgeNoteCollection } from '../composables/useKnowledgeNoteCollection';
import {
  buildVaultWorkspaceRows,
  noteFileName,
  vaultFolderPaths,
} from '../utils/local-vault-workspace';
import type { KnowledgeBusinessLink, KnowledgeLinkFailure } from '../repository-ui-host';
import { useRepositoryUiHost } from '../repository-ui-host';
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const repositoryHost = useRepositoryUiHost();
const service = repositoryHost.useStrictInject(
  repositoryHost.REPOSITORY_SERVICE_KEY,
  'RepositoryService',
);
const snapshot = ref<LocalVaultBindingSnapshotDTO | null>(null);
const collection = useKnowledgeNoteCollection();
const notes = computed(() =>
  collection.notes.value.map((note) => ({
    ...note,
    // The collection DTO keeps discovered ids unbranded on purpose (discovery
    // never adopts). Runtime scans validate every `memoflow_id` marker before an
    // id reaches this layer, so brand the id at the boundary that needs it.
    knowledgeDocumentId: note.documentId as KnowledgeDocumentId | null,
  })),
);
const git = ref<LocalVaultGitChanges | null>(null);
const links = ref<KnowledgeBusinessLink[]>([]);
const gitError = ref(false);
const linkFailures = ref<KnowledgeLinkFailure[]>([]);
const filter = ref('all');
const { ModuleHeader, ProductSingleSelectFilter, ProductSurfaceState } = repositoryHost.components;
const readBusinessLinks = repositoryHost.useKnowledgeBusinessLinks();
const rows = computed(() =>
  buildVaultWorkspaceRows(notes.value, git.value?.changes ?? [], links.value),
);
const visibleRows = computed(() =>
  rows.value.filter((row) =>
    filter.value === 'linked'
      ? row.links.length > 0 && row.change?.status !== 'deleted'
      : filter.value === 'changes'
        ? Boolean(row.change)
        : row.change?.status !== 'deleted',
  ),
);
/** Notes and linked notes render as a plain file tree; the linked filter is a relation index. */
const linkedIndex = computed(() => filter.value === 'linked');
const plainTree = computed(() => filter.value !== 'changes' && !linkedIndex.value);
const collapsed = ref(new Set<string>());
// A large vault must not render every note on first paint: collapse every folder
// once, when the tree first has rows. Later refreshes keep the user's state.
let collapsedInitialised = false;
watch(
  rows,
  (next) => {
    if (collapsedInitialised || !next.length) return;
    collapsedInitialised = true;
    collapsed.value = new Set(vaultFolderPaths(next));
  },
  { immediate: true },
);
function toggleFolder(path: string) {
  const next = new Set(collapsed.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  collapsed.value = next;
}
const treeRows = computed(() => {
  const entries = visibleRows.value.map((row) => ({ ...row, folder: false, depth: 0 }));
  // Only the default view keeps folder structure; linked and changes are flat.
  if (filter.value !== 'all') return entries;
  const folders = new Map<string, (typeof entries)[number]>();
  for (const row of entries) {
    const parts = row.relativePath.split('/');
    row.depth = parts.length - 1;
    for (let depth = 0; depth < parts.length - 1; depth++) {
      const path = parts.slice(0, depth + 1).join('/');
      if (!folders.has(path))
        folders.set(path, { ...row, relativePath: path, title: parts[depth], folder: true, depth });
    }
  }
  return [...entries, ...folders.values()]
    .filter((row) => {
      const parts = row.relativePath.split('/');
      return !parts
        .slice(0, -1)
        .some((_, index) => collapsed.value.has(parts.slice(0, index + 1).join('/')));
    })
    .sort((a, b) => {
      const left = a.relativePath.split('/');
      const right = b.relativePath.split('/');
      for (let i = 0; i < Math.min(left.length, right.length); i++) {
        if (left[i] === right[i]) continue;
        const af = i < left.length - 1 || a.folder;
        const bf = i < right.length - 1 || b.folder;
        return af !== bf ? (af ? -1 : 1) : left[i].localeCompare(right[i]);
      }
      return left.length - right.length;
    });
});
const filters = computed(() => [
  {
    value: 'all',
    label: t('repository.workspace.all'),
    count: rows.value.filter((row) => row.change?.status !== 'deleted').length,
  },
  {
    value: 'linked',
    label: t('repository.workspace.linked'),
    count: rows.value.filter((row) => row.links.length).length,
  },
  {
    value: 'changes',
    label: t('repository.workspace.changes'),
    count: rows.value.filter((row) => row.change).length,
  },
]);
const tones = {
  added: 'text-success',
  modified: 'text-info',
  deleted: 'text-destructive',
  renamed: 'text-primary',
  conflicted: 'text-warning',
};

const loaded = ref(false);
const busy = ref(false);
const linkBusy = ref(false);
const error = ref('');
const active = ref(true);
let epoch = 0;
let attemptedLink = '';
const available = computed(() => snapshot.value?.health.state === 'Available');
const linksReadFailed = computed(() =>
  linkFailures.value.some((failure) => failure.stage === 'read'),
);
async function action(work: () => Promise<void>) {
  if (busy.value || !active.value) return;
  const actionEpoch = epoch;
  busy.value = true;
  error.value = '';
  try {
    await work();
  } catch (failure) {
    if (actionEpoch === epoch)
      error.value = repositoryHost.translateResultError(failure, t, {
        fallbackKey: 'common.operationFailed',
      });
  } finally {
    if (actionEpoch === epoch) {
      busy.value = false;
      loaded.value = true;
    }
  }
}
async function load() {
  const readEpoch = epoch;
  const result = await service.getLocalVaultBinding();
  if (!result.ok) throw unwrapOrThrowError(result);
  if (readEpoch !== epoch || !active.value) return;
  const changedBinding = snapshot.value?.binding.id !== result.data?.binding.id;
  snapshot.value = result.data;
  if (changedBinding || !available.value) {
    collection.cancel();
    collection.notes.value = [];
    links.value = [];
    git.value = null;
    linkFailures.value = [];
  }
  gitError.value = false;
  linkFailures.value = [];
  if (!available.value || !snapshot.value) return;
  const binding = snapshot.value.binding;
  await collection.load({ limit: 100 });
  while (
    collection.cursor.value &&
    !collection.error.value &&
    readEpoch === epoch &&
    active.value
  ) {
    await collection.loadMore();
  }
  if (readEpoch !== epoch || !active.value) return;
  const nextNotes = notes.value;
  // Business links and Git status are independent reads: neither may gate the note list.
  const [changes, business] = await Promise.allSettled([
    service.getLocalVaultGitChanges().then(unwrapOrThrowError),
    readBusinessLinks(documentRefs(nextNotes, binding)),
  ]);
  if (readEpoch !== epoch || !active.value) return;
  if (changes.status === 'fulfilled' && changes.value.bindingId === binding.id)
    git.value = changes.value;
  else {
    git.value = null;
    gitError.value = true;
  }
  if (business.status === 'fulfilled') {
    links.value = business.value.links;
    linkFailures.value = business.value.failures;
    reportLinkFailures(business.value.failures);
  } else {
    // The whole read failed: keep the links already confirmed for this binding.
    linkFailures.value = [{ stage: 'read', code: failureCodeOf(business.reason) }];
    reportLinkFailures(linkFailures.value);
  }
}
function documentRefs(
  notes: Array<{ knowledgeDocumentId: KnowledgeDocumentRef['documentId'] | null }>,
  binding: Pick<LocalVaultBindingSnapshotDTO['binding'], 'knowledgeSpaceId'>,
) {
  return notes.flatMap((note) =>
    note.knowledgeDocumentId
      ? [{ knowledgeSpaceId: binding.knowledgeSpaceId, documentId: note.knowledgeDocumentId }]
      : [],
  ) satisfies KnowledgeDocumentRef[];
}
/** Codes only; failure messages can echo user content and stay out of the diagnostic log. */
function failureCodeOf(cause: unknown) {
  if (typeof cause === 'object' && cause !== null) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && code) return code;
    const name = (cause as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  }
  return 'UNKNOWN';
}
/**
 * Structured runtime evidence for the next reproduction on the failing platform.
 * Fields are inlined into the message: Chromium collapses extra `console` arguments
 * to `[object Object]` before the renderer log reaches Main.
 */
function reportLinkFailures(failures: KnowledgeLinkFailure[]) {
  if (!failures.length) return;
  const detail = JSON.stringify({
    bindingId: snapshot.value?.binding.id ?? null,
    documentCount: notes.value.length,
    // Explicit fields only: never serialize error messages, paths or note content.
    failures: failures.map(({ stage, code, documentId, subjectId }) => ({
      stage,
      code,
      documentId,
      subjectId,
    })),
  });
  console.warn(`[knowledge-business-links] business link read failed ${detail}`);
}
/** Re-read business links alone; the note list and Git status stay untouched. */
async function retryLinks() {
  if (busy.value || linkBusy.value || !available.value || !snapshot.value) return;
  const retryEpoch = epoch;
  linkBusy.value = true;
  try {
    const read = await readBusinessLinks(documentRefs(notes.value, snapshot.value.binding));
    if (retryEpoch !== epoch || !active.value) return;
    links.value = read.links;
    linkFailures.value = read.failures;
    reportLinkFailures(read.failures);
  } catch (failure) {
    if (retryEpoch !== epoch) return;
    linkFailures.value = [{ stage: 'read', code: failureCodeOf(failure) }];
    reportLinkFailures(linkFailures.value);
  } finally {
    if (retryEpoch === epoch) linkBusy.value = false;
  }
}
function reload() {
  attemptedLink = '';
  return action(load);
}
function openObsidian(relativePath?: string) {
  return action(async () => {
    const result = await service.openLocalVaultInObsidian(relativePath ? { relativePath } : {});
    if (!result.ok) throw unwrapOrThrowError(result);
  });
}
function currentLink() {
  return `${route.query.sourceBindingId ?? ''}:${route.query.notePath ?? ''}:${route.query.note ?? ''}`;
}
async function openLinkedNote() {
  if (!active.value || route.name !== 'repository' || !available.value || busy.value) return;
  const notePath = typeof route.query.notePath === 'string' ? route.query.notePath : null;
  const documentId = typeof route.query.note === 'string' ? route.query.note : null;
  if (!notePath && !documentId) return;
  const link = currentLink();
  if (attemptedLink === link) return;
  attemptedLink = link;
  const linkEpoch = epoch;
  await action(async () => {
    if (notePath && route.query.sourceBindingId !== snapshot.value?.binding.id)
      throw new Error(t('repository.hub.noteUnavailable'));
    let relativePath = notePath;
    if (!relativePath) {
      const result = await service.scanLocalVault();
      if (!result.ok) throw unwrapOrThrowError(result);
      relativePath =
        result.data.notes.find((note) => note.knowledgeDocumentId === documentId)?.relativePath ??
        null;
    }
    if (
      linkEpoch !== epoch ||
      !active.value ||
      route.name !== 'repository' ||
      link !== currentLink()
    )
      return;
    if (!relativePath) throw new Error(t('repository.hub.noteUnavailable'));
    const opened = await service.openLocalVaultInObsidian({ relativePath });
    if (!opened.ok) throw unwrapOrThrowError(opened);
    if (
      linkEpoch !== epoch ||
      !active.value ||
      route.name !== 'repository' ||
      link !== currentLink()
    )
      return;
    const query = { ...route.query };
    delete query.note;
    delete query.notePath;
    delete query.sourceBindingId;
    await router.replace({ name: 'repository', query });
  });
}
watch(
  () => collection.notes.value,
  () => {
    if (available.value && !busy.value) void retryLinks();
  },
);
onMounted(async () => {
  await reload();
  await openLinkedNote();
});
watch(
  () => [route.query.note, route.query.notePath, route.query.sourceBindingId, busy.value],
  () => {
    void openLinkedNote();
  },
);
onActivated(() => {
  active.value = true;
  if (!busy.value) void reload().then(openLinkedNote);
});
function deactivate() {
  active.value = false;
  epoch += 1;
  collection.cancel();
  busy.value = false;
  attemptedLink = '';
}
onDeactivated(deactivate);
onBeforeUnmount(deactivate);
</script>

<style scoped>
.vault-note-enter-active,
.vault-note-leave-active,
.vault-note-move {
  transition:
    opacity 180ms ease,
    transform 180ms ease;
}
.vault-note-enter-from,
.vault-note-leave-to {
  opacity: 0;
  transform: translateY(6px);
}
@media (prefers-reduced-motion: reduce) {
  .vault-note-enter-active,
  .vault-note-leave-active,
  .vault-note-move {
    transition: none;
  }
}
</style>
