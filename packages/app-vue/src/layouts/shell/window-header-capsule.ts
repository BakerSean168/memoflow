/**
 * Shape of one window-header capsule entry.
 *
 * Lives outside the SFC so plain `.ts` modules (for example the host plugin
 * navigation mapping) can import the type; the ambient `*.vue` shim only
 * declares a default export.
 */
import type { Component } from 'vue';

export interface WindowHeaderCapsule {
  id: string;
  label: string;
  route: string;
  icon: Component;
  placement?: 'primary' | 'utility';
  previewSize?: 'compact' | 'default' | 'wide';
  /** 未读/待办计数（如 notification unread）；null 表示不显示 badge（Phase 5 / UI-008）。 */
  badge?: number | null;
  /** 当前路由即该入口（宿主提供的插件页）；内置模块入口保持未设置。 */
  active?: boolean;
  /** 是否渲染摘要预览按钮；宿主提供的插件页只保留主入口。 */
  preview?: boolean;
  /** 壳内语义：入口打开独立业务 surface，而不是创建模块 Tab。 */
  external?: boolean;
}
