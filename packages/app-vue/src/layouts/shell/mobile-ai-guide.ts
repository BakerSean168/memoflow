/**
 * 窄屏 AI 引导页的纯逻辑（Issue #1685 切片 5）。
 *
 * 窄屏 AI Tab 的内容是一整页连接引导（不是弹窗、不是抽屉）：
 * - 未连接自己的服务器时：说明当前服务器，给出连接动作；动作复用既有登录入口，
 *   不新建独立地址输入，也不静默改服务器或账号。
 * - 已连接但 AI 能力未就绪时：展示当前服务器与准备步骤，并提供重新检查；
 *   能力未就绪就明确说出来，不展示假发送框、不制造「可以聊」的假象。
 *
 * 这里只放可单测的判定，不碰 Vue 运行时：
 * - 三态判定（空态 / 未连接态 / 已连接态）只投影真实来源，读不到就不虚构；
 * - 连接动作的目标是既有登录入口 `/auth`，并带回本页地址。
 */
import { MOBILE_SECTION_QUERY_KEY } from './shell-fork';

/**
 * 窄屏 AI 引导页的三种连接状态。
 *
 * - `empty`：没有任何可确认的服务器来源（空态）；
 * - `unconnected`：知道当前服务器，但没有服务器会话（未连接态）；
 * - `connected`：已有服务器会话（已连接态）。
 */
export type MobileAiConnectionState = 'empty' | 'unconnected' | 'connected';

export interface MobileAiConnectionInput {
  /** 当前服务器地址（真实来源；不可确认时为 null）。 */
  readonly serverAddress: string | null;
  /** 是否已有服务器会话（既有账号/认证状态来源）。 */
  readonly hasSession: boolean;
}

/**
 * 三态判定。
 *
 * - 有会话 → 已连接（AI 能力是否就绪是另一件事，不在这里误报）；
 * - 无会话但知道服务器 → 未连接；
 * - 无会话且服务器不可确认 → 空态（页面不虚构地址）。
 */
export function resolveMobileAiConnectionState(
  input: MobileAiConnectionInput,
): MobileAiConnectionState {
  if (input.hasSession) return 'connected';
  return input.serverAddress ? 'unconnected' : 'empty';
}

/** AI 段的回跳地址（页内地址不可信时的兜底）。 */
const AI_SECTION_FALLBACK_PATH = `/?${MOBILE_SECTION_QUERY_KEY}=ai`;

/**
 * 只接受站内相对路径：外站地址与协议相对地址一律回落到 AI 段，
 * 避免登录入口被带去站外。
 */
function normalizeReturnPath(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed.startsWith('/')) return AI_SECTION_FALLBACK_PATH;
  if (trimmed.startsWith('//')) return AI_SECTION_FALLBACK_PATH;
  return trimmed;
}

/**
 * 连接动作的目标：既有登录入口 + 回跳地址。
 *
 * 浏览器页登录当前站点（`/auth` 由宿主 AuthApp 承接），打包壳的服务器选择
 * 复用同一入口；这里只负责把用户带回 AI 段，不新建第二套登录流程。
 */
export function resolveMobileAiLoginTarget(currentFullPath: string): {
  path: string;
  query: Record<string, string>;
} {
  return {
    path: '/auth',
    query: { redirect: normalizeReturnPath(currentFullPath) },
  };
}
