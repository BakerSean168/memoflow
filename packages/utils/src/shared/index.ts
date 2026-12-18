/**
 * 共享工具模块
 * 提供跨平台的通用工具函数
 */

export * from './uuid';
export * from './time';
export * from './env-config';
export * from './persistence';
export * from './parse-query-value';
export * from './error-message';
export * from './reminder-time-of-day';
export * from './normalize-contribution';
export * from './guards';

// Issue #1677 Phase 2c: escapeHtml / presentation-preference moved to @memoflow/shared-primitives
// (environment-agnostic pure helpers; real home is the layer:shared package).
