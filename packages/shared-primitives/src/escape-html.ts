/**
 * Environment-agnostic HTML escaping primitive (Issue #1677 Phase 2c).
 *
 * Sole `escapeHtml` body: moved here from `@memoflow/utils/shared` so the
 * `layer:shared` layer owns the runtime-neutral helper and UI packages no
 * longer depend on the `layer:infra` utils package.
 * Residual 943: desktop renderer startup error path and app-vue safe-markdown import this.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
