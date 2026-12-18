/**
 * 「我」页与移动设置页的纯逻辑（Issue #1685 切片 4）。
 *
 * 这里只放可单测的判定，不碰 Vue 运行时：
 * - 「我」页显示什么：当前服务器地址只投影真实来源，无来源不虚构；
 * - 同步/更新行只在宿主确实提供了对应服务时出现（A2：无服务直接隐藏，
 *   不造假状态、不出现点了没用的假动作）；
 * - 移动设置页关闭后回到来源页：有站内来源回来源页（「我」页入口回「我」），
 *   直接深链无来源时回「我」，不盲退到外站。
 */
import type { LocationQuery, LocationQueryRaw } from 'vue-router';
import { MOBILE_SECTION_QUERY_KEY, mobileSectionLocation } from './shell-fork';

/**
 * 「我」页的同步/更新服务是否存在（宿主注入对应服务后为 true）。
 *
 * A2：无服务时「我」页不渲染这两行——既不是只读说明，也不是点了没用的
 * 假动作；有服务时才显示对应行。
 */
export interface MobileMeCapabilities {
  readonly hasSyncService: boolean;
  readonly hasUpdateService: boolean;
}

export function resolveMobileMeCapabilities(input: {
  readonly hasSyncService: boolean;
  readonly hasUpdateService: boolean;
}): MobileMeCapabilities {
  return {
    hasSyncService: input.hasSyncService === true,
    hasUpdateService: input.hasUpdateService === true,
  };
}

/**
 * 打包壳 WebView 的本地 origin：不是真实服务器，不展示。
 * 浏览器页的同源 origin 是真实服务器（支持 `http://localhost:3000` 这类自建）。
 */
export function isBundledShellOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol === 'https:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    );
  } catch {
    return false;
  }
}

/** 规范化服务器地址：只保留 origin（协议 + 主机 + 端口）；非 http(s) 视为无效。 */
export function normalizeServerAddress(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * 当前服务器地址（用于「我」页账号区展示）。
 *
 * 只投影真实来源，不虚构：发现到的 `/server-info` API origin 优先，其次是
 * 打包壳选中的服务器地址，最后是页面自身 origin（打包壳的 `https://localhost`
 * 不算真实服务器）。都不可确认时返回 null，界面不显示服务器行。
 */
export interface MobileServerAddressInput {
  /** 页面自身 origin。 */
  readonly pageOrigin?: string | null;
  /** 打包壳选中的服务器地址（浏览器页为 null，由宿主提供）。 */
  readonly runtimeBaseUrl?: string | null;
  /** `/server-info` 发现的 API origin。 */
  readonly discoveredApiBase?: string | null;
}

export function resolveMobileServerAddress(input: MobileServerAddressInput): string | null {
  const discovered = normalizeServerAddress(input.discoveredApiBase);
  if (discovered) return discovered;
  const runtimeUrl = normalizeServerAddress(input.runtimeBaseUrl);
  if (runtimeUrl) return runtimeUrl;
  const origin = normalizeServerAddress(input.pageOrigin);
  if (origin && !isBundledShellOrigin(origin)) return origin;
  return null;
}

/**
 * 移动设置页关闭后的目标地址。
 *
 * - 来源是站内的一级页（`/?section=me|ai`、业务根 `/` 或模块路由）→ 回来源；
 * - 直接进入 `/settings`（无站内来源）→ 回「我」；
 * - 来源不是站内路径（壳外地址等）一律回「我」，不盲退外站；
 * - 来源若仍是设置/账户场景（自嵌套），回「我」避免循环。
 */
export function resolveMobileSettingsReturn(query: LocationQuery): {
  path: string;
  query: Record<string, string>;
} {
  const raw = query.returnTo;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')) {
    const [pathPart, queryPart = ''] = value.split('?');
    const path = (pathPart ?? '').split('#')[0] ?? '';
    const cleanPath = path.split('#')[0] ?? path;
    if (cleanPath === '/') {
      const params = new URLSearchParams(queryPart.split('#')[0] ?? '');
      const section = params.get(MOBILE_SECTION_QUERY_KEY);
      if (section === 'me' || section === 'ai') {
        return { path: '/', query: { [MOBILE_SECTION_QUERY_KEY]: section } };
      }
      return { path: '/', query: {} };
    }
    if (
      cleanPath &&
      !cleanPath.startsWith('/auth') &&
      !cleanPath.startsWith('/settings') &&
      !cleanPath.startsWith('/account')
    ) {
      return { path: cleanPath, query: {} };
    }
  }
  return { path: '/', query: { [MOBILE_SECTION_QUERY_KEY]: 'me' } };
}
