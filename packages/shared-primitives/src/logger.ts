/// <reference lib="dom" />

/**
 * Environment-agnostic logger contract and browser-safe console logger
 * (Issue #1677 Phase 2c).
 *
 * Moved here from `@memoflow/utils/logger` so the `layer:shared` layer owns the
 * pure `ILogger` contract plus the environment-neutral `Logger` /
 * `ConsoleTransport` / `LoggerFactory` implementation. The Node/Winston
 * infrastructure (`WinstonLogger`, file/HTTP transports, provider registration)
 * stays in `@memoflow/utils` (`layer:infra`).
 *
 * 日志系统类型定义 — 跨平台（Node.js + Browser）。
 */

/**
 * 日志级别枚举
 */
export enum LogLevel {
  ERROR = 0,
  WARN = 1,
  INFO = 2,
  HTTP = 3,
  DEBUG = 4,
}

/**
 * 日志级别字符串
 */
export type LogLevelString = 'error' | 'warn' | 'info' | 'http' | 'debug';

/**
 * 日志元数据
 */
export interface LogMetadata {
  [key: string]: unknown;
}

/**
 * 日志条目
 */
export interface LogEntry {
  /** 时间戳 */
  timestamp: string;
  /** 日志级别 */
  level: LogLevelString;
  /** 日志消息 */
  message: string;
  /** 上下文（模块名） */
  context?: string;
  /** 元数据 */
  metadata?: LogMetadata;
  /** 错误对象 */
  error?: {
    message: string;
    stack?: string;
    [key: string]: unknown;
  };
}

/**
 * 日志传输器接口
 * 定义如何输出日志（控制台、文件、远程服务等）
 */
export interface LogTransport {
  /** 传输器名称 */
  name: string;
  /** 最小日志级别 */
  level: LogLevel;
  /** 记录日志 */
  log(entry: LogEntry): void | Promise<void>;
  /** 关闭传输器 */
  close?(): void | Promise<void>;
}

/**
 * 日志配置
 */
export interface LoggerConfig {
  /** 默认日志级别 */
  level?: LogLevelString;
  /** 是否在生产环境启用 */
  enableInProduction?: boolean;
  /** 传输器列表 */
  transports?: LogTransport[];
  /** 默认上下文 */
  defaultContext?: string;
}

/**
 * Logger 接口
 */
export interface ILogger {
  /** 上下文名称 */
  readonly context: string;

  /** DEBUG 级别日志 */
  debug(message: string, ...meta: unknown[]): void;

  /** INFO 级别日志 */
  info(message: string, ...meta: unknown[]): void;

  /** HTTP 级别日志 */
  http(message: string, ...meta: unknown[]): void;

  /** WARN 级别日志 */
  warn(message: string, ...meta: unknown[]): void;

  /** ERROR 级别日志 */
  error(message: string, error?: unknown, ...meta: unknown[]): void;

  /** 创建子 Logger */
  child(subContext: string): ILogger;

  /** 设置日志级别 */
  setLevel(level: LogLevelString): void;
}

/**
 * Logger 核心实现
 * 跨平台日志记录器
 */
export class Logger implements ILogger {
  readonly context: string;
  private currentLevel: LogLevel;
  private transports: LogTransport[];
  private enabled: boolean;

  constructor(context: string, config: LoggerConfig = {}) {
    this.context = context;
    this.currentLevel = this.levelStringToEnum(config.level || 'info');
    this.transports = config.transports || [];

    // 检查是否在生产环境
    const isProduction = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';

    this.enabled = !isProduction || (config.enableInProduction ?? false);
  }

  /**
   * 添加传输器
   */
  addTransport(transport: LogTransport): void {
    this.transports.push(transport);
  }

  /**
   * 设置日志级别
   */
  setLevel(level: LogLevelString): void {
    this.currentLevel = this.levelStringToEnum(level);
  }

  /**
   * DEBUG 级别日志
   */
  debug(message: string, ...meta: unknown[]): void {
    this.log('debug', message, undefined, ...meta);
  }

  /**
   * INFO 级别日志
   */
  info(message: string, ...meta: unknown[]): void {
    this.log('info', message, undefined, ...meta);
  }

  /**
   * HTTP 级别日志
   */
  http(message: string, ...meta: unknown[]): void {
    this.log('http', message, undefined, ...meta);
  }

  /**
   * WARN 级别日志
   */
  warn(message: string, ...meta: unknown[]): void {
    this.log('warn', message, undefined, ...meta);
  }

  /**
   * ERROR 级别日志
   */
  error(message: string, error?: unknown, ...meta: unknown[]): void {
    this.log('error', message, error, ...meta);
  }

