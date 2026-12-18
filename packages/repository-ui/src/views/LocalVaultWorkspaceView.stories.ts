import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { onBeforeUnmount, provide } from 'vue';
import { expect, screen, userEvent, waitFor } from 'storybook/test';
import { ok, fail } from '@memoflow/transport-contracts/result';
import type { LocalVaultGitChange, LocalVaultNoteSummaryDTO } from '@memoflow/repository-contracts';
import GlobalConfirmDialog from '@repository-ui-test-host/shared/components/GlobalConfirmDialog.vue';
import { useRepositoryUiHost } from '../repository-ui-host';
import LocalVaultWorkspaceView from './LocalVaultWorkspaceView.vue';
import { createStoryVaultSnapshot } from '../story-fixtures';

type Mode =
  | 'bound'
  | 'unbound'
  | 'missing'
  | 'error'
  | 'loading'
  | 'empty'
  | 'not-git'
  | 'git-unavailable'
  | 'builtin-excluded';
const documentIds = [
  'kdoc_550e8400-e29b-41d4-a716-446655440101',
  'kdoc_550e8400-e29b-41d4-a716-446655440102',
];
const notes = [
  {
    relativePath: 'Goals/weekly-review.md',
    title: '每周知识回顾',
    knowledgeDocumentId: documentIds[0],
  },
  {
    relativePath: 'Projects/memoflow-workflow.md',
    title: 'MemoFlow 工作流改进',
    knowledgeDocumentId: documentIds[1],
  },
  { relativePath: 'Inbox/ai-note.md', title: 'AI 整理的研究笔记', knowledgeDocumentId: null },
  { relativePath: 'Design/knowledge-panel.md', title: '知识面板布局', knowledgeDocumentId: null },
  { relativePath: 'Projects/2026/roadmap.md', title: '年度知识路线图', knowledgeDocumentId: null },
].map((note) => ({
  ...note,
  excerpt: '',
  contentHash: note.relativePath,
  aliases: [],
  tags: [],
  outgoingLinks: [],
  size: 128,
  updatedAt: 1,
})) as LocalVaultNoteSummaryDTO[];
const changes: LocalVaultGitChange[] = [
  { relativePath: notes[1]!.relativePath, status: 'modified' },
  { relativePath: notes[2]!.relativePath, status: 'added' },
  { relativePath: 'Archive/obsolete-note.md', status: 'deleted' },
  { relativePath: notes[3]!.relativePath, previousPath: 'Design/old-layout.md', status: 'renamed' },
];
const builtinExcludedNotes = [
  { relativePath: 'node_modules/pkg/readme.md', title: 'Package readme' },
  { relativePath: '.obsidian/plugins/knowledge.md', title: 'Plugin note' },
  { relativePath: '.trash/old.md', title: 'Trash note' },
].map((note) => ({
  ...note,
  knowledgeDocumentId: null,
  excerpt: '',
  contentHash: note.relativePath,
  aliases: [],
  tags: [],
  outgoingLinks: [],
  size: 64,
  updatedAt: 1,
})) as LocalVaultNoteSummaryDTO[];

