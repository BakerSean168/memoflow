import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { expect, screen, userEvent, waitFor } from 'storybook/test';
import { ok } from '@memoflow/transport-contracts/result';
import {
  KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES,
  type KnowledgeNoteCollectionSettings,
} from '@memoflow/repository-contracts';
import { useRepositoryUiHost } from '../repository-ui-host';
import { createStoryVaultSnapshot } from '../story-fixtures';
import KnowledgeSettingsSection from './KnowledgeSettingsSection.vue';

type Mode = 'root' | 'multiple';

const notes = [
  'notes/Weekly review.md',
  'notes/Deep work.md',
  'blogs/AI notes.md',
  'projects/MemoFlow workflow.md',
  'drafts/Idea.md',
  '.agents/skills/thought-forest-interview-note-intake/SKILL.md',
].map((relativePath) => ({
  relativePath,
  title: relativePath.split('/').pop()!.replace(/\.md$/i, ''),
  knowledgeDocumentId: null,
  excerpt: '',
  contentHash: relativePath,
  aliases: [],
  tags: [],
  outgoingLinks: [],
  size: 128,
  updatedAt: 1,
}));

function defaultSettings(): KnowledgeNoteCollectionSettings {
  return {
    version: 1,
    includedFolders: ['.'],
    excludedDirectoryNames: [...KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES],
  };
}

function installVaultPort(mode: Mode) {
  const repositoryHost = useRepositoryUiHost();
  const snapshot = createStoryVaultSnapshot();
  snapshot.binding.displayName = 'Thought Forest';
  snapshot.binding.rootPath = '/Users/baker/Notes/Thought Forest';
  let settings: KnowledgeNoteCollectionSettings =
    mode === 'multiple'
      ? {
          version: 1,
          includedFolders: ['blogs', 'notes'],
          excludedDirectoryNames: [...KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES],
        }
      : defaultSettings();
  provide(repositoryHost.REPOSITORY_SERVICE_KEY, {
    getLocalVaultBinding: async () => ok(snapshot),
    listLocalVaultFolders: async () => ok(['.', 'notes', 'blogs', 'projects', 'drafts']),
    scanLocalVault: async () =>
      ok({
        binding: snapshot.binding,
        health: snapshot.health,
        notes,
        scannedAt: 1,
      }),
    getNoteCollectionSettings: async () => ok(settings),
    updateNoteCollectionSettings: async (request: {
      settings: { includedFolders: string[]; excludedDirectoryNames: string[] };
    }) => {
      settings = { version: 1, ...request.settings };
      return ok(settings);
    },
    resetNoteCollectionSettings: async () => {
      settings = defaultSettings();
      return ok(settings);
    },
    selectLocalVault: async () => ok(snapshot),
    detachLocalVault: async () => ok(undefined),
    openLocalVaultInObsidian: async () => ok(undefined),
  } as never);
}

const meta = {
  title: 'Business/Repository/KnowledgeSettingsSection',
  component: KnowledgeSettingsSection,
  tags: ['autodocs'],
  parameters: { layout: 'padded' },
  globals: { theme: 'dark', locale: 'zh-CN' },
  render: (_args, { parameters }) => ({
    components: { KnowledgeSettingsSection },
    setup() {
      installVaultPort((parameters.mode ?? 'root') as Mode);
      return {};
    },
    template:
      '<div class="mx-auto w-full max-w-3xl bg-background p-6 text-foreground"><KnowledgeSettingsSection /></div>',
  }),
} satisfies Meta<typeof KnowledgeSettingsSection>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Default state: one flat column, no nested cards, root folder protected in the list. */
export const RootFolderOnly: Story = {
  parameters: { mode: 'root' },
  play: async () => {
    const list = await screen.findByTestId('knowledge-included-folders');
    await expect(list).toHaveTextContent('.（全部）');
    await expect(screen.queryAllByTestId('knowledge-folder-remove')).toHaveLength(0);
  },
};

/** Several included folders, each on its own row with a remove action. */
export const MultipleIncludedFolders: Story = {
  parameters: { mode: 'multiple' },
  play: async () => {
    const list = await screen.findByTestId('knowledge-included-folders');
    await expect(list).toHaveTextContent('blogs');
    await expect(list).toHaveTextContent('notes');
    await waitFor(async () =>
      expect((await screen.findAllByTestId('knowledge-folder-remove')).length).toBe(2),
    );
    await userEvent.click(await screen.findByTestId('knowledge-folder-select'));
    await userEvent.type(await screen.findByTestId('knowledge-folder-search'), 'interview');
    await userEvent.click(
      await screen.findByText('.agents/skills/thought-forest-interview-note-intake'),
    );
    await waitFor(async () =>
      expect(await screen.findByTestId('knowledge-included-folders')).toHaveTextContent(
        'thought-forest-interview-note-intake',
      ),
    );
    // Adding a folder persists immediately: no save/cancel controls remain.
    await expect(screen.queryByRole('button', { name: /保存|Save/ })).not.toBeInTheDocument();
  },
};