  /**
   * 创建子 Logger
   */
  child(subContext: string): ILogger {
    return new Logger(`${this.context}:${subContext}`, {
      level: this.enumToLevelString(this.currentLevel),
      transports: this.transports,
      enableInProduction: this.enabled,
    });
  }

  /**
   * 核心日志方法
   */
  private log(level: LogLevelString, message: string, error?: unknown, ...meta: unknown[]): void {
    if (!this.enabled) {
      return;
    }

    const levelEnum = this.levelStringToEnum(level);

    // 检查日志级别
    if (levelEnum > this.currentLevel) {
      return;
    }

    // 构建日志条目
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      message,
      context: this.context,
    };

    // 添加元数据
    if (meta.length > 0) {
      entry.metadata = this.mergeMetadata(meta);
    }

    // 添加错误信息
    if (error) {
      if (error instanceof Error) {
        entry.error = {
          message: error.message,
          stack: error.stack,
          name: error.name,
        };
      } else {
        const isObject = typeof error === 'object' && error !== null;
        const errorObj = isObject ? (error as Record<string, unknown>) : {};
        entry.error = {
          message: isObject && 'message' in errorObj ? String(errorObj.message) : String(error),
          ...errorObj,
        };
      }
    }

    // 发送到所有传输器
    this.transports.forEach((transport) => {
      if (levelEnum <= transport.level) {
        try {
          const result = transport.log(entry);

          // 支持异步传输器
          if (result instanceof Promise) {
            result.catch((err) => {
              console.error(`[Logger] Transport "${transport.name}" failed:`, err);
            });
          }
        } catch (err) {
          console.error(`[Logger] Transport "${transport.name}" error:`, err);
        }
      }
    });
  }

  /**
   * 合并元数据
   */
  private mergeMetadata(meta: unknown[]): LogMetadata {
    if (meta.length === 1 && typeof meta[0] === 'object' && meta[0] !== null) {
      return meta[0] as LogMetadata;
    }

    return meta.reduce<LogMetadata>((acc, item, index) => {
      acc[`arg${index}`] = item;
      return acc;
    }, {});
  }

  /**
   * 字符串级别转枚举
   */
  private levelStringToEnum(level: LogLevelString): LogLevel {
    const map: Record<LogLevelString, LogLevel> = {
      error: LogLevel.ERROR,
      warn: LogLevel.WARN,
      info: LogLevel.INFO,
      http: LogLevel.HTTP,
      debug: LogLevel.DEBUG,
    };
    return map[level];
  }

  /**
   * 枚举级别转字符串
   */
  private enumToLevelString(level: LogLevel): LogLevelString {
    const map: Record<LogLevel, LogLevelString> = {
      [LogLevel.ERROR]: 'error',
      [LogLevel.WARN]: 'warn',
      [LogLevel.INFO]: 'info',
      [LogLevel.HTTP]: 'http',
      [LogLevel.DEBUG]: 'debug',
    };
    return map[level];
  }

  /**
   * 关闭所有传输器
   */
  async close(): Promise<void> {
    await Promise.all(
      this.transports.map(async (transport) => {
        if (transport.close) {
          try {
            await transport.close();
          } catch (err) {
            console.error(`[Logger] Failed to close transport "${transport.name}":`, err);
          }
        }
      }),
    );
  }
}

// ============================================================================
// Console transport (browser-safe)
// ============================================================================

/**
 * 控制台颜色（仅 Node.js）
 */
const colors = {
  error: '\x1b[31m', // 红色
  warn: '\x1b[33m', // 黄色
  info: '\x1b[32m', // 绿色
  http: '\x1b[35m', // 紫色
  debug: '\x1b[36m', // 青色
  reset: '\x1b[0m', // 重置
};

/**
 * 浏览器控制台样式
 */
const browserStyles = {
  error: 'color: #f44336; font-weight: bold',
  warn: 'color: #ff9800; font-weight: bold',
  info: 'color: #4caf50; font-weight: bold',
  http: 'color: #9c27b0; font-weight: bold',
  debug: 'color: #2196f3; font-weight: bold',
};

export interface ConsoleTransportOptions {
  /** 最小日志级别 */
  level?: LogLevel;
  /** 是否启用颜色（仅 Node.js） */
  colorize?: boolean;
  /** 是否显示时间戳 */
  timestamp?: boolean;
}

/**
 * 控制台传输器
 * 支持 Node.js 和浏览器
 */
export class ConsoleTransport implements LogTransport {
  name = 'console';
  level: LogLevel;
  private colorize: boolean;
  private timestamp: boolean;
  private isBrowser: boolean;

