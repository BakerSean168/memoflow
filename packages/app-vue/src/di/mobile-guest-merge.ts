/**
 * Mobile guest data merge DI contract (#1689 / #1690 E2-b).
 *
 * Independent port exposed to `MobileGuestMergeDialog` and `MobileMePage` so
 * shared Vue UI never imports `apps/web`, Electron, Prisma or Node modules.
 */
import type { InjectionKey } from 'vue';

export type MobileGuestMergeDecision = 'pending' | 'deferred' | 'declined' | 'accepted';

export type MobileGuestMergePhase =
  | 'idle'
  | 'prompt'
  | 'running'
  | 'waiting_sync'
  | 'synced'
  | 'partial'
  | 'failed'
  | 'account_switched'
  | 'unreadable'
  | 'empty';

export interface MobileGuestMergeCategoryCounts {
  readonly labels?: number;
  readonly goals?: number;
  readonly keyResults?: number;
  readonly goalRecords?: number;
  readonly goalReviews?: number;
  readonly tasks?: number;
  readonly taskOccurrences?: number;
  readonly schedules?: number;
  readonly routines?: number;
  readonly routineProfiles?: number;
  readonly notifications?: number;
}

export interface MobileGuestMergePendingItem {
  readonly table: string;
  readonly category: string;
  readonly count: number;
  readonly reason: 'unsupported_safe_append' | 'missing_parent';
}

export interface MobileGuestMergeSummary {
  readonly totalCount: number;
  readonly categories: MobileGuestMergeCategoryCounts;
  readonly pendingItems: readonly MobileGuestMergePendingItem[];
  readonly pendingCount: number;
  readonly hasImportableData: boolean;
}

export interface MobileGuestMergeProgress {
  readonly current: number;
  readonly total: number;
  readonly currentCategory?: string;
}

export interface MobileGuestMergeSnapshot {
  readonly visible: boolean;
  readonly phase: MobileGuestMergePhase;
  readonly decision: MobileGuestMergeDecision;
  readonly hasEntryPoint: boolean;
  readonly targetAccountLabel: string;
  readonly sourceIdentityId: string | null;
  readonly targetIdentityId: string | null;
  readonly operationId: string | null;
  readonly summary: MobileGuestMergeSummary | null;
  readonly progress: MobileGuestMergeProgress | null;
  readonly copiedCount: number;
  readonly skippedCount: number;
  readonly pendingCount: number;
  readonly pendingItems: readonly MobileGuestMergePendingItem[];
  readonly pendingUploadCount: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly updatedAt: string | null;
}

export interface MobileGuestMergePort {
  getSnapshot(): MobileGuestMergeSnapshot;
  subscribe(listener: (snapshot: MobileGuestMergeSnapshot) => void): () => void;
  open(): Promise<void>;
  merge(): Promise<void>;
  retry(): Promise<void>;
  decline(): void;
  defer(): void;
  dismiss(): void;
}

export const MOBILE_GUEST_MERGE_PORT_KEY: InjectionKey<MobileGuestMergePort> =
  Symbol('MobileGuestMergePort');

export function createIdleMobileGuestMergeSnapshot(): MobileGuestMergeSnapshot {
  return {
    visible: false,
    phase: 'idle',
    decision: 'pending',
    hasEntryPoint: false,
    targetAccountLabel: '',
    sourceIdentityId: null,
    targetIdentityId: null,
    operationId: null,
    summary: null,
    progress: null,
    copiedCount: 0,
    skippedCount: 0,
    pendingCount: 0,
    pendingItems: [],
    pendingUploadCount: null,
    errorCode: null,
    errorMessage: null,
    updatedAt: null,
  };
}
