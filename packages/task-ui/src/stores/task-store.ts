/**
 * Task Store - Pinia 状态管理（pilot 迁移后）
 *
 * RefArch Phase 5（Task templates Query Cache authority pilot）后，Task templates 的
 * server state（list/graph/detail/count/loading/error）由 TanStack Vue Query 承载；
 * 本 store 保留 instances/currentInstance（非 pilot，维持现状）与明确的 UI pagination
 * state。Graph consumer 不把 query data 写回 `dependencies`。
 */

import { defineStore } from 'pinia';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';

export interface TaskState {
  instances: TaskOccurrenceClientDTO[];
  /** Membership of each date-range query window, by window key (audit 12). */
  instanceWindows: Record<string, string[]>;
  currentInstance: TaskOccurrenceClientDTO | null;
  isLoading: boolean;
  error: string | null;
  pagination: { page: number; pageSize: number };
}

export const useTaskStore = defineStore('task', {
  state: (): TaskState => ({
    instances: [],
    instanceWindows: {},
    currentInstance: null,
    isLoading: false,
    error: null,
    pagination: { page: 1, pageSize: 20 },
  }),

  getters: {
    getInstanceById: (state) => (id: string) => state.instances.find((i) => i.id === id),
  },

  actions: {
    setInstances(i: TaskOccurrenceClientDTO[]) {
      this.instances = i;
      this.instanceWindows = {};
    },
    /**
     * Replace one query window's membership with the authoritative result.
     * Entities absent from the refreshed window are dropped unless another
     * window still references them, so a completed-elsewhere occurrence
     * cannot linger as a stale Pending row (audit 12).
     */
    replaceInstanceWindow(
      windowKey: string,
      incoming: TaskOccurrenceClientDTO[],
      invalidatedWindows: readonly string[] = [],
    ) {
      // A closed Planner window cannot keep a deleted occurrence alive after
      // another mounted owner has received the authoritative synced facts.
      for (const key of invalidatedWindows) delete this.instanceWindows[key];
      const byId = new Map(this.instances.map((item) => [String(item.id), item]));
      for (const item of incoming) byId.set(String(item.id), item);
      this.instanceWindows = {
        ...this.instanceWindows,
        [windowKey]: incoming.map((item) => String(item.id)),
      };
      const referenced = new Set(Object.values(this.instanceWindows).flat());
      this.instances = [...byId.values()].filter((item) => referenced.has(String(item.id)));
    },
    addInstance(i: TaskOccurrenceClientDTO) {
      this.instances.push(i);
    },
    updateInstance(i: TaskOccurrenceClientDTO) {
      const idx = this.instances.findIndex((x) => x.id === i.id);
      if (idx !== -1) this.instances[idx] = i;
      if (this.currentInstance?.id === i.id) this.currentInstance = i;
    },
    removeInstance(id: string) {
      this.instances = this.instances.filter((i) => i.id !== id);
      for (const key of Object.keys(this.instanceWindows)) {
        this.instanceWindows[key] = this.instanceWindows[key]!.filter((itemId) => itemId !== id);
      }
    },
    setCurrentInstance(i: TaskOccurrenceClientDTO | null) {
      this.currentInstance = i;
    },
    setLoading(v: boolean) {
      this.isLoading = v;
    },
    setError(e: string | null) {
      this.error = e;
    },
    setPage(p: number) {
      this.pagination.page = p;
    },

    reset() {
      this.$reset();
    },
  },

  persist: {
    pick: ['pagination'] as string[],
  },
});

export type TaskStoreType = ReturnType<typeof useTaskStore>;
