/**
 * Task Detail inline text drafts (title + description).
 *
 * The two auto-textarea drafts are local edit buffers: they are seeded from the
 * view model, committed on blur / keyboard commit, and reset on Escape or on a
 * rejected save. Keeping them together preserves the original "one reset path
 * for both drafts" behaviour.
 */
import { ref, watch, type Ref } from 'vue';
import type { TaskPlanViewModel } from '../components/types';

export interface TaskDetailDraftOptions {
  viewModel: Ref<TaskPlanViewModel | null>;
  updatePlan: (req: { name: string } | { description: string | null }) => Promise<unknown>;
}

export function useTaskDetailDrafts(options: TaskDetailDraftOptions) {
  const titleDraft = ref('');
  const descriptionDraft = ref('');

  watch(
    options.viewModel,
    (value) => {
      if (!value) return;
      titleDraft.value = value.title;
      descriptionDraft.value = value.description ?? '';
    },
    { immediate: true },
  );

  async function saveTitle(): Promise<void> {
    const vm = options.viewModel.value;
    if (!vm) return;
    const next = titleDraft.value.trim();
    if (!next) {
      titleDraft.value = vm.title;
      return;
    }
    if (next === vm.title) return;
    const result = await options.updatePlan({ name: next });
    if (!result) titleDraft.value = vm.title;
  }

  async function saveDescription(): Promise<void> {
    const vm = options.viewModel.value;
    if (!vm) return;
    const next = descriptionDraft.value.trim();
    if (next === (vm.description ?? '')) return;
    const result = await options.updatePlan({ description: next || null });
    if (!result) descriptionDraft.value = vm.description ?? '';
  }

  function commitFromKeyboard(event: KeyboardEvent): void {
    (event.currentTarget as HTMLElement | null)?.blur();
  }

  function resetInlineDrafts(): void {
    const vm = options.viewModel.value;
    if (!vm) return;
    titleDraft.value = vm.title;
    descriptionDraft.value = vm.description ?? '';
  }

  return {
    titleDraft,
    descriptionDraft,
    saveTitle,
    saveDescription,
    commitTitleFromKeyboard: commitFromKeyboard,
    commitDescriptionFromKeyboard: commitFromKeyboard,
    resetInlineDrafts,
  };
}
