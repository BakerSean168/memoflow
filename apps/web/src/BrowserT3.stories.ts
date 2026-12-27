import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import BrowserT3 from './BrowserT3.vue';

const meta = {
  title: 'Web/Desktop AI/Pairing',
  component: BrowserT3,
  tags: ['ci-interaction'],
} satisfies Meta<typeof BrowserT3>;

export default meta;

export const RejectAndClearInvite: StoryObj<typeof meta> = {
  play: async ({ canvasElement }) => {
    const page = within(canvasElement.ownerDocument.body);
    const opener = page.getByTestId('browser-t3-open');
    await userEvent.click(opener);
    const input = await page.findByLabelText('One-time pairing code');
    await waitFor(() => expect(input).toBeVisible());
    await userEvent.type(input, 'invalid-invite');
    await expect(await page.findByRole('alert')).toHaveTextContent('Invalid or expired invite');
    await expect(page.queryByRole('button', { name: 'Confirm pairing and open' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(input).not.toBeInTheDocument());
    await userEvent.click(opener);
    await expect(await page.findByLabelText('One-time pairing code')).toHaveValue('');
    await expect(page.queryByRole('alert')).toBeNull();
    await userEvent.keyboard('{Escape}');
  },
};
