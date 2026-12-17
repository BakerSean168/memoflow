import { useEffect, useState } from 'react';

import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { presentErrorMessage } from '@memoflow/transport-contracts/result';

import { useAppSession } from './useAppSession';
import { useTaskService } from './useTaskService';

export type TaskOccurrenceSummary = TaskOccurrenceClientDTO;

export function useTaskOccurrences(taskId: string | null) {
  const service = useTaskService();
  const { isRemoteAuthenticated } = useAppSession();
  const [instances, setInstances] = useState<TaskOccurrenceSummary[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    if (!isRemoteAuthenticated || !taskId) {
      setInstances([]);
      setIsLoading(false);
      setError(null);
      return;
    }

    setIsLoading(true);
    setError(null);

    const result = await service.listOccurrences({ planId: taskId, limit: 20 });
    if (!result.ok) {
      setInstances([]);
      setError(presentErrorMessage(result.error));
      setIsLoading(false);
      return;
    }

    const sorted = [...result.data].sort((left, right) =>
      right.scheduleSnapshot.date.localeCompare(left.scheduleSnapshot.date),
    );
    setInstances(sorted);
    setIsLoading(false);
  }

  useEffect(() => {
    void load();
  }, [isRemoteAuthenticated, taskId]);

  async function refresh() {
    await load();
  }

  async function startOccurrence(id: string) {
    const result = await service.startOccurrence(id);
    if (!result.ok) {
      setError(presentErrorMessage(result.error));
      return false;
    }

    await load();
    return true;
  }

  async function completeOccurrence(id: string) {
    const result = await service.completeOccurrence(id);
    if (!result.ok) {
      setError(presentErrorMessage(result.error));
      return false;
    }

    await load();
    return true;
  }

  async function skipOccurrence(id: string) {
    const result = await service.skipOccurrence(id);
    if (!result.ok) {
      setError(presentErrorMessage(result.error));
      return false;
    }

    await load();
    return true;
  }

  return {
    completeOccurrence,
    error,
    instances,
    isLoading,
    refresh,
    skipOccurrence,
    startOccurrence,
  };
}
