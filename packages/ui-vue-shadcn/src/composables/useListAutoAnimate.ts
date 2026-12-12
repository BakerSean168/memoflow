import { ref } from 'vue';
import {
  useAutoAnimate as rawUseAutoAnimate,
  vAutoAnimate as rawVAutoAnimate,
} from '@formkit/auto-animate/vue';
import type { AutoAnimateOptions } from '@formkit/auto-animate';

export const DEFAULT_LIST_AUTO_ANIMATE_OPTIONS: Partial<AutoAnimateOptions> = {
  duration: 200,
  easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
};

const isTestEnv = Boolean(
  (
    globalThis as {
      __vitest_worker__?: unknown;
      process?: { env?: { VITEST?: unknown } };
    }
  ).__vitest_worker__ ||
    (
      globalThis as {
        process?: { env?: { VITEST?: unknown } };
      }
    ).process?.env?.VITEST,
);

const noopDirective = {} as typeof rawVAutoAnimate;

export const vAutoAnimate: typeof rawVAutoAnimate = isTestEnv ? noopDirective : rawVAutoAnimate;

export const useAutoAnimate: typeof rawUseAutoAnimate = isTestEnv
  ? ((() => [ref(), () => {}]) as unknown as typeof rawUseAutoAnimate)
  : rawUseAutoAnimate;

/**
 * Shared list transition hook using @formkit/auto-animate with MemoFlow's standard easing.
 * Respects `prefers-reduced-motion` and gracefully no-ops in Vitest/happy-dom.
 */
export function useListAutoAnimate<T extends Element = HTMLElement>(
  options?: Partial<AutoAnimateOptions>,
) {
  return useAutoAnimate<T>({
    ...DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
    ...options,
  });
}
