import { isDeepStrictEqual } from 'node:util';

/** Exact structural comparison. No row dropping, sorting, text merging or fuzzy matching. */
export function firstDifference(reference, candidate, path = '$') {
  if (isDeepStrictEqual(reference, candidate)) return null;
  if (
    reference === null ||
    candidate === null ||
    typeof reference !== 'object' ||
    typeof candidate !== 'object'
  ) {
    return { path, reference, candidate };
  }
  if (Array.isArray(reference) !== Array.isArray(candidate)) return { path, reference, candidate };
  const keys = [...new Set([...Object.keys(reference), ...Object.keys(candidate)])];
  for (const key of keys) {
    if (!(key in reference) || !(key in candidate))
      return { path: `${path}.${key}`, reference: reference[key], candidate: candidate[key] };
    const difference = firstDifference(reference[key], candidate[key], `${path}.${key}`);
    if (difference) return difference;
  }
  return { path, reference, candidate };
}
