// @vitest-environment happy-dom

import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RoutineWindowChannels,
  WindowChannels,
  type InterventionWindowProjection,
} from '@memoflow/desktop-contracts';
import { productionLocaleMessages } from '@memoflow/app-vue/locales/production-messages';
import { ok } from '@memoflow/transport-contracts/result';
import InterventionWindowApp from './InterventionWindowApp.vue';

function mountApp(attachTo?: Element) {
  return mount(InterventionWindowApp, {
    attachTo,
    global: {
      plugins: [createI18n({ legacy: false, locale: 'en-US', messages: productionLocaleMessages })],
    },
  });
}

const t0 = Date.parse('2026-08-27T04:00:00.000Z');

function gentleProjection(
  overrides: Partial<InterventionWindowProjection> = {},
): InterventionWindowProjection {
  return {
    identityId: 'identity-1',
    routineId: 'stand',
    occurrenceKey: 'routine:stand:0',
    state: 'Gentle',
    version: 2,
    dueAt: t0,
    phaseEnteredAt: t0,
    phaseDeadline: t0 + 2 * 60_000,
    remainingMs: 2 * 60_000,
    ...overrides,
  };
}

describe('InterventionWindowApp (ROUTINE-4104)', () => {
  let projectionListener: ((payload: unknown) => void) | null = null;
  const invoke = vi.fn();
  const off = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(t0);
    projectionListener = null;
    invoke.mockReset().mockImplementation(async (channel: string, _command?: unknown) => {
      if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_GET) return ok(gentleProjection());
      if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND) {
        return ok(gentleProjection());
      }
      throw new Error(`unexpected channel ${channel}`);
    });
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        invoke,
        on: vi.fn((channel: string, callback: (payload: unknown) => void) => {
          if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_PROJECTION) {
            projectionListener = callback;
          }
        }),
        off,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('renders Gentle/Guided from Main projection and local countdown never advances runtime', async () => {
    const wrapper = mountApp();
    await vi.waitFor(() => expect(wrapper.text()).toContain('A pause is coming'));
    expect(wrapper.get('[data-testid="intervention-countdown"]').text()).toBe('02:00');

    vi.advanceTimersByTime(61_000);
    await nextTick();
    expect(wrapper.get('[data-testid="intervention-countdown"]').text()).toBe('00:59');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(RoutineWindowChannels.INTERVENTION_WINDOW_GET);

    projectionListener?.(
      gentleProjection({
        state: 'Guided',
        version: 4,
        phaseEnteredAt: t0 + 5 * 60_000,
        phaseDeadline: null,
        remainingMs: null,
      }),
    );
    await nextTick();
    expect(wrapper.classes()).toContain('is-guided');
    expect(wrapper.text()).toContain('Guided break');
    expect(wrapper.text()).toContain('Take the break now');
    expect(wrapper.find('[data-testid="intervention-countdown"]').exists()).toBe(false);

    wrapper.unmount();
    expect(off).toHaveBeenCalledWith(
      RoutineWindowChannels.INTERVENTION_WINDOW_PROJECTION,
      expect.any(Function),
    );
  });

  it('routes complete, snooze, and dismiss through the minimal Main Process IPC surface', async () => {
    const wrapper = mountApp();
    await vi.waitFor(() => expect(wrapper.text()).toContain('A pause is coming'));
    let buttons = wrapper.findAll('button');
    await buttons[0]!.trigger('click');
    buttons = wrapper.findAll('button');
    await buttons[1]!.trigger('click');
    await wrapper.get('button[aria-label="Dismiss intervention"]').trigger('click');

    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith(RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND, {
        action: 'complete',
        occurrenceKey: 'routine:stand:0',
        version: 2,
      });
      expect(invoke).toHaveBeenCalledWith(RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND, {
        action: 'snooze',
        durationMs: 300_000,
        occurrenceKey: 'routine:stand:0',
        version: 2,
      });
      expect(invoke).toHaveBeenCalledWith(RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND, {
        action: 'dismiss',
        occurrenceKey: 'routine:stand:0',
        version: 2,
      });
    });
    wrapper.unmount();
  });
  it('Escape from a focused action uses the existing dismiss command; Tab stays native', async () => {
    const wrapper = mountApp(document.body);
    await vi.waitFor(() => expect(wrapper.findAll('button').length).toBeGreaterThan(0));
    const buttons = wrapper.findAll<HTMLButtonElement>('button');
    for (const button of buttons) {
      expect(button.element.disabled).toBe(false);
      expect(button.element.tabIndex).toBe(0);
      button.element.focus();
      expect(document.activeElement).toBe(button.element);
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      button.element.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
    }
    invoke.mockClear();
    await buttons.at(-1)!.trigger('keydown', { key: 'Escape' });
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND,
      {
        action: 'dismiss',
        occurrenceKey: 'routine:stand:0',
        version: 2,
      },
    );
    invoke.mockClear();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND,
      { action: 'dismiss', occurrenceKey: 'routine:stand:0', version: 2 },
    );
    wrapper.unmount();
    invoke.mockClear();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('renders a localized empty state and closes through the shared window channel', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_GET) return ok(null);
      if (channel === WindowChannels.CLOSE) return ok(null);
      throw new Error(`unexpected channel ${channel}`);
    });
    const wrapper = mountApp();
    await vi.waitFor(() =>
      expect(wrapper.get('[data-testid="intervention-empty"]').text()).toContain(
        'No active intervention',
      ),
    );
    const empty = wrapper.get('[data-testid="intervention-empty"]');
    expect(empty.text()).toContain(
      'When a routine reaches its reminder time, it will appear here.',
    );
    const closeButton = empty.get('button');
    expect(closeButton.text()).toBe('Close window');
    await closeButton.trigger('click');
    expect(invoke).toHaveBeenCalledWith(WindowChannels.CLOSE);
    wrapper.unmount();
  });

  it('keeps the current card on a failed command and retries in place before applying an empty projection', async () => {
    const wrapper = mountApp();
    await vi.waitFor(() => expect(wrapper.text()).toContain('A pause is coming'));

    invoke.mockImplementation(async (channel: string) => {
      if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND) {
        return {
          ok: false,
          error: {
            code: 'ROUTINE_INTERVENTION_WINDOW_COMMAND_FAILED',
            message: 'InterventionWindow command failed',
          },
        };
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    await wrapper.findAll('button')[0]!.trigger('click');
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="intervention-command-error"]').exists()).toBe(true),
    );

    // The original card and its buttons must survive a write failure.
    expect(wrapper.text()).toContain('A pause is coming');
    expect(wrapper.find('[data-testid="intervention-empty"]').exists()).toBe(false);
    expect(wrapper.findAll('button').length).toBeGreaterThan(0);
    expect(invoke).toHaveBeenCalledWith(RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND, {
      action: 'complete',
      occurrenceKey: 'routine:stand:0',
      version: 2,
    });

    // Retrying in place re-sends the same observed binding and, on success with
    // an empty projection, finally shows the empty state.
    invoke.mockImplementation(async (channel: string) => {
      if (channel === RoutineWindowChannels.INTERVENTION_WINDOW_COMMAND) return ok(null);
      throw new Error(`unexpected channel ${channel}`);
    });
    await wrapper.findAll('button')[0]!.trigger('click');
    await vi.waitFor(() =>
      expect(wrapper.find('[data-testid="intervention-empty"]').exists()).toBe(true),
    );
    expect(wrapper.find('[data-testid="intervention-command-error"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
