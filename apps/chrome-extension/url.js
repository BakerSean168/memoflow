const sensitiveKey =
  /(token|session|auth|code|secret|password|passwd|key|sig|signature|jwt|credential)/i;

export function inspectUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, reason: '无法解析地址' };
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return { ok: false, reason: '仅支持不含凭据的 http/https 地址' };
  }
  if (
    url.hostname === 'chromewebstore.google.com' ||
    (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore'))
  ) {
    return { ok: false, reason: '不允许收集扩展商店地址' };
  }
  const query = url.search;
  const fragment = url.hash;
  const sensitiveParams = query
    ? [...new Set([...new URLSearchParams(query).keys()])].filter((name) => sensitiveKey.test(name))
    : [];
  url.search = '';
  url.hash = '';
  return {
    ok: true,
    source: url.href,
    removedQuery: Boolean(query),
    removedFragment: Boolean(fragment),
    sensitiveParams,
  };
}

export function cleanUrl(raw) {
  const result = inspectUrl(raw);
  if (!result.ok) throw new Error(result.reason);
  return result.source;
}
