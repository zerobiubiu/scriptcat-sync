/**
 * scriptcat-sync 日志模块
 *
 * 提供结构化日志:时间戳 + 级别 + 来源标签 + 消息 + 可选结构化字段。
 *
 * 输出示例:
 *   2026-07-03 12:34:56.789 [INFO ] [sync] 已广播 foo.user.js → 2 个客户端 [#1, #2] {"file":"C:\\...","mtime":"...","size":128,"readMs":0.4,"targets":[{"id":1,"addr":"127.0.0.1:54321"}]}
 *
 * 设计要点:
 *  - 纯文本输出,不使用 ANSI 颜色:Zed task 终端、重定向到日志文件都能正常显示
 *  - DEBUG 级别仅在 verbose 模式(-v)下输出
 *  - 结构化字段以 JSON 追加在行尾,便于 grep / jq / 日志采集器解析
 *  - 时间戳取本地时间(脚本同步是本地交互场景,本地时区更直观),毫秒精度
 *  - WARN → stderr,ERROR → stderr,其余 → stdout,符合 Unix 惯例
 */

// ─────────────────────────────────────────────────────────────────────────────
// 日志级别
// ─────────────────────────────────────────────────────────────────────────────

/** 日志级别枚举,顺序即优先级 */
export enum LogLevel {
  DEBUG = "DEBUG",
  INFO = "INFO",
  WARN = "WARN",
  ERROR = "ERROR",
}

/** 级别优先级数值,数值越大优先级越高 */
const LEVEL_ORDER: Record<LogLevel, number> = {
  [LogLevel.DEBUG]: 10,
  [LogLevel.INFO]: 20,
  [LogLevel.WARN]: 30,
  [LogLevel.ERROR]: 40,
};

/** 结构化字段类型:任意可 JSON 序列化的键值对 */
export interface LogFields {
  [key: string]: unknown;
}

// ─────────────────────────────────────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 静态日志器
 *
 * 全局单例(守护进程内单进程),通过静态方法调用:
 *   Logger.info("sync", "已广播", { file, size })
 *
 * 静态属性 `verbose` 控制是否输出 DEBUG 级别日志,由 CLI -v 设置。
 */
export class Logger {
  /** 是否输出 DEBUG 级别日志(对应 CLI -v / --verbose) */
  static verbose = false;

  /**
   * 格式化时间戳为 `YYYY-MM-DD HH:mm:ss.SSS`
   *
   * @param d - 日期对象,默认当前时间
   * @returns 固定格式的本地时间字符串
   */
  private static formatTimestamp(d = new Date()): string {
    const pad = (n: number, l = 2) => n.toString().padStart(l, "0");
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
      `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.` +
      `${pad(d.getMilliseconds(), 3)}`
    );
  }

  /**
   * 将级别对齐为 5 字符宽,保证日志列对齐
   *
   * @param level - 日志级别
   * @returns 右侧补空格后的级别字符串
   */
  private static formatLevel(level: LogLevel): string {
    return level.padEnd(5, " ");
  }

  /**
   * 将结构化字段序列化为 JSON 字符串
   * 失败时回退为空字符串,绝不抛错(日志不应阻塞主流程)
   *
   * @param fields - 待序列化的字段对象
   * @returns 形如 ` {"k":v}` 的字符串,无字段时返回空串
   */
  private static formatFields(fields?: LogFields): string {
    if (!fields) return "";
    const keys = Object.keys(fields);
    if (keys.length === 0) return "";
    try {
      return " " + JSON.stringify(fields);
    } catch {
      // 字段含不可序列化值(如循环引用),降级为键名列表
      return ` {"_fields":${JSON.stringify(keys)}}`;
    }
  }

  /**
   * 实际输出逻辑
   *
   * - DEBUG 级别在非 verbose 模式下被静默丢弃
   * - WARN/ERROR 走 stderr,INFO/DEBUG 走 stdout
   *
   * @param level   日志级别
   * @param tag     来源标签(如 sync / ws / watch / main)
   * @param msg     人类可读消息
   * @param fields  可选结构化字段
   */
  private static emit(
    level: LogLevel,
    tag: string,
    msg: string,
    fields?: LogFields
  ): void {
    // DEBUG 级别受 verbose 开关控制
    if (LEVEL_ORDER[level] < LEVEL_ORDER[LogLevel.INFO] && !Logger.verbose) {
      return;
    }
    const ts = Logger.formatTimestamp();
    const line =
      `${ts} [${Logger.formatLevel(level)}] [${tag}] ${msg}` +
      Logger.formatFields(fields);
    // WARN/ERROR → stderr,其余 → stdout
    if (level === LogLevel.ERROR || level === LogLevel.WARN) {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  /** DEBUG 级别日志(仅 -v 时输出) */
  static debug(tag: string, msg: string, fields?: LogFields): void {
    Logger.emit(LogLevel.DEBUG, tag, msg, fields);
  }

  /** INFO 级别日志 */
  static info(tag: string, msg: string, fields?: LogFields): void {
    Logger.emit(LogLevel.INFO, tag, msg, fields);
  }

  /** WARN 级别日志(输出到 stderr) */
  static warn(tag: string, msg: string, fields?: LogFields): void {
    Logger.emit(LogLevel.WARN, tag, msg, fields);
  }

  /** ERROR 级别日志(输出到 stderr) */
  static error(tag: string, msg: string, fields?: LogFields): void {
    Logger.emit(LogLevel.ERROR, tag, msg, fields);
  }
}
