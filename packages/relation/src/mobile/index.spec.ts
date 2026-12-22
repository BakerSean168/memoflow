import { expect, it, vi } from 'vitest';
import * as mobile from './index';

it('exposes only the PowerSync Goal cleanup capability on mobile', () => {
  expect(Object.keys(mobile)).toEqual(['PowerSyncGoalRelationCleanupCapability']);
});

it('counts and deletes Goal relations on the supplied transaction', async () => {
  const tx = {
    get: vi.fn().mockResolvedValue({ count: 3 }),
    execute: vi.fn().mockResolvedValue({ rowsAffected: 0 }),
    getAll: vi.fn(),
    getOptional: vi.fn(),
  };
  const cleanup = new mobile.PowerSyncGoalRelationCleanupCapability(tx);

  const count = await cleanup.unlinkAllForGoal('identity-1', 'goal-2');

  const params = ['identity-1', 'goal-2', 'goal-2'];
  expect(tx.get).toHaveBeenCalledWith(expect.stringContaining('SELECT COUNT(*)'), params);
  expect(tx.execute).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM relations'), params);
  expect(tx.get).toHaveBeenCalledBefore(tx.execute);
  expect(count).toBe(3);
});
