import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide } from 'vue';
import { expect, userEvent, waitFor, within } from 'storybook/test';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import type { RoutineClientPort } from '@memoflow/routine-client';
import { useRoutineUiHost } from '../routine-ui-host';
import RoutineCapsulePreview from './RoutineCapsulePreview.vue';

type CapsuleStoryParameters = {
  mode?: 'ready' | 'empty' | 'error' | 'loading' | 'cached' | 'snooze';
  rows?: RoutineUpcomingOccurrence[];
};

const now = Date.now();
const inMinutes = (minutes: number) => now + minutes * 60_000;

const occurrences: RoutineUpcomingOccurrence[] = [
  {
    identityId: 'identity-story',
    routineId: 'routine-story-1',
    occurrenceKey: 'routine-story-1:stand',
    title: 'Stand and move',
    description: 'Leave the desk for a short walk before the next block.',
    occurrenceAt: inMinutes(12),
    timingStatus: 'scheduled',
    endAt: null,
    revision: 2,
    editable: false,
  },
  {
    identityId: 'identity-story',
    routineId: 'routine-story-2',
    occurrenceKey: 'routine-story-2:eyes',
    title: '20-20-20 eye break',
    description: null,
    occurrenceAt: inMinutes(24),
    intervalMs: 20 * 60_000,
    timingStatus: 'scheduled',
    endAt: null,
    revision: 1,
    editable: false,
  },
  {
    identityId: 'identity-story',
    routineId: 'routine-story-3',
    occurrenceKey: 'routine-story-3:water',
    title: 'Drink water',
    description: 'A full glass, not a sip.',
    occurrenceAt: now - 60_000,
    timingStatus: 'awaiting-completion',
    intervalMs: 30 * 60_000,
    endAt: null,
    revision: 4,
    editable: false,
  },
];

function installCapsulePort(parameters: CapsuleStoryParameters) {
  const routineHost = useRoutineUiHost();
  const mode = parameters.mode ?? 'ready';
  let reads = 0;
  let actions = 0;
  const rows = parameters.rows ?? [
    ...occurrences,
    { ...occurrences[1], occurrenceKey: 'local', timingStatus: 'local-runtime' as const },
  ];
  const runtime = routineHost.useServerStateRuntime();
  const scope = routineHost.useServerStateIdentityScope();
  if (mode === 'cached')
    runtime.queryClient.setQueryData(
      routineHost.routineUpcomingQueryKeys.range(
        scope(),
        routineHost.startOfDayMs(now),
        routineHost.endOfDayMs(now),
        500,
      ),
      rows,
    );

  provide(routineHost.ROUTINE_SERVICE_KEY, {
    getUpcomingOccurrences: async () => {
      if (mode === 'loading') return new Promise(() => {});
      if ((mode === 'error' && reads++ === 0) || mode === 'cached')
        return { ok: false, error: { code: 'OFFLINE', message: 'Routine service is offline' } };
      if (mode === 'empty') return { ok: true, data: { occurrences: [] } };
      return { ok: true, data: { occurrences: rows } };
    },
    setTemporaryOverride: async () => {
      if (mode === 'snooze') {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        if (actions++ === 0) return { ok: false, error: { code: 'OFFLINE', message: 'Try again' } };
      }
      return { ok: true, data: {} };
    },
  } as unknown as RoutineClientPort);
}

const meta = {
  title: 'Business/Routine/RoutineCapsulePreview',
  component: RoutineCapsulePreview,
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  render: (_args, { parameters }) => ({
    components: { RoutineCapsulePreview },
    setup() {
      installCapsulePort(parameters);
      return {};
    },
    template: `<div style="max-height: 560px; width: min(448px, 100vw); padding: 16px" data-testid="routine-capsule-story-surface">
      <RoutineCapsulePreview />
    </div>`,
  }),
} satisfies Meta<typeof RoutineCapsulePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Regular: Story = {};
export const Empty: Story = { parameters: { mode: 'empty' } };
export const Loading: Story = { parameters: { mode: 'loading' } };
export const ErrorRetry: Story = { parameters: { mode: 'error' } };
export const CachedRefreshError: Story = { parameters: { mode: 'cached' } };
export const SnoozeBusyAndFailure: Story = { parameters: { mode: 'snooze' } };
export const LongDescription: Story = {
  parameters: {
    rows: [
      {
        ...occurrences[0],
        title: '非常长的例程标题'.repeat(12),
        description: '离开桌面走一走并放松眼睛。'.repeat(30),
      },
    ],
  },
};
export const ManyRowsAtLimit: Story = {
  parameters: {
    rows: Array.from({ length: 500 }, (_, index) => ({
      ...occurrences[index % occurrences.length],
      occurrenceKey: `row-${index}`,
      routineId: `routine-${index}`,
      intervalMs: 1200000,
    })),
  },
};

// Measure actual layout at the supported panel widths, including long unbroken titles.
export const ResponsiveRows: Story = {
  parameters: {
    rows: occurrences.map((row) => ({ ...row, title: '非常长的例程标题'.repeat(12) })),
  },
  play: async ({ canvasElement }) => {
    await canvasElement.ownerDocument.fonts.ready;
    const surface = within(canvasElement).getByTestId('routine-capsule-story-surface');
    await waitFor(() =>
      expect(within(surface).getAllByTestId('routine-capsule-occurrence')).toHaveLength(3),
    );
    for (const width of [280, 320, 448]) {
      surface.style.width = `${width}px`;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const rows = within(surface).getAllByTestId('routine-capsule-occurrence');
      const scroller = rows[0].parentElement!.parentElement!;
      expect(scroller.scrollWidth).toBeLessThanOrEqual(scroller.clientWidth);
      for (const row of rows) {
        const action = row.querySelector<HTMLElement>('.routine-capsule-actions')!;
        const before = action.getBoundingClientRect();
        expect(before.right).toBeLessThanOrEqual(row.getBoundingClientRect().right);
        const title = row.querySelector<HTMLElement>('.truncate')!;
        expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);
        await userEvent.hover(row);
        expect(within(action).getByRole('button')).toHaveAttribute('aria-haspopup', 'menu');
        expect(action.getBoundingClientRect().right).toBe(before.right);
        await userEvent.unhover(row);
      }
    }
    surface.style.width = '';
  },
};
