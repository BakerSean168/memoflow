<script setup lang="ts">
import { ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Copy, ExternalLink } from '@lucide/vue';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
} from '@memoflow/ui-vue-shadcn';
import { toast } from 'vue-sonner';

export type McpSignInStep<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly message: string };

type SignInPhase =
  | { readonly phase: 'starting' }
  | { readonly phase: 'ready' | 'finishing'; readonly url: string }
  | { readonly phase: 'failed'; readonly url: string | null; readonly message: string };

const props = defineProps<{
  open: boolean;
  server: string;
  start: () => Promise<McpSignInStep<string | null>>;
  complete: (callbackUrl: string) => Promise<McpSignInStep<unknown>>;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  signedIn: [];
}>();

const { t } = useI18n();
const signIn = ref<SignInPhase | null>(null);
const callbackUrl = ref('');
const copied = ref(false);
let attempt = 0;

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      void begin();
    } else {
      attempt += 1;
      signIn.value = null;
    }
  },
  { immediate: true },
);

async function begin() {
  const current = ++attempt;
  signIn.value = { phase: 'starting' };
  callbackUrl.value = '';
  copied.value = false;
  const result = await props.start();
  if (current !== attempt) return;
  if (!result.ok) {
    signIn.value = { phase: 'failed', url: null, message: result.message };
  } else if (result.value === null) {
    emit('update:open', false);
    emit('signedIn');
    toast.success(t('setting.tools.signedInToast', { server: props.server }));
  } else {
    signIn.value = { phase: 'ready', url: result.value };
  }
}

async function finish() {
  const currentUrl =
    signIn.value && signIn.value.phase !== 'starting' ? signIn.value.url : null;
  if (!currentUrl || !callbackUrl.value.trim()) return;
  const current = attempt;
  signIn.value = { phase: 'finishing', url: currentUrl };
  const result = await props.complete(callbackUrl.value.trim());
  if (current !== attempt) return;
  if (!result.ok) {
    signIn.value = { phase: 'failed', url: currentUrl, message: result.message };
  } else {
    emit('update:open', false);
    emit('signedIn');
    toast.success(t('setting.tools.signedInToast', { server: props.server }));
  }
}

async function copyAuthUrl(url: string) {
  await navigator.clipboard.writeText(url);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 1500);
}

function openExternal(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="max-w-lg">
      <DialogHeader>
        <DialogTitle>{{ t('setting.tools.signInTitle', { server }) }}</DialogTitle>
        <DialogDescription>
          {{ t('setting.tools.signInDescription') }}
        </DialogDescription>
      </DialogHeader>

      <div class="space-y-4 py-2">
        <p v-if="signIn?.phase === 'starting'" class="text-sm text-muted-foreground">
          {{ t('setting.tools.startingSignIn') }}
        </p>

        <template v-else-if="signIn && signIn.url">
          <div class="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" @click="openExternal(signIn.url)">
              <ExternalLink class="mr-1.5 size-3.5" />
              {{ t('setting.tools.openBrowser') }}
            </Button>
            <Button type="button" size="sm" variant="outline" @click="copyAuthUrl(signIn.url)">
              <Check v-if="copied" class="mr-1.5 size-3.5" />
              <Copy v-else class="mr-1.5 size-3.5" />
              {{ copied ? t('setting.tools.copied') : t('setting.tools.copyLink') }}
            </Button>
          </div>

          <form class="space-y-2" @submit.prevent="finish">
            <label class="text-xs font-medium text-foreground" for="ai-mcp-callback-url">
              {{ t('setting.tools.callbackUrlLabel') }}
            </label>
            <Input
              id="ai-mcp-callback-url"
              v-model="callbackUrl"
              placeholder="http://localhost:..."
              autocomplete="off"
              spellcheck="false"
            />
          </form>
        </template>

        <p v-if="signIn?.phase === 'failed'" class="text-xs text-destructive">
          {{ signIn.message }}
        </p>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" @click="emit('update:open', false)">
          {{ t('common.cancel') }}
        </Button>
        <Button
          v-if="signIn && signIn.phase !== 'starting' && signIn.url"
          type="button"
          :disabled="signIn.phase === 'finishing' || !callbackUrl.trim()"
          @click="finish"
        >
          {{
            signIn.phase === 'finishing'
              ? t('setting.tools.completingSignIn')
              : t('setting.tools.completeSignIn')
          }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
