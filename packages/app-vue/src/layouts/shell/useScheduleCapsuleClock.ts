import { onScopeDispose, readonly, ref, type Ref } from 'vue';

/**
 * Shared minute clock for the schedule capsule badge and its preview.
 *
 * Both surfaces group the same Planner projections by "now"; separate timers
 * let the badge drop an ended event while an open preview still shows it as
 * upcoming (and disagree across midnight). One refcounted clock keeps every
 * consumer on the same instant; visibility/focus recalibrates after sleep.
 */
const nowMs = ref(Date.now());
let consumers = 0;
let timer: ReturnType<typeof setInterval> | null = null;

function tick(): void {
  nowMs.value = Date.now();
}

function start(): void {
  tick();
  timer = setInterval(tick, 60_000);
  document.addEventListener('visibilitychange', tick);
  window.addEventListener('focus', tick);
}

function stop(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  document.removeEventListener('visibilitychange', tick);
  window.removeEventListener('focus', tick);
}

export function useScheduleCapsuleClock(): Readonly<Ref<number>> {
  if (consumers === 0) start();
  consumers += 1;
  onScopeDispose(() => {
    consumers -= 1;
    if (consumers === 0) stop();
  });
  return readonly(nowMs);
}
