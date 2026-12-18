import { inject, type Component, type InjectionKey, type Ref } from 'vue';
import type { RoutineClientPort } from '@memoflow/routine-client';
import type { Ymd } from '@memoflow/shared-primitives';
import type { PlatformRendererHost } from '@memoflow/ui-host-contracts';

/**
 * Renderer composition dependencies. Platform capabilities come from
 * {@link PlatformRendererHost}; this port only declares the Routine slots.
 */
export interface RoutineUiHost extends PlatformRendererHost {
  ROUTINE_SERVICE_KEY: InjectionKey<RoutineClientPort>;
  components: Record<
    | 'AppEmptyState'
    | 'CapsulePreviewFooter'
    | 'CapsulePreviewHeader'
    | 'CapsulePreviewShell'
    | 'CapsulePreviewState'
    | 'ModuleHeader'
    | 'ProductAutoTextarea'
    | 'ProductDatePicker'
    | 'ProductEditorFrame'
    | 'ProductInlineValidation'
    | 'ProductPopoverSurface'
    | 'ProductPropertyChip'
    | 'ProductSingleSelectFilter'
    | 'ProductTimePicker'
    | 'ProductTimeZoneSelector',
    Component
  >;
  useTransientFeedback(durationMs?: number): { visible: Ref<boolean>; show(): void; hide(): void };
  routineUpcomingQueryKeys: {
    range(identityScope: string, start: number, end: number, limit: number): readonly unknown[];
  };
  ROUTINE_UPCOMING_STALE_TIME_MS: number;
  getProductTodayYmd(): Ymd;
  formatProductHm(
    value: number | string | Date | null | undefined,
    empty?: string | { display?: string; unknown?: string },
  ): string;
  startOfDayMs(value: number): number;
  endOfDayMs(value: number): number;
}

/**
 * Scoped injection key for the Routine renderer host (#1677 决策 2).
 *
 * The host is provided once by the renderer composition root (`app-vue`) and
 * resolved through Vue's provide/inject tree. No module-level mutable singleton
 * is bound any more, so multiple renderer instances and unit tests each own an
 * isolated host.
 */
export const ROUTINE_UI_HOST_KEY: InjectionKey<RoutineUiHost> = Symbol('RoutineUiHost');

/** Resolve the provided Routine host; throws when mounted outside the composition root. */
export function useRoutineUiHost(): RoutineUiHost {
  const host = inject(ROUTINE_UI_HOST_KEY, null);
  if (!host) {
    throw new Error(
      'RoutineUiHost is not provided. Provide it via ROUTINE_UI_HOST_KEY in the renderer composition root.',
    );
  }
  return host;
}
