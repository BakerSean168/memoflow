<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { useAuthenticationStore } from '@memoflow/account-ui';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
} from '@memoflow/ui-vue-shadcn';
import { resolveBrowserInvite } from './platform/browser-t3';

const props = defineProps<{ inline?: boolean }>();
const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const auth = useAuthenticationStore();
const open = ref(Boolean(props.inline));
const input = ref('');
const lastOrigin = ref('');
const expired = ref(false);
const invite = computed(() => (input.value.trim() ? resolveBrowserInvite(input.value) : null));

watch(
  () => route.query.ai,
  (intent) => {
    if (intent !== 'connect') return;
    open.value = true;
    const query = { ...route.query };
    delete query.ai;
    void router.replace({ path: route.path, query, hash: route.hash });
  },
  { immediate: true },
);
watch(
  () => auth.getIdentityId,
  () => {
    open.value = false;
    input.value = '';
    lastOrigin.value = '';
  },
);
watch(open, (visible) => {
  if (!visible) input.value = '';
});
watch(input, () => {
  expired.value = false;
});

function connect() {
  const target = invite.value;
  if (!target?.origin) return;
  const url = target.pairingUrl();
  if (!url) {
    expired.value = true;
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
  lastOrigin.value = target.origin;
  input.value = '';
}
</script>

<template>
  <Button
    variant="ghost"
    :class="inline ? 'm-auto' : 'h-8 px-2'"
    data-testid="browser-t3-open"
    :aria-label="t('shell.browserT3.title')"
    @click="open = true"
  >
    {{ inline ? t('shell.browserT3.title') : 'AI' }}
  </Button>
  <Dialog v-model:open="open">
    <DialogContent>
      <DialogTitle>{{ t('shell.browserT3.title') }}</DialogTitle>
      <DialogDescription>{{ t('shell.browserT3.guide') }}</DialogDescription>
      <p class="text-sm text-muted-foreground">{{ t('shell.browserT3.notice') }}</p>
      <div v-if="lastOrigin && !input" class="grid gap-2">
        <a :href="lastOrigin" target="_blank" rel="noopener noreferrer" class="break-all underline"
          >{{ t('shell.browserT3.reopen') }} · {{ lastOrigin }}</a
        >
        <p class="text-sm">{{ t('shell.browserT3.retry') }}</p>
        <Button variant="outline" @click="lastOrigin = ''">{{
          t('shell.browserT3.forget')
        }}</Button>
      </div>
      <Input
        v-model="input"
        type="password"
        autocomplete="off"
        :maxlength="8192"
        :aria-label="t('shell.browserT3.code')"
        :placeholder="t('shell.browserT3.code')"
      />
      <p v-if="expired || invite?.error" role="alert" class="text-sm text-destructive">
        {{
          t(invite?.error === 'insecure' ? 'shell.browserT3.insecure' : 'shell.browserT3.invalid')
        }}
      </p>
      <template v-else-if="invite?.origin">
        <bdi class="break-all font-mono text-sm">{{ invite.origin }}</bdi>
        <Button @click="connect">{{ t('shell.browserT3.confirm') }}</Button>
      </template>
    </DialogContent>
  </Dialog>
</template>
