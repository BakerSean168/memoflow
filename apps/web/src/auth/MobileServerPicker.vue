<script setup lang="ts">
import { ref } from 'vue';
import { Check, ChevronDown } from '@lucide/vue';
import {
  Button,
  Input,
  Label,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@memoflow/ui-vue-shadcn';
import { discoverServer } from '../platform/mobile/discovery';
import { getWebRuntime } from '../platform/mobile/runtime';
import { OFFICIAL_SERVER_URL } from '../platform/mobile/server-selection';

defineProps<{ disabled: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const runtime = getWebRuntime();
const selected = ref(runtime.selection);
const open = ref(false);
const editing = ref(false);
const busy = ref(false);
const address = ref(selected.value.kind === 'self-hosted' ? (selected.value.baseUrl ?? '') : '');
const error = ref('');

async function choose(kind: 'official' | 'self-hosted') {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await discoverServer(kind === 'official' ? OFFICIAL_SERVER_URL : address.value);
    if (!result.ok) {
      error.value = result.error.message;
      return;
    }
    const { baseUrl, info } = result.data;
    await runtime.configureServer({ kind, baseUrl }, info);
    selected.value = runtime.selection;
    open.value = false;
    emit('changed');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div
    data-testid="auth-server-selection"
    class="fixed inset-x-0 bottom-0 flex justify-center bg-neutral-950 px-4 pt-2 server-footer pb-3"
  >
    <Popover
      :open="open"
      modal
      @update:open="
        (value) => {
          if (!busy) {
            open = value;
            editing = false;
            error = '';
          }
        }
      "
    >
      <PopoverTrigger as-child>
        <Button
          type="button"
          variant="ghost"
          class="max-w-full gap-1 text-sm text-white/65"
          :disabled="disabled || busy"
        >
          <span>正在访问：</span>
          <span class="truncate text-blue-300">{{
            selected.kind === 'self-hosted' ? selected.baseUrl : 'MemoFlow 官方'
          }}</span>
          <ChevronDown class="size-4 shrink-0 text-blue-300" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        :collision-padding="16"
        class="grid server-menu w-80 gap-2 overflow-y-auto scrollbar-gutter-stable border-white/10 bg-neutral-900 p-3 text-white"
        aria-label="选择服务器"
      >
        <Button
          data-testid="auth-server-official"
          variant="ghost"
          class="justify-between"
          :disabled="busy"
          @click="choose('official')"
          >MemoFlow 官方 <Check v-if="selected.kind === 'official'" class="size-4"
        /></Button>
        <Button
          data-testid="auth-server-self-hosted"
          variant="ghost"
          class="justify-between"
          :disabled="busy"
          @click="
            editing = true;
            error = '';
          "
          >自托管 <Check v-if="selected.kind === 'self-hosted'" class="size-4"
        /></Button>
        <form v-if="editing" class="grid gap-2" @submit.prevent="choose('self-hosted')">
          <Label for="server-address">服务器地址</Label>
          <Input
            id="server-address"
            v-model="address"
            inputmode="url"
            autocapitalize="none"
            :disabled="busy"
            data-testid="auth-server-input"
            placeholder="https://memo.example.com"
          />
          <Button type="submit" :disabled="busy" data-testid="auth-server-discover">{{
            busy ? '正在连接…' : '连接'
          }}</Button>
        </form>
        <p
          v-if="error"
          role="alert"
          class="break-words text-sm text-red-300"
          data-testid="auth-server-error"
        >
          {{ error }}
        </p>
      </PopoverContent>
    </Popover>
  </div>
</template>

<style scoped>
.server-footer {
  bottom: env(safe-area-inset-bottom, 0px);
}
.server-menu {
  max-height: var(--reka-popover-content-available-height);
  max-width: var(--reka-popover-content-available-width);
}
</style>