  constructor(options: ConsoleTransportOptions = {}) {
    this.level = options.level ?? 4; // DEBUG
    this.colorize = options.colorize ?? true;
    this.timestamp = options.timestamp ?? true;

    // 检测运行环境
    this.isBrowser = typeof window !== 'undefined' && typeof window.document !== 'undefined';
  }

  log(entry: LogEntry): void {
    if (this.isBrowser) {
      this.logBrowser(entry);
    } else {
      this.logNode(entry);
    }
  }

  /**
   * Node.js 环境日志输出
   */
  private logNode(entry: LogEntry): void {
    const { timestamp, level, message, context, metadata, error } = entry;

    // 构建日志消息
    const parts: string[] = [];

    // 时间戳
    if (this.timestamp) {
      parts.push(timestamp);
    }

    // 级别
    const levelStr = `[${level.toUpperCase()}]`;
    if (this.colorize) {
      parts.push(`${colors[level]}${levelStr}${colors.reset}`);
    } else {
      parts.push(levelStr);
    }

    // 上下文
    if (context) {
      parts.push(`[${context}]`);
    }

    // 消息
    parts.push(message);

    // 输出主消息
    const mainMessage = parts.join(' ');
    console.log(mainMessage);

    // 输出元数据
    if (metadata && Object.keys(metadata).length > 0) {
      console.log('  Metadata:', metadata);
    }

    // 输出错误信息
    if (error) {
      console.error('  Error:', error);
    }
  }

  /**
   * 浏览器环境日志输出
   */
  private logBrowser(entry: LogEntry): void {
    const { timestamp, level, message, context, metadata, error } = entry;

    // 构建日志消息
    const parts: string[] = [];

    if (this.timestamp) {
      parts.push(timestamp);
    }

    parts.push(`[${level.toUpperCase()}]`);

    if (context) {
      parts.push(`[${context}]`);
    }

    parts.push(message);

    const mainMessage = parts.join(' ');

    // 使用浏览器控制台 API
    const consoleMethod: 'error' | 'warn' | 'debug' | 'log' =
      level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'debug' ? 'debug' : 'log';

    if (this.colorize) {
      console[consoleMethod](`%c${mainMessage}`, browserStyles[level]);
    } else {
      console[consoleMethod](mainMessage);
    }

    // 输出元数据
    if (metadata && Object.keys(metadata).length > 0) {
      console.log('  Metadata:', metadata);
    }

    // 输出错误信息
    if (error) {
      console.error('  Error:', error);
    }
  }
}

// ============================================================================
// Logger factory
// ============================================================================

/**
 * Logger 提供者类型
 */
export type LoggerProvider = (context: string, config?: Partial<LoggerConfig>) => ILogger;

/**
 * 全局配置
 */
let globalConfig: Partial<LoggerConfig> = {
  level: 'info',
  enableInProduction: false,
};

/**
 * Logger 实例缓存
 */
const loggerCache = new Map<string, ILogger>();

/**
 * 默认 Logger 提供者 (使用简单的 Console Logger)
 */
let loggerProvider: LoggerProvider = (context, config) => {
  const logger = new Logger(context, config);
  // 默认添加控制台传输器
  logger.addTransport(new ConsoleTransport());
  return logger;
};

/**
 * Logger 工厂类
 */
export class LoggerFactory {
  /**
   * 注册自定义 Logger 提供者
   * 用于在 Node.js 环境注入 WinstonLogger
   */
  static registerProvider(provider: LoggerProvider): void {
    loggerProvider = provider;
    // 清除缓存，强制重新创建
    loggerCache.clear();
  }

  /**
   * 配置全局 Logger
   */
  static configure(config: Partial<LoggerConfig>): void {
    globalConfig = {
      ...globalConfig,
      ...config,
    };

    // 清除缓存，强制重新创建
    loggerCache.clear();
  }

  /**
   * 创建 Logger 实例
   */
  static create(context: string, useCache = true): ILogger {
    if (useCache && loggerCache.has(context)) {
      return loggerCache.get(context)!;
    }

    // 使用当前的提供者创建 Logger
    const logger = loggerProvider(context, globalConfig);

    // 应用全局配置的日志级别 (再次确认，防止提供者忽略)
    if (globalConfig.level) {
      logger.setLevel(globalConfig.level);
    }

    if (useCache) {
      loggerCache.set(context, logger);
    }

    return logger;
  }

  /**
   * 获取全局配置
   */
  static getConfig(): Partial<LoggerConfig> {
    return { ...globalConfig };
  }

  /**
   * 清除所有缓存的 Logger
   */
  static clearCache(): void {
    loggerCache.clear();
  }
}

/**
 * 便捷函数：创建 Logger
 */
export function createLogger(context: string): ILogger {
  return LoggerFactory.create(context);
}
