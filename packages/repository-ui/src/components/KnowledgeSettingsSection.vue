<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button, useConfirm } from '@memoflow/ui-vue-shadcn';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { LocalVaultBindingSnapshotDTO } from '@memoflow/repository-contracts';
import { useRepositoryUiHost } from '../repository-ui-host';
import KnowledgeNoteSettings from './KnowledgeNoteSettings.vue';
const { t } = useI18n();
const repositoryHost = useRepositoryUiHost();
const service = repositoryHost.useStrictInject(
  repositoryHost.REPOSITORY_SERVICE_KEY,
  'RepositoryService',
);
const snapshot = ref<LocalVaultBindingSnapshotDTO | null>(null);
const busy = ref(false);
const error = ref('');
async function load() {
  snapshot.value = unwrapOrThrowError(await service.getLocalVaultBinding());
}
async function action(work: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    await work();
  } catch (cause) {
    error.value = repositoryHost.translateResultError(cause, t, {
      fallbackKey: 'common.operationFailed',
    });
  } finally {
    busy.value = false;
  }
}
function select() {
  return action(async () => {
    unwrapOrThrowError(await service.selectLocalVault());
    await load();
  });
}
async function detach() {
  if (
    !(await useConfirm({
      title: t('repository.localVault.detachTitle'),
      description: t('repository.localVault.detachDescription'),
      confirmText: t('repository.localVault.detach'),
      cancelText: t('common.cancel'),
    }))
  )
    return;
  await action(async () => {
    const result = await service.detachLocalVault();
    if (!result.ok) throw unwrapOrThrowError(result);
    await load();
  });
}

onMounted(() => action(load));
</script>
<template>
  <section class="space-y-8" data-testid="knowledge-settings-section">
    <h2 class="text-lg font-semibold">{{ t('repository.hub.title') }}</h2>
    <div class="space-y-3">
      <h3 class="text-sm font-semibold">{{ t('repository.localVault.bindingTitle') }}</h3>
      <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
      <p v-if="snapshot" class="break-all text-sm text-muted-foreground">
        {{ snapshot.binding.rootPath }}
      </p>
      <div class="flex gap-2">
        <Button :disabled="busy" @click="select">{{
          t('repository.localVault.selectAction')
        }}</Button>
        <Button v-if="snapshot" variant="outline" :disabled="busy" @click="detach">{{
          t('repository.localVault.detach')
        }}</Button>
      </div>
    </div>
    <KnowledgeNoteSettings
      v-if="snapshot"
      :key="snapshot.binding.id"
      :root-path="snapshot.binding.rootPath"
    />
  </section>
</template>
