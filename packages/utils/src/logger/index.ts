/**
 * 跨平台日志系统
 * 支持 Node.js (API/Desktop) 和浏览器 (Web)
 *
 * Issue #1677 Phase 2c: the environment-agnostic `ILogger` contract and the
 * browser-safe `Logger` / `ConsoleTransport` / `LoggerFactory` live in
 * `@memoflow/shared-primitives/logger`. This infra entry keeps the Node runtime
 * imports (`@memoflow/utils/logger`) stable and adds the Node-only `HttpTransport`
 * (`WinstonLogger` stays at `@memoflow/utils/winston`).
 */

// 核心类型 / 纯实现：真身在 @memoflow/shared-primitives/logger
export {
  LogLevel,
  Logger,
  LoggerFactory,
  createLogger,
  ConsoleTransport,
  type ILogger,
  type LogEntry,
  type LogLevelString,
  type LogMetadata,
  type LogTransport,
  type LoggerConfig,
  type LoggerProvider,
  type ConsoleTransportOptions,
} from '@memoflow/shared-primitives/logger';

// Node/server 专属传输器留在此处
export { HttpTransport } from './transports/http-transport';

// 便捷导出
export { createLogger as default } from '@memoflow/shared-primitives/logger';
