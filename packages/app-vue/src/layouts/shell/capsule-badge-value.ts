/**
 * 胶囊计数的唯一口径（桌面窗格胶囊与窄屏业务胶囊共用）。
 *
 * `badgeSource` 是 di/navigation.ts 注册的语义标记；这里把它解析成真实计数。
 * 数量本身来自各模块已有的数据源（`useCapsuleBadgeCounts`）与通知的
 * `useNotificationAttentionQuery`——窄屏不另造一套统计口径，只复用同一份解析。
 *
 * 独立成文件是为了让纯解析逻辑可以被单独引用与单测，不必连带加载各模块的
 * 组合式函数。
 */

/** 胶囊计数的数据源快照。 */
export interface CapsuleBadgeSources {
  goal: number;
  task: number;
  routine: number;
  schedule: number;
  knowledge: number;
  notification: number;
}

/**
 * 解析语义标记对应的计数；未知标记返回 null（胶囊不显示数字）。
 */
export function resolveCapsuleBadgeValue(
  source: string | undefined,
  counts: CapsuleBadgeSources,
): number | null {
  switch (source) {
    case 'notification.attention':
      return counts.notification;
    case 'goal.active':
      return counts.goal;
    case 'task.incomplete':
      return counts.task;
    case 'routine.pending':
      return counts.routine;
    case 'schedule.today':
      return counts.schedule;
    case 'note.pendingChanges':
      return counts.knowledge;
    default:
      return null;
  }
}
