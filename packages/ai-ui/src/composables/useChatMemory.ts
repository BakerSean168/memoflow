import type { MemoryClient } from '@memoflow/ai-client';
import {
  MEMORY_MAX_ITEMS,
  type MemoryBindingSummary,
  type MemoryPreview,
  type MemoryPreviewItem,
  type MemoryResult,
} from '@memoflow/ai-contracts';
import { computed, onScopeDispose, shallowRef, watch, type InjectionKey, type Ref } from 'vue';

type Selection = MemoryPreviewItem & Pick<MemoryPreview, 'expiresAt' | 'conversationId' | 'bindingId' | 'bindingVersion'> & { label: string };

export function useMemorySelection() {
  const items = shallowRef<Selection[]>([]);
  let generation = 0;
  function reset() {
    generation++;
    items.value = [];
  }
  function remove(ref: string) {
    items.value = items.value.filter(item => item.ref !== ref);
  }
  function toggle(preview: MemoryPreview, label: string, item: MemoryPreviewItem) {
    if (items.value.some(entry => entry.ref === item.ref)) return remove(item.ref);
    if (items.value.length >= MEMORY_MAX_ITEMS || preview.expiresAt <= Date.now()) return;
    const { conversationId, expiresAt, bindingId, bindingVersion } = preview;
    items.value = [...items.value, { ...item, conversationId, expiresAt, bindingId, bindingVersion, label }];
  }
  // One dispatch only. Recheck after the async composer flush, including A → B → A switches.
  function consume() {
    const current = generation;
    const selected = items.value;
    items.value = [];
    return (id: string) => current === generation
      ? selected.filter(item => item.conversationId === id && item.expiresAt > Date.now()).map(item => item.ref)
      : [];
  }
  return { items, reset, remove, toggle, consume };
}

export function targetOf({ bindingId, bindingVersion }: MemoryBindingSummary) {
  return { bindingId, bindingVersion };
}

export function useChatMemory(input: {
  client: MemoryClient;
  agent: () => string | undefined;
  identity: () => string;
  revision: () => number;
  conversation: Ref<string | null>;
  ensureConversation: (signal: AbortSignal) => Promise<string>;
  selection: ReturnType<typeof useMemorySelection>;
  busy: Ref<boolean>;
}) {
  const { client, selection, conversation, busy } = input;
  const agent = computed(input.agent);
  const catalog = shallowRef<MemoryResult<'discover'>>();
  const sources = computed(() => catalog.value?.status === 'ok' ? catalog.value.value.sources : []);
  const bindings = computed(() => catalog.value?.status === 'ok'
    ? catalog.value.value.bindings.filter(b => b.agentInstanceId === agent.value && b.state === 'active' && source(b))
    : []);
  function source(binding: MemoryBindingSummary) {
    return sources.value.find(s => s.sourceId === binding.sourceId);
  }
  const writable = computed(() => bindings.value.filter(b => b.access === 'read_write' && source(b)?.capabilities.remember));
  const epoch = shallowRef(0);
  let request: AbortController | undefined;
  async function refresh() {
    request?.abort();
    const agentInstanceId = agent.value;
    if (!agentInstanceId || !input.identity()) return;
    const { signal } = request = new AbortController();
    const result = await client.discover({ agentInstanceId }, signal).catch(() => ({ status: 'unavailable' as const }));
    if (signal.aborted) return;
    catalog.value = result;
    selection.items.value = selection.items.value.filter(item => bindings.value.some(b =>
      b.bindingId === item.bindingId && b.bindingVersion === item.bindingVersion));
  }
  function reset() {
    epoch.value++;
    selection.reset();
  }
  watch([agent, input.identity, input.revision], () => {
    reset();
    catalog.value = undefined;
    void refresh();
  }, { immediate: true, flush: 'sync' });
  watch(conversation, (_, previous) => {
    if (previous) reset();
  }, { flush: 'sync' });
  onScopeDispose(() => {
    request?.abort();
    reset();
  });
  return { client, agent, catalog, bindings, writable, source, selection, epoch, conversation, busy, refresh, ensureConversation: input.ensureConversation };
}

export const ChatMemoryKey: InjectionKey<ReturnType<typeof useChatMemory>> = Symbol('ChatMemory');