function installVaultPort(mode: Mode) {
  const repositoryHost = useRepositoryUiHost();
  const configured = createStoryVaultSnapshot(mode === 'missing' ? 'Missing' : 'Available');
  configured.binding.displayName = 'Thought Forest';
  configured.binding.rootPath = '/Users/baker/Notes/Thought Forest';
  const visibleNotes = mode === 'builtin-excluded' ? [...notes, ...builtinExcludedNotes] : notes;
  let binding = mode === 'unbound' ? null : configured;
  provide(repositoryHost.REPOSITORY_SERVICE_KEY, {
    getLocalVaultBinding: async () => {
      if (mode === 'loading') return new Promise(() => undefined);
      if (mode === 'error')
        return fail({ code: 'INTERNAL_ERROR', message: '暂时无法读取本地知识库，请刷新重试。' });
      return ok(binding);
    },
    listKnowledgeNotes: async () =>
      ok({
        items: (mode === 'empty' ? [] : visibleNotes).map((note) => ({
          sourceKind: 'LocalVault',
          bindingId: configured.binding.id,
          knowledgeSpaceId: configured.binding.knowledgeSpaceId,
          relativePath: note.relativePath,
          contentHash: note.contentHash,
          documentId: note.knowledgeDocumentId,
          title: note.title,
          updatedAt: Number(note.updatedAt),
        })),
        complete: true,
      }),
    scanLocalVault: async () =>
      ok({
        binding: configured.binding,
        health: configured.health,
        notes: mode === 'empty' ? [] : visibleNotes,
        scannedAt: 1,
      }),
    getLocalVaultGitChanges: async () =>
      ok({
        bindingId: configured.binding.id,
        state:
          mode === 'not-git'
            ? 'not-repository'
            : mode === 'git-unavailable'
              ? 'unavailable'
              : 'ready',
        changes: ['empty', 'not-git', 'git-unavailable'].includes(mode) ? [] : changes,
        observedAt: 1,
      }),
    selectLocalVault: async () => {
      binding = { ...configured, health: { ...configured.health, state: 'Available' } };
      return ok(binding);
    },
    detachLocalVault: async () => {
      binding = null;
      return ok(undefined);
    },
    openLocalVaultInObsidian: async () => ok(undefined),
  } as never);
  const original = repositoryHost.useKnowledgeBusinessLinks;
  repositoryHost.useKnowledgeBusinessLinks = () => async () => ({
    links:
      mode === 'empty'
        ? []
        : [
            {
              documentId: documentIds[0]!,
              subjectType: 'goal',
              subjectId: 'goal-knowledge',
              title: '建立可持续的知识管理习惯',
              state: 'resolved',
              reason: null,
            },
            {
              documentId: documentIds[1]!,
              subjectType: 'goal',
              subjectId: 'goal-memoflow',
              title: '优化 MemoFlow 工作流',
              state: 'resolved',
              reason: null,
            },
          ],
    failures: [],
  });
  onBeforeUnmount(() => {
    repositoryHost.useKnowledgeBusinessLinks = original;
  });
}

const meta = {
  title: 'Business/Repository/LocalVaultWorkspaceView',
  component: LocalVaultWorkspaceView,
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  globals: { theme: 'dark', locale: 'zh-CN' },
  render: (_args, { parameters }) => ({
    components: { LocalVaultWorkspaceView, GlobalConfirmDialog },
    setup() {
      installVaultPort((parameters.mode ?? 'bound') as Mode);
      return {};
    },
    template:
      '<div class="h-screen bg-background text-foreground"><LocalVaultWorkspaceView /><GlobalConfirmDialog /></div>',
  }),
} satisfies Meta<typeof LocalVaultWorkspaceView>;
export default meta;
type Story = StoryObj<typeof meta>;
export const BoundAndAvailable: Story = {};
export const UnboundVault: Story = { parameters: { mode: 'unbound' } };
export const BoundButMissing: Story = { parameters: { mode: 'missing' } };
export const LoadFailure: Story = { parameters: { mode: 'error' } };
export const Loading: Story = { parameters: { mode: 'loading' } };
export const EmptyWorkspace: Story = { parameters: { mode: 'empty' } };
export const NotAGitRepository: Story = { parameters: { mode: 'not-git' } };
export const GitUnavailable: Story = { parameters: { mode: 'git-unavailable' } };
export const LightTheme: Story = { globals: { theme: 'light', locale: 'zh-CN' } };
export const VaultMenu: Story = {
  play: async () => {
    await screen.findByTestId('knowledge-note-list');
    await userEvent.click(screen.getByTestId('local-vault-menu'));
    await screen.findByTestId('local-vault-menu-content');
  },
};
export const WorkspaceChanges: Story = {
  play: async () => {
    await screen.findByTestId('knowledge-note-list');
    await userEvent.click(screen.getByTestId('knowledge-note-filter'));
    await userEvent.click(await screen.findByTestId('knowledge-note-filter-changes'));
    const deleted = document.querySelector('[data-note-path="Archive/obsolete-note.md"] button');
    await expect(deleted).toBeDisabled();
  },
};
/** One compact row per change: file name, change kind and the Obsidian action. */
export const WorkspaceChangesRows: Story = {
  play: async () => {
    await screen.findByTestId('knowledge-note-list');
    await userEvent.click(screen.getByTestId('knowledge-note-filter'));
    await userEvent.click(await screen.findByTestId('knowledge-note-filter-changes'));
    const expected = [
      { path: 'Inbox/ai-note.md', status: 'added', name: 'ai-note' },
      { path: 'Design/knowledge-panel.md', status: 'renamed', name: 'knowledge-panel' },
      { path: 'Archive/obsolete-note.md', status: 'deleted', name: 'obsolete-note' },
    ];
    for (const item of expected) {
      const row = await waitFor(() => {
        const element = document.querySelector(
          `[data-note-path="${item.path}"]`,
        ) as HTMLElement | null;
        expect(element).not.toBeNull();
        return element!;
      });
      expect(row.querySelector(`[data-change-status="${item.status}"]`)).not.toBeNull();
      expect(row.textContent).toContain(item.name);
      expect(row.textContent).not.toContain(item.path);
      const open = row.querySelector('[data-testid="knowledge-note-open"]');
      expect(open).not.toBeNull();
      if (item.status === 'deleted') expect(open).toBeDisabled();
      else expect(open).not.toBeDisabled();
    }
  },
};
export const LinkedNotes: Story = {
  play: async () => {
    await screen.findByTestId('knowledge-note-list');
    await userEvent.click(screen.getByTestId('knowledge-note-filter'));
    await userEvent.click(await screen.findByTestId('knowledge-note-filter-linked'));
    // Folders start collapsed, so open both before counting the linked notes.
    const goals = await waitFor(() => {
      const button = document.querySelector('[data-note-path="Goals"] button');
      expect(button).not.toBeNull();
      return button!;
    });
    await userEvent.click(goals);
    await userEvent.click(document.querySelector('[data-note-path="Projects"] button')!);
    await waitFor(() =>
      expect(document.querySelectorAll('[data-note-path$=".md"]')).toHaveLength(2),
    );
  },
};

