import { onBeforeUnmount, ref } from 'vue';

/**
 * Vue translation of ThreadRenameInput (apps/web/src/components/sidebar/SidebarThreadRow.tsx)
 * and commitThreadRename (apps/web/src/components/Sidebar.tsx), pingdotgg/t3code
 * f2cb0959d8b78014f3f003d84b206569dbb4af05. MIT © 2026 T3 Tools Inc.
 * License: packages/ai-ui/tests/t3-parity/LICENSE.
 */
export function useConversationRename(rename: (id: string, title: string) => void) {
  const editingId = ref<string | null>(null);
  const titleDraft = ref('');
  let originalTitle = '';

  function beginRename(id: string, title: string) {
    editingId.value = id;
    originalTitle = title;
    titleDraft.value = title;
  }

  function cancelRename() {
    editingId.value = null;
    originalTitle = '';
    titleDraft.value = '';
  }
  onBeforeUnmount(cancelRename);

  function commitRename(id: string) {
    if (editingId.value !== id) return;
    const title = titleDraft.value.trim();
    const changed = title !== originalTitle;
    // Unmounting the input may itself blur it. Settle before notifying the host.
    cancelRename();
    if (title && changed) rename(id, title);
  }

  function onRenameKeydown(event: KeyboardEvent, id: string) {
    event.stopPropagation();
    if (editingId.value !== id || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename(id);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelRename();
    }
  }

  return { editingId, titleDraft, beginRename, cancelRename, commitRename, onRenameKeydown };
}
