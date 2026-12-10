import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import { assertCornerBadges } from './__stories__/capsule-badge-assertions';
import { createPanoramaStoryHost } from './__stories__/app-shell-story-host';
import type { PanoramaDensity, PanoramaSurface } from './__stories__/capsule-panorama-fixtures';

interface PanoramaStoryParameters {
  density: PanoramaDensity;
  surface: PanoramaSurface;
  viewport: { width: number; height: number };
}

const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
const COMPACT_VIEWPORT = { width: 1024, height: 768 } as const;

async function pinCapsule(canvasElement: HTMLElement, id: string): Promise<HTMLElement> {
  await assertCornerBadges(canvasElement);
  const canvas = within(canvasElement);
  const button = await canvas.findByTestId(`capsule-preview-${id}`);
  await userEvent.click(button);
  return waitFor(() => {
    const content = canvasElement.ownerDocument.body.querySelector<HTMLElement>(
      `[data-capsule-preview-content="${id}"]`,
    );
    expect(content).toBeTruthy();
    return content!;
  });
}

const meta = {
  title: 'Business/AppVue/AppShell',
  parameters: {
    layout: 'fullscreen',
    docs: { disable: true },
    controls: { disable: true },
    panorama: {
      density: 'full',
      surface: 'desktop',
      viewport: DESKTOP_VIEWPORT,
    } satisfies PanoramaStoryParameters,
  },
  tags: ['!autodocs'],
  render: (_args, context) => {
    const parameters = context.parameters.panorama as PanoramaStoryParameters;
    const Host = createPanoramaStoryHost({
      density: parameters.density,
      surface: parameters.surface,
      viewport: parameters.viewport,
    });
    return {
      components: { Host },
      template: '<Host />',
    };
  },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

export const CapsulePanorama: Story = {
  play: async ({ canvasElement }) => {
    await assertCornerBadges(canvasElement);
  },
};

export const GoalOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'goal');
  },
};

export const TaskOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'task');
  },
};

export const RoutineOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'routine');
  },
};

export const KnowledgeOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'note');
  },
};

export const ScheduleOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'schedule');
  },
};

export const NotificationOpen: Story = {
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'notification');
  },
};

export const EmptyPanorama: Story = {
  parameters: {
    panorama: {
      density: 'empty',
      surface: 'desktop',
      viewport: DESKTOP_VIEWPORT,
    } satisfies PanoramaStoryParameters,
  },
};

export const SparsePanorama: Story = {
  parameters: {
    panorama: {
      density: 'sparse',
      surface: 'desktop',
      viewport: DESKTOP_VIEWPORT,
    } satisfies PanoramaStoryParameters,
  },
};

export const CompactDesktop: Story = {
  play: async ({ canvasElement }) => {
    await assertCornerBadges(canvasElement);
  },
  parameters: {
    panorama: {
      density: 'full',
      surface: 'desktop',
      viewport: COMPACT_VIEWPORT,
    } satisfies PanoramaStoryParameters,
  },
};

export const WebPanorama: Story = {
  parameters: {
    panorama: {
      density: 'full',
      surface: 'web',
      viewport: DESKTOP_VIEWPORT,
    } satisfies PanoramaStoryParameters,
  },
  play: async ({ canvasElement }) => {
    await pinCapsule(canvasElement, 'note');
  },
};

export const TwoPaneDefault: Story = {};
export const ConversationOverlayOpen: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('shell-sidebar-toggle'));
    await expect(
      within(canvasElement.ownerDocument.body).getByTestId('conversation-sidebar'),
    ).toBeVisible();
  },
};

export const WideAIWithSidebar: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const toggle = await canvas.findByTestId('shell-right-panel-toggle');
    if (toggle.getAttribute('aria-pressed') === 'true') await userEvent.click(toggle);
    await waitFor(() =>
      expect(canvas.getByTestId('shell-sidebar-pane')).toHaveAttribute(
        'data-sidebar-presentation',
        'docked',
      ),
    );
  },
};

export const BusinessFocus: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('business-panel-focus-toggle'));
    await expect(canvas.getByTestId('shell-ai-column')).toHaveAttribute('aria-hidden', 'true');
  },
};
