import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { ok } from '@memoflow/transport-contracts/result';
import { screen, userEvent, waitFor } from 'storybook/test';
import { useAccountUiHost } from '../../account-ui-host';
import ExternalAgentConnectionsSection from './ExternalAgentConnectionsSection.vue';

const pat = {
  id: 'pat-demo',
  name: 'Daily notes agent',
  prefix: 'mfp_Demo123',
  audience: 'https://api.example.invalid/mcp',
  scopes: ['goals:read', 'tasks:read'],
  createdAt: '2026-10-01T00:00:00.000Z',
  expiresAt: '2027-10-01T00:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
};

const connection = {
  id: 'connection-demo',
  name: 'Claude Desktop',
  clientId: 'client-demo',
  scopes: ['goals:read', 'notifications:read'],
  createdAt: '2026-09-01T00:00:00.000Z',
  lastUsedAt: '2026-11-20T00:00:00.000Z',
  expiresAt: '2027-09-01T00:00:00.000Z',
  revokedAt: null,
};

type Options = { oauth?: boolean; pats?: unknown[]; connections?: unknown[] };

function renderSection(options: Options = {}) {
  return {
    components: { ExternalAgentConnectionsSection },
    setup() {
      const accountHost = useAccountUiHost();
      provide(
        accountHost.EXTERNAL_AGENT_SERVICE_KEY as symbol,
        {
          capabilities: async () =>
            ok({ oauth: options.oauth ?? false, patWriteScopes: [], oauthWriteScopes: [] }),
          listPats: async () => ok(options.pats ?? [pat]),
          listConnections: async () => ok(options.connections ?? []),
          createPat: async () =>
            ok({ ...pat, id: 'pat-created', name: 'Demo CLI', secret: 'mfp_demo_invalid_secret' }),
          revokePat: async () => ok(undefined),
          revokeConnection: async () => ok(undefined),
          consentRequest: async () => ok(undefined),
          decideConsent: async () => ok(undefined),
        } as never,
      );
      return {};
    },
    template: '<div style="max-width: 720px"><ExternalAgentConnectionsSection /></div>',
  };
}

const meta = {
  title: 'Business/Account/ExternalAgentConnectionsSection',
  component: ExternalAgentConnectionsSection,
  tags: ['autodocs'],
  parameters: { layout: 'padded' },
} satisfies Meta<typeof ExternalAgentConnectionsSection>;

export default meta;
type Story = StoryObj<typeof meta>;

/** OAuth client connected and one live personal access token. */
export const OAuthConnected: Story = {
  render: () => renderSection({ oauth: true, connections: [connection] }),
};

/** The create action stays disabled while the capability load settles; wait, then open. */
async function openCreateDialog() {
  const open = await screen.findByTestId('pat-create-open');
  await waitFor(() => {
    if ((open as HTMLButtonElement).disabled) throw new Error('create action still disabled');
  });
  await userEvent.click(open);
  await screen.findByTestId('pat-create-dialog');
}

/** Token creation form open; selecting a write scope raises the elevated-access warning. */
export const CreateDialogWriteWarning: Story = {
  render: () => renderSection(),
  play: async () => {
    await openCreateDialog();
    await userEvent.click(screen.getByTestId('pat-scope-goals:write'));
    await screen.findByTestId('pat-write-warning');
  },
};

/** The plaintext token is shown once after creation and never again. */
export const SecretIssued: Story = {
  render: () => renderSection(),
  play: async () => {
    await openCreateDialog();
    const nameInput = document.querySelector<HTMLInputElement>('#external-pat-name');
    if (!nameInput) throw new Error('PAT name input missing');
    await userEvent.type(nameInput, 'Demo CLI');
    const submit = screen.getByTestId('pat-create-submit') as HTMLButtonElement;
    await waitFor(() => {
      if (submit.disabled) throw new Error('submit still disabled');
    });
    await userEvent.click(submit);
    await screen.findByTestId('pat-create-secret');
  },
};

/** Revoking a token asks for confirmation before the credential is removed. */
export const RevokeConfirmation: Story = {
  render: () => renderSection(),
  play: async () => {
    const open = await screen.findByTestId('pat-revoke-open');
    await waitFor(() => {
      if ((open as HTMLButtonElement).disabled) throw new Error('revoke action still disabled');
    });
    await userEvent.click(open);
    await screen.findByTestId('pat-revoke-dialog');
  },
};
