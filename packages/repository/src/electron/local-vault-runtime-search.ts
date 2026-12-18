import type {
  LocalVaultNoteDTO,
  LocalVaultNoteSummaryDTO,
  SearchLocalVaultRes,
} from '@memoflow/repository-contracts';
import {
  displayedSearchMatch,
  normalizeSearchValue,
  tokenizeSearchQuery,
} from './local-vault-search';
import { MAX_SEARCH_RESULTS } from './local-vault-runtime-policy';
import type { VaultReadScope } from './local-vault-runtime-model';

export interface SearchVaultHooks {
  assertCurrentGeneration(): void;
  captureScope(signal?: AbortSignal): Promise<VaultReadScope>;
  walkNotes(scope: VaultReadScope, visit: (note: LocalVaultNoteDTO) => void): Promise<unknown>;
  toSummary(note: LocalVaultNoteDTO): LocalVaultNoteSummaryDTO;
}

export async function searchVaultInScope(
  request: { query: string; limit?: number },
  options: { signal?: AbortSignal } = {},
  hooks: SearchVaultHooks,
): Promise<SearchLocalVaultRes> {
  hooks.assertCurrentGeneration();
  const query = request.query.trim();
  if (!query) return { query, results: [] };
  const limit = Math.min(Math.max(request.limit ?? 50, 1), MAX_SEARCH_RESULTS);
  const scope = await hooks.captureScope(options.signal);
  const normalizedQuery = normalizeSearchValue(query);
  const terms = tokenizeSearchQuery(query).map(normalizeSearchValue);
  const ranked: Array<{
    result: SearchLocalVaultRes['results'][number];
    score: number;
    updatedAt: number;
  }> = [];

  await hooks.walkNotes(scope, (note) => {
    const summary = hooks.toSummary(note);
    const normalizedTitle = normalizeSearchValue(summary.title);
    const normalizedPath = normalizeSearchValue(summary.relativePath);
    const normalizedContent = normalizeSearchValue(note.contentMarkdown);
    if (
      !terms.every(
        (term) =>
          normalizedTitle.includes(term) ||
          normalizedPath.includes(term) ||
          normalizedContent.includes(term),
      )
    ) {
      return;
    }

    const matches: SearchLocalVaultRes['results'][number]['matches'] = [];
    for (const [index, line] of note.contentMarkdown.split(/\r?\n/).entries()) {
      const normalizedLine = normalizeSearchValue(line);
      const phraseIndex = normalizedLine.indexOf(normalizedQuery);
      const firstTermIndex = terms.reduce((best, term) => {
        const candidate = normalizedLine.indexOf(term);
        if (candidate < 0) return best;
        return best < 0 ? candidate : Math.min(best, candidate);
      }, -1);
      const startIndex = phraseIndex >= 0 ? phraseIndex : firstTermIndex;
      if (startIndex < 0) continue;
      const matchedLength =
        phraseIndex >= 0
          ? normalizedQuery.length
          : (terms.find((term) => normalizedLine.indexOf(term) === startIndex)?.length ?? 1);
      matches.push({
        lineNumber: index + 1,
        ...displayedSearchMatch(line, startIndex, matchedLength),
      });
      if (matches.length >= 5) break;
    }

    const pathSegments = normalizedPath.split('/');
    const basename =
      pathSegments[pathSegments.length - 1]?.replace(/\.md$/u, '') ?? normalizedPath;
    let score = 0;
    if (normalizedTitle === normalizedQuery) score += 2_000;
    else if (normalizedTitle.startsWith(normalizedQuery)) score += 1_200;
    else if (normalizedTitle.includes(normalizedQuery)) score += 800;
    if (basename === normalizedQuery) score += 1_500;
    else if (basename.startsWith(normalizedQuery)) score += 900;
    else if (normalizedPath.includes(normalizedQuery)) score += 500;
    for (const term of terms) {
      if (normalizedTitle === term) score += 300;
      else if (normalizedTitle.startsWith(term)) score += 180;
      else if (normalizedTitle.includes(term)) score += 120;
      if (basename.includes(term)) score += 100;
      else if (normalizedPath.includes(term)) score += 60;
      if (normalizedContent.includes(term)) score += 12;
    }
    ranked.push({
      result: { note: summary, matches },
      score,
      updatedAt: Number(summary.updatedAt),
    });
  });

  return {
    query,
    results: ranked
      .sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt)
      .slice(0, limit)
      .map(({ result }) => result),
  };
}
