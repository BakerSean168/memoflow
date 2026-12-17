/**
 * The user-visible label of an external memory destination (#1644, M07;
 * #1674, M20).
 *
 * Only the origin belongs in consent UI: the configured name, or the scheme
 * plus host and port. The path, the query string, the bank and any credential
 * material never leave the host. Every supported service shares this rule, so
 * it lives here rather than inside one service's module.
 */

const MAX_DISPLAY_NAME = 120;

/** Only the origin belongs in consent UI. Preserve the domain suffix and port. */
export function externalMemoryDisplayName(
  endpoint: string,
  configuredName?: string,
  serviceName = 'External memory service',
): string {
  const name = configuredName?.trim();
  if (name) {
    const bounded = name
      .slice(0, MAX_DISPLAY_NAME)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd();
    if (bounded) return bounded;
  }
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return serviceName;
    const prefix = `${serviceName} at ${url.protocol}//`;
    const available = MAX_DISPLAY_NAME - prefix.length;
    return prefix + (url.host.length > available ? '…' + url.host.slice(1 - available) : url.host);
  } catch {
    return serviceName;
  }
}
