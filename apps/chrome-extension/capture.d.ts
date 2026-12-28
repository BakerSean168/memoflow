export interface UrlNotice {
  removedQuery: boolean;
  removedFragment: boolean;
  sensitiveParams: string[];
  restricted?: string;
}
export interface PageDraft {
  name: string;
  source: string;
}
export interface Draft {
  type: 'task' | 'bookmark' | 'excerpt' | 'knowledge' | 'group';
  project: string;
  name: string;
  source: string;
  description: string;
  pages?: PageDraft[];
  urlNotice?: UrlNotice;
}
export interface GroupPreview {
  id: number | string;
  name: string;
  color: string | null;
  pages: Array<PageDraft & { urlNotice: UrlNotice }>;
  excluded: Array<{ name: string; reason: string }>;
}
export interface GroupPayload {
  type: 'group';
  project: string;
  name: string;
  pages: PageDraft[];
}
export interface CaptureSummary {
  key: string;
  type: string;
  project: string;
  name: string;
  source?: string;
}
export const maxName: number;
export const maxDescription: number;
export const maxPages: number;
export function fallbackName(source: string): string;
export function captureDraft(input?: {
  title?: string;
  url?: string;
  selection?: string;
}): { ok: true; draft: Draft } | { ok: false; reason: string };
export function draftErrors(draft: Draft | null | undefined, profile?: string): string[];
export function buildGroupPayload(input: {
  name: string;
  project: string;
  pages: PageDraft[];
}): GroupPayload;
export function buildPayload(draft: Draft, profile?: string): Record<string, unknown>;
export function previewFields(
  draft: Draft | null | undefined,
  profile?: string,
): Array<{ key: string; label: string; value: string | string[] }>;
export function dedupeMatches(
  items: CaptureSummary[],
  draft: Draft | null | undefined,
): CaptureSummary[];
export function captureGroupPreviews(input?: {
  groups?: Array<{ id: number; title?: string; color?: string; windowId?: number }>;
  tabs?: Array<{
    id?: number;
    title?: string;
    url?: string;
    index?: number;
    groupId?: number;
    windowId?: number;
  }>;
  windowId?: number;
}): GroupPreview[];
export function restorePlan(
  group: GroupPayload | { pages?: PageDraft[] } | null | undefined,
  openTabs?: Array<{ url?: string; title?: string }>,
  selectedIndexes?: number[],
):
  | {
      ok: true;
      toOpen: Array<{ index: number; name: string; source: string }>;
      skippedOpen: Array<{ index: number; name: string; source: string }>;
      excludedRestricted: Array<{ index: number; name: string; reason: string }>;
      unselected: Array<{ index: number; name: string; source: string }>;
    }
  | { ok: false; error: string };
