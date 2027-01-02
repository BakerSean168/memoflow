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

// ── 桌面顶部胶囊的分组口径（与 useShellNavigation 的 placement 同源） ──
// 桌面顶栏把「日程 / 通知」单列为 utility 组，其余在 primary 组；移动端顶部统计行
// 复用同一分组，在知识（note）与日程（schedule）之间加分隔，不另立规则。
export const SHELL_UTILITY_CAPSULE_IDS: readonly string[] = ['schedule', 'notification'];

/**
 * 该胶囊是否属于桌面顶栏的 utility 组（日程 / 通知）。
 * 插件入口与未知 id 视为 primary；宿主覆写胶囊清单时仍按 id 归组。
 */
export function isShellUtilityCapsule(id: string): boolean {
  return SHELL_UTILITY_CAPSULE_IDS.includes(id);
}

/**
 * 移动端顶部统计行里某个胶囊在「知识 → 日程」之间的分隔线之后，即该行
 * 第一颗 utility 胶囊（`showDivider` 表示在当前胶囊之前画分隔）。
 * 分组按已渲染的条目列表顺序判定：若两个组都为空返回 false；若只渲染了
 * 一组（例如宿主覆写了清单），首颗条目之前不画分隔。插件入口排在最后，
 * 若组内没有 utility 胶囊则分隔画在第一颗插件入口之前。
 */
export function resolveMobileCapsuleDivider(entries: readonly Pick<MobileCapsuleEntry, 'id'>[]): {
  beforeId: string | null;
} {
  const firstUtility = entries.find((entry) => isShellUtilityCapsule(entry.id));
  if (firstUtility) return { beforeId: firstUtility.id };
  return { beforeId: null };
}

/**
 * 移动端顶部统计行的徽标：
 * - 口径与桌面 `CapsuleCountBadge` 完全同源（`resolveCapsuleBadgeValue`）；
 * - 显示形态与桌面一致：0 保留弱化、>99 显示 99+、未知显示短横线；
 * - 档位色阈值与桌面一致：0 弱化 / 1–3 success / 4–6 primary / 7–9 warning / ≥10 destructive。
 * 桌面没有「短横线」形态（未知计数不显示徽标），移动端统计行保留槽位，所以补一个 unknown 标记。
 */
export interface MobileCapsuleBadgeView {
  /** 徽标文本（0 / 数字 / 99+ / —）。 */
  text: string;
  /** 计数未知：显示短横线，弱化。 */
  unknown: boolean;
  /** 计数为 0：弱化保留。 */
  zero: boolean;
  /** 计数超过两位：显示 99+。 */
  overflow: boolean;
  /** 档位色（tailwind text-* 类名），与桌面 CapsuleCountBadge 同档位。 */
  toneClass: string;
}

/** 桌面 CapsuleCountBadge 的数字档位（单一口径；tests 锁定档位边界）。 */
export function capsuleBadgeToneClass(count: number): string {
  if (count === 0) return 'text-muted-foreground';
  if (count >= 10) return 'text-destructive';
  if (count >= 7) return 'text-warning';
  if (count >= 4) return 'text-primary';
  return 'text-success';
}

/** 把桌面口径的计数解析成移动端徽标视图。 */
export function resolveMobileCapsuleBadge(count: number | null): MobileCapsuleBadgeView {
  const countView = formatMobileCapsuleCount(count);
  return {
    text: countView.text,
    unknown: countView.unknown,
    zero: countView.zero,
    overflow: countView.overflow,
    toneClass: countView.unknown ? 'text-muted-foreground' : capsuleBadgeToneClass(count as number),
  };
}
