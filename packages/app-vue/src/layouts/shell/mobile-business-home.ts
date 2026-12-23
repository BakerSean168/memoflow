/**
 * 窄屏业务 Home 的纯逻辑（Issue #1685 slice 3）。
 *
 * 这里只放可单测的判定，不碰 Vue 运行时：
 * - 胶囊条目（模块名 / 入口路由 / 图标 / 计数）；
 * - 计数形态（0 弱化保留、>99 显示 99+、未知显示短横线）；
 * - 当前模块判定（含详情高亮，Home 根页不误选）；
 * - 胶囊导航方式（Home→模块 push、模块间 replace、同一路由不动）。
 *
 * 计数口径不在这里另造：调用方传入的 count 来自
 * `useCapsuleBadgeCounts` 与 AppShell 同款的 `useNotificationAttentionQuery`，
 * 由 `resolveCapsuleBadgeValue` 统一解析。
 */
import type { Component } from 'vue';

/** 业务 Home 根路径：窄屏「业务」入口的根页。 */
export const MOBILE_BUSINESS_ROOT_PATH = '/';

/** 计数上界：超过两位统一显示 99+。 */
export const MOBILE_CAPSULE_COUNT_MAX = 99;

/** 未知计数的占位：短横线。 */
export const MOBILE_CAPSULE_UNKNOWN_COUNT_TEXT = '—';

/** 一个胶囊条目（已解析文案与图标）。 */
export interface MobileCapsuleEntry {
  /** 稳定 id（模块 id 或 `plugin:<id>`）。 */
  id: string;
  /** 模块名（用于读屏与 title）。 */
  label: string;
  /** 模块注册入口路由：点胶囊直达这里，不恢复模块内部状态。 */
  route: string;
  /** 模块图标。 */
  icon: Component;
  /** 真实计数；null = 未知（没有计数口径）。 */
  count: number | null;
}

/** 计数在数字槽里的形态。 */
export interface MobileCapsuleCountView {
  /** 数字槽显示的文本。 */
  text: string;
  /** 计数未知：显示短横线。 */
  unknown: boolean;
  /** 计数为 0：弱化但保留。 */
  zero: boolean;
  /** 计数超过两位：显示 99+。 */
  overflow: boolean;
}

/** 去掉查询串与 hash，只留路径部分。 */
function barePath(path: string): string {
  return path.split(/[?#]/)[0] ?? path;
}

/** 是否业务 Home 根页（窄屏「业务」入口的根）。 */
export function isMobileBusinessRoot(path: string): boolean {
  const bare = barePath(path);
  return bare === MOBILE_BUSINESS_ROOT_PATH || bare === '';
}

/**
 * 当前模块命中的胶囊 id。
 *
 * 详情页同样高亮所属模块（`/goals/123` → goal）；业务 Home 根页不命中任何
 * 胶囊，避免把 Home 误选成某个模块。
 */
export function resolveMobileCapsuleActiveId(
  entries: readonly MobileCapsuleEntry[],
  path: string,
): string | null {
  const bare = barePath(path);
  if (isMobileBusinessRoot(bare)) return null;
  let active: MobileCapsuleEntry | null = null;
  for (const entry of entries) {
    const route = barePath(entry.route);
    if (bare !== route && !bare.startsWith(`${route}/`)) continue;
    // 前缀更长（更具体）的模块优先，插件入口不会盖掉内置模块。
    if (!active || route.length > barePath(active.route).length) active = entry;
  }
  return active?.id ?? null;
}

/**
 * 计数形态：
 * - 0 → 「0」弱化但保留；
 * - >99 → 「99+」；
 * - 未知（null / 非法） → 短横线。
 */
export function formatMobileCapsuleCount(count: number | null): MobileCapsuleCountView {
  if (count === null || !Number.isFinite(count) || count < 0) {
    return {
      text: MOBILE_CAPSULE_UNKNOWN_COUNT_TEXT,
      unknown: true,
      zero: false,
      overflow: false,
    };
  }
  if (count > MOBILE_CAPSULE_COUNT_MAX) {
    return { text: '99+', unknown: false, zero: false, overflow: true };
  }
  return { text: String(count), unknown: false, zero: count === 0, overflow: false };
}

/** 业务 Home 根页是否进入知识库入口视图（#1690 E1-b；只在业务根页生效）。 */
export function isMobileKnowledgeHomeActive(atBusinessRoot: boolean, open: boolean): boolean {
  return atBusinessRoot && open;
}

/** 胶囊导航方式。 */
export type MobileCapsuleNavigation = 'push' | 'replace' | 'none';

/**
 * 胶囊导航方式：
 * - Home → 模块：push（详情逐级回退的基础）；
 * - 模块 → 模块：replace（不堆历史，模块根回 Home）；
 * - 同一路由重复点击：none（不重复压栈）。
 */
export function resolveMobileCapsuleNavigation(
  currentPath: string,
  targetRoute: string,
): MobileCapsuleNavigation {
  const current = barePath(currentPath);
  const target = barePath(targetRoute);
  if (current === target) return 'none';
  return isMobileBusinessRoot(current) ? 'push' : 'replace';
}
