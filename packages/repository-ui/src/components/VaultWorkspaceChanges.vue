<script setup lang="ts">
import { computed, inject, onMounted, onScopeDispose, ref, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowRightLeft, CircleAlert, ExternalLink, FilePlus, Pencil, Trash2 } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  isKnowledgePathBuiltinExcluded,
  type LocalVaultBindingSnapshotDTO,
  type LocalVaultGitChange,
  type LocalVaultGitChanges,
} from '@memoflow/repository-contracts';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { useRepositoryUiHost } from '../repository-ui-host';
import {
  peekKnowledgeGitChanges,
  readKnowledgeGitChanges,
} from '../composables/knowledgeGitChangesCache';
import { noteFileName } from '../utils/local-vault-workspace';
const { t } = useI18n();
const repositoryHost = useRepositoryUiHost();
const { CapsulePreviewHeader, CapsulePreviewState } = repositoryHost.components;
const desktop = inject(repositoryHost.DESKTOP_BRIDGE_KEY, undefined);
const service = repositoryHost.useStrictInject(
  repositoryHost.REPOSITORY_SERVICE_KEY,
  'RepositoryService',
);
const identity = inject(repositoryHost.SERVER_STATE_IDENTITY_SCOPE_KEY, () => '');
const runtime = inject(repositoryHost.SERVER_STATE_RUNTIME_KEY, undefined);
const snapshot = ref<LocalVaultBindingSnapshotDTO | null>(null);
const git = ref<LocalVaultGitChanges | null>(null);
const busy = ref(false);
const loaded = ref(false);
const error = ref(false);
const failedPath = ref<string>();
let epoch = 0;
const rows = computed(() =>
  (git.value?.changes ?? [])
    .filter((change) => !isKnowledgePathBuiltinExcluded(change.relativePath))
    .sort(
      (a, b) =>
        Number(a.status === 'deleted') - Number(b.status === 'deleted') ||
        a.relativePath.localeCompare(b.relativePath),
    )
    .map((change) => ({ relativePath: change.relativePath, change })),
);
const CHANGE_ICONS: Record<LocalVaultGitChange['status'], Component> = {
  added: FilePlus,
  modified: Pencil,
  deleted: Trash2,
  renamed: ArrowRightLeft,
  conflicted: CircleAlert,
};
const CHANGE_TONES: Record<LocalVaultGitChange['status'], string> = {
  added: 'text-success',
  modified: 'text-warning',
  deleted: 'text-destructive',
  renamed: 'text-muted-foreground',
  conflicted: 'text-muted-foreground',
};
const state = computed(() =>
  !desktop
    ? '工作区变更仅在桌面端可用'
    : !loaded.value
      ? '加载中…'
      : !snapshot.value
        ? '尚未选择工作区'
        : snapshot.value.health.state !== 'Available'
          ? '工作区暂不可用'
          : git.value?.state === 'not-repository'
            ? '此工作区未启用 Git'
            : git.value?.state === 'unavailable'
              ? '工作区变更暂不可用'
              : '',
);
async function load(force = true) {
  const current = ++epoch;
  const scope = identity();
  busy.value = true;
  error.value = false;
  try {
    const next = unwrapOrThrowError(await service.getLocalVaultBinding());
    if (current !== epoch || identity() !== scope) return;
    if (next?.binding.id !== snapshot.value?.binding.id) {
      git.value = null;
      loaded.value = false;
    }
    snapshot.value = next;
    if (next?.health.state === 'Available') {
      const input = {
        queryClient: runtime?.queryClient,
        service,
        identityScope: scope,
        resolveIdentityScope: identity,
        bindingId: next.binding.id,
        recentKnowledgeQueryKeys: repositoryHost.recentKnowledgeQueryKeys,
        force,
      };
      const cached = peekKnowledgeGitChanges(input);
      if (cached && cached.bindingId === next.binding.id) {
        git.value = cached;
        loaded.value = true;
      }
      const changes = await readKnowledgeGitChanges(input);
      if (current !== epoch || identity() !== scope) return;
      git.value = changes;
    }
    loaded.value = true;
  } catch {
    if (current === epoch && identity() === scope) error.value = true;
  } finally {
    if (current === epoch) busy.value = false;
  }
}
async function open(path: string) {
  const current = epoch;
  failedPath.value = undefined;
  try {
    const binding = unwrapOrThrowError(await service.getLocalVaultBinding());
    if (current !== epoch || binding?.binding.id !== snapshot.value?.binding.id) {
      void load();
      return;
    }
    unwrapOrThrowError(await service.openLocalVaultInObsidian({ relativePath: path }));
  } catch {
    if (current === epoch) failedPath.value = path;
  }
}
watch(
  identity,
  () => {
    epoch++;
    snapshot.value = null;
    git.value = null;
    loaded.value = false;
    failedPath.value = undefined;
    if (desktop) void load(false);
  },
  { flush: 'sync' },
);
defineExpose({ refresh: load });
onMounted(() => {
  if (desktop) void load(false);
});
onScopeDispose(() => {
  epoch++;
});
</script>
<template>
  <section class="flex min-h-0 flex-col" :aria-label="t('repository.hub.title')">
    <CapsulePreviewHeader :title="t('repository.hub.title')" />
    <div class="min-h-32 flex-1 overflow-y-auto scrollbar-gutter-stable">
      <CapsulePreviewState
        v-if="error"
        kind="error"
        :layout="loaded && rows.length ? 'inline' : 'center'"
      >
        <span>工作区变更暂不可用</span
        ><Button size="xs" variant="ghost" @click="load()">{{ t('common.retry') }}</Button>
      </CapsulePreviewState>
      <CapsulePreviewState v-if="failedPath" kind="error" layout="inline">
        <span>打开 Obsidian 失败</span
        ><Button size="xs" variant="ghost" @click="open(failedPath!)">{{
          t('common.retry')
        }}</Button>
      </CapsulePreviewState>
      <CapsulePreviewState v-if="desktop && !loaded && !error" kind="loading" />
      <CapsulePreviewState v-else-if="state && !error" kind="info">{{ state }}</CapsulePreviewState>
      <template v-else>
        <CapsulePreviewState v-if="busy && !error" kind="refreshing">更新中</CapsulePreviewState>
        <CapsulePreviewState v-if="!rows.length && !error" kind="empty"
          >工作区暂无变更</CapsulePreviewState
        >
        <ul class="space-y-1">
          <li
            v-for="row in rows"
            :key="row.relativePath"
            class="flex h-8 items-center gap-2 rounded-md px-2 hover:bg-accent"
          >
            <span
              :title="row.relativePath"
              class="min-w-0 flex-1 truncate text-sm"
              :class="{ 'line-through text-muted-foreground': row.change?.status === 'deleted' }"
              >{{ noteFileName(row.relativePath) }}
              <span
                v-if="
                  rows.filter(
                    (r) => noteFileName(r.relativePath) === noteFileName(row.relativePath),
                  ).length > 1
                "
                class="text-xs text-muted-foreground"
                >{{ row.relativePath.split('/').slice(0, -1).join('/') }}</span
              ></span
            >
            <span
              class="flex shrink-0 items-center justify-center"
              :class="CHANGE_TONES[row.change!.status]"
              role="img"
              :aria-label="t('repository.workspace.status.' + row.change!.status)"
              :title="t('repository.workspace.status.' + row.change!.status)"
              :data-testid="`vault-change-status-${row.change!.status}`"
            >
              <component
                :is="CHANGE_ICONS[row.change!.status]"
                class="size-3.5"
                aria-hidden="true"
              />
            </span>
            <Button
              variant="ghost"
              size="icon"
              :disabled="row.change?.status === 'deleted'"
              :aria-label="
                t('repository.workspace.openNote', { title: noteFileName(row.relativePath) })
              "
              @click="open(row.relativePath)"
              ><ExternalLink class="size-4"
            /></Button>
          </li>
        </ul>
      </template>
    </div>
  </section>
</template>