/** Built-in directories never reach the tree, even when the projection still carries them. */
export const BuiltinExcludedDirectories: Story = {
  parameters: { mode: 'builtin-excluded' },
  play: async () => {
    await screen.findByTestId('knowledge-note-list');
    // Folders start collapsed: only the four top-level folders render at first.
    await waitFor(() => expect(document.querySelector('[data-note-path="Goals"]')).not.toBeNull());
    expect(document.querySelector('[data-note-path="Goals/weekly-review.md"]')).toBeNull();
    expect(document.querySelector('[data-note-path^="node_modules"]')).toBeNull();
    expect(document.querySelector('[data-note-path^=".obsidian"]')).toBeNull();
    expect(document.querySelector('[data-note-path^=".trash"]')).toBeNull();

    // Open a folder to reveal its notes; the sample's title differs from its file name.
    await userEvent.click(document.querySelector('[data-note-path="Goals"] button')!);
    await waitFor(() =>
      expect(document.querySelector('[data-note-path="Goals/weekly-review.md"]')).not.toBeNull(),
    );
    // Plain tree rows: a note shows its file name and nothing else — no card, badge or path.
    const plainNote = document.querySelector(
      '[data-note-path="Goals/weekly-review.md"]',
    ) as HTMLElement;
    expect(plainNote.textContent?.trim()).toBe('weekly-review');
    expect(plainNote.textContent).not.toContain('每周知识回顾');
    expect(plainNote.querySelector('[data-change-status]')).toBeNull();
    expect(plainNote.textContent).not.toContain('Goals/weekly-review.md');
    // No leading file icon: the note row is just its name.
    expect(plainNote.querySelector('svg')).toBeNull();

    // Two levels of nesting stay expandable and show only file-name rows underneath.
    await userEvent.click(document.querySelector('[data-note-path="Projects"] button')!);
    await waitFor(() =>
      expect(document.querySelector('[data-note-path="Projects/2026"] button')).not.toBeNull(),
    );
    await userEvent.click(document.querySelector('[data-note-path="Projects/2026"] button')!);
    const nestedNote = await waitFor(() => {
      const element = document.querySelector(
        '[data-note-path="Projects/2026/roadmap.md"]',
      ) as HTMLElement | null;
      expect(element).not.toBeNull();
      return element!;
    });
    expect(nestedNote.textContent?.trim()).toBe('roadmap');
    expect(nestedNote.textContent).not.toContain('年度知识路线图');
    expect(nestedNote.querySelector('svg')).toBeNull();

    const folder = document.querySelector('[data-note-path="Goals"] button');
    expect(folder).not.toBeNull();
    await userEvent.click(folder!);
    await waitFor(() =>
      expect(document.querySelector('[data-note-path="Goals/weekly-review.md"]')).toBeNull(),
    );
    await userEvent.click(document.querySelector('[data-note-path="Goals"] button')!);
    await waitFor(() =>
      expect(document.querySelector('[data-note-path="Goals/weekly-review.md"]')).not.toBeNull(),
    );
  },
};
