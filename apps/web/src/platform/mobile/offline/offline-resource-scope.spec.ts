import { it, expect, vi } from 'vitest';
import { OfflineResourceScope } from './offline-resource-scope';

it('drains before releasing dependencies and attempts every release despite failures', async () => {
  const scope = new OfflineResourceScope();
  const events: string[] = [];
  let finish!: () => void;
  scope.onClosing = () => {
    events.push('stop-admission');
  };
  scope.defer(() => {
    events.push('database');
  });
  const failure = new Error('module cleanup failed');
  scope.defer(() => {
    events.push('module');
    throw failure;
  });
  scope.defer(async () => {
    events.push('drain');
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  const closing = scope.close();
  expect(scope.close()).toBe(closing);
  await vi.waitFor(() => expect(events).toEqual(['stop-admission', 'drain']));
  finish();
  await expect(closing).rejects.toMatchObject({ errors: [failure] });
  expect(events).toEqual(['stop-admission', 'drain', 'module', 'database']);
  await expect(scope.close()).rejects.toThrow('Mobile offline cleanup failed');
  expect(events).toHaveLength(4);
});
