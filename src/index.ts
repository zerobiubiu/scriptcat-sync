#!/usr/bin/env bun
/**
 * scriptcat-sync - ScriptCat 脚本同步守护进程
 *
 * 用途:监听本地 .user.js 文件变更,通过 WebSocket(默认端口 8642)
 *      广播给 ScriptCat / Tampermonkey 浏览器扩展,实现"保存即同步"。
 *
 * 架构:独立常驻进程,不依赖任何编辑器。原 VSCode 扩展的跨窗口
 *      文件锁/端口文件机制已删除(单进程无需)。
 *
 * 复用来源:src/globalWebSocketManager.ts(Ws 服务)、src/sync.ts(广播)
 *           来自 scriptcat-vscode 仓库。
 *
 * 文件监听:自实现 mtime 轮询(setInterval + statSync)。
 *           原因:chokidar 在 Bun + Windows 组合下事件丢失,
 *           原生 fs.watch 同样不稳定。mtime 轮询虽然朴素,
 *           但跨平台可靠,且对脚本开发场景(~几十个文件)开销可忽略。
 */

import * as fs from "fs";
import * as path from "path";
import * as net from "net";
import { Logger } from "./logger";

/** ServerWebSocket.readyState 的 OPEN 值(与标准 WebSocket 一致:1=OPEN) */
const WS_OPEN = 1;

// ─────────────────────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────────────────────

/** WebSocket 监听端口,与原 VSCode 扩展保持一致,ScriptCat 端无需改配置 */
const DEFAULT_PORT = 8642;

/** 默认监听的脚本 glob 模式(对应原 autoTarget 模式) */
const DEFAULT_GLOB = "**/*.user.js";

/** 文件 mtime 轮询间隔(毫秒) */
const POLL_INTERVAL_MS = 500;

// ─────────────────────────────────────────────────────────────────────────────
// CLI 选项
// ─────────────────────────────────────────────────────────────────────────────

interface CliOptions {
    /** 监听目标:目录或单个文件 */
    target: string;
    /** 是否单文件模式(对应原 scriptcat.target) */
    isFile: boolean;
    /** 监听端口 */
    port: number;
    /** 是否开启详细日志 */
    verbose: boolean;
}

/**
 * 解析命令行参数
 *
 * 用法:
 *   scriptcat-sync <dir>              监听目录下所有 *.user.js
 *   scriptcat-sync -f <file>          监听单个文件
 *   scriptcat-sync --port 9000        指定端口
 *   scriptcat-sync -h | --help        显示帮助
 *
 * @param argv - process.argv.slice(2) 后的参数数组
 * @returns 解析后的配置选项
 */
function parseArgs(argv: string[]): CliOptions {
    const opts: CliOptions = {
        target: "",
        isFile: false,
        port: DEFAULT_PORT,
        verbose: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        switch (arg) {
            case "-h":
            case "--help":
                printHelp();
                process.exit(0);
                break;
            case "-f":
            case "--file":
                opts.isFile = true;
                opts.target = argv[++i];
                break;
            case "--port":
                opts.port = parseInt(argv[++i], 10);
                if (isNaN(opts.port)) {
                    console.error("错误: --port 需要一个有效端口号");
                    process.exit(1);
                }
                break;
            case "-v":
            case "--verbose":
                opts.verbose = true;
                break;
            default:
                if (arg.startsWith("-")) {
                    console.error(`错误: 未知参数 ${arg}`);
                    printHelp();
                    process.exit(1);
                }
                opts.target = arg;
                break;
        }
    }

    if (!opts.target) {
        console.error("错误: 缺少目标路径");
        printHelp();
        process.exit(1);
    }

    // 校验路径存在
    if (!fs.existsSync(opts.target)) {
        console.error(`错误: 路径不存在: ${opts.target}`);
        process.exit(1);
    }

    // 若未指定 -f,自动判断:目标是文件则单文件模式
    if (!opts.isFile) {
        const stat = fs.statSync(opts.target);
        opts.isFile = stat.isFile();
    }

    return opts;
}

/** 打印帮助信息 */
function printHelp(): void {
    console.log(`
scriptcat-sync - ScriptCat 脚本同步守护进程

用法:
  scriptcat-sync <dir>                 监听目录下所有 *.user.js(递归)
  scriptcat-sync -f <file.user.js>     监听单个文件
  scriptcat-sync . --port 9000         指定端口(默认 8642)

选项:
  -f, --file <path>    单文件模式(对应原 scriptcat.target)
  --port <port>        WebSocket 端口,默认 8642
  -v, --verbose        详细日志(输出 DEBUG 级别,含广播字节数等)
  -h, --help           显示本帮助

示例:
  scriptcat-sync ~/userscripts
  scriptcat-sync -f ~/userscripts/foo.user.js
  scriptcat-sync . --verbose
`);
}

// ─────────────────────────────────────────────────────────────────────────────
// mtime 轮询文件监听器
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 基于 mtime 轮询的文件监听器
 *
 * 为什么不用 chokidar:在 Bun + Windows 组合下 chokidar 事件丢失严重,
 * 原生 fs.watch 同样不稳定。mtime 轮询虽朴素,但跨平台 100% 可靠,
 * 对脚本开发场景(几十个文件)开销可忽略。
 *
 * 工作原理:
 *  - 启动时扫描所有目标文件,记录 mtime(不触发回调)
 *  - 每 POLL_INTERVAL_MS 毫秒重新扫描,mtime 变化则触发 onChange
 *  - 支持单文件模式和目录递归模式
 */
class PollingWatcher {
    private timer: ReturnType<typeof setInterval> | null = null;
    private readonly mtimes = new Map<string, number>();
    private readonly target: string;
    private readonly isFile: boolean;
    private readonly intervalMs: number;
    private readonly onChange: (filePath: string) => void;

    /**
     * @param target   监听目标(目录或文件的绝对路径)
     * @param isFile   是否单文件模式
     * @param intervalMs 轮询间隔(毫秒)
     * @param onChange 文件变更回调(参数为变更文件的绝对路径)
     */
    constructor(
        target: string,
        isFile: boolean,
        intervalMs: number,
        onChange: (filePath: string) => void,
    ) {
        this.target = target;
        this.isFile = isFile;
        this.intervalMs = intervalMs;
        this.onChange = onChange;
    }

    /**
     * 启动轮询
     * 首次扫描记录基线 mtime,不触发回调
     */
    start(): void {
        this.scan(true);
        this.timer = setInterval(() => this.scan(false), this.intervalMs);
        if (this.timer && typeof this.timer.unref === "function") {
            this.timer.unref();
        }
    }

    /**
     * 停止轮询,清理计时器
     */
    async close(): Promise<void> {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.mtimes.clear();
    }

    /**
     * 执行一次扫描
     *
     * @param initial true 表示首次扫描(仅记录基线,不触发回调)
     */
    private scan(initial: boolean): void {
        const files = this.isFile
            ? [this.target]
            : this.findUserScripts(this.target);
        const seen = new Set<string>();

        for (const file of files) {
            seen.add(file);
            try {
                const stat = fs.statSync(file);
                const mtime = stat.mtimeMs;
                const prev = this.mtimes.get(file);
                if (prev !== mtime) {
                    this.mtimes.set(file, mtime);
                    if (!initial) {
                        this.onChange(file);
                    }
                }
            } catch {
                // 文件可能被删除或暂时不可访问,从基线移除
                this.mtimes.delete(file);
            }
        }

        if (!initial) {
            // 检测删除:之前在基线里、这次没看到的文件
            for (const [file] of this.mtimes) {
                if (!seen.has(file)) {
                    this.mtimes.delete(file);
                }
            }
        }
    }

    /**
     * 递归扫描目录下所有 .user.js 文件
     *
     * @param dir 待扫描的目录绝对路径
     * @returns 所有 .user.js 文件的绝对路径数组
     */
    private findUserScripts(dir: string): string[] {
        const results: string[] = [];
        const walk = (d: string): void => {
            let entries: fs.Dirent[];
            try {
                entries = fs.readdirSync(d, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                // 跳过 node_modules 等常见大目录,避免无谓扫描
                if (entry.isDirectory() && entry.name === "node_modules") {
                    continue;
                }
                const full = path.join(d, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else if (entry.isFile() && entry.name.endsWith(".user.js")) {
                    results.push(full);
                }
            }
        };
        walk(dir);
        return results;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 同步守护进程
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 同步守护进程
 *
 * 职责:
 *  1. 启动 WebSocket 服务端(端口默认 8642),供 ScriptCat 连接
 *  2. 用 mtime 轮询监听目标目录/文件
 *  3. 文件变更时读取内容,广播 { action: "onchange", data: { script, uri } }
 *
 * 设计要点:
 *  - 单实例:启动前探测端口占用,已占用则退出(避免多实例)
 *  - 跨编辑器:不依赖任何 IDE,任何编辑器保存都能触发
 *  - URI 格式:file:/// + 绝对路径(正斜杠),与原 VSCode 扩展一致
 *  - 文件监听:自实现 mtime 轮询,规避 chokidar/fs.watch 在 Bun+Windows 下不稳定
 */
class SyncDaemon {
    /** Bun.serve 返回的服务实例(含 WebSocket 服务端),泛型参数为 ws.data 的类型 */
    private server: Bun.Server<{ id: number }> | null = null;
    private watcher: PollingWatcher | null = null;
    private readonly opts: CliOptions;
    /** 客户端 ID 自增计数器,用于给每个连接分配稳定标识 #1 #2 ... */
    private clientSeq = 0;
    /** ServerWebSocket → 客户端标识(ID + 远端地址)映射,用于在广播/断开日志中关联同一客户端 */
    private readonly clientInfo = new Map<
        Bun.ServerWebSocket<{ id: number }>,
        { id: number; addr: string }
    >();

    constructor(opts: CliOptions) {
        this.opts = opts;
    }

    /** 启动守护进程 */
    async start(): Promise<void> {
        await this.startWebSocket();
        this.startWatcher();
        this.installSignalHandlers();
        Logger.info(
            "main",
            `已启动 | 端口 ${this.opts.port} | 目标 ${this.opts.target}`,
            {
                mode: this.opts.isFile ? "file" : "dir",
                target: path.resolve(this.opts.target),
                port: this.opts.port,
                verbose: Logger.verbose,
                pollMs: POLL_INTERVAL_MS,
            },
        );
    }

    /** 停止并清理资源 */
    async stop(): Promise<void> {
        const clientCount = this.clientInfo.size;
        if (this.watcher) {
            await this.watcher.close();
            this.watcher = null;
        }
        if (this.server) {
            // stop(true) 关闭服务并主动断开所有现有 WebSocket 连接
            this.server.stop(true);
            this.server = null;
        }
        this.clientInfo.clear();
        Logger.info("main", "已停止", { remainingClients: clientCount });
    }

    // ── WebSocket 服务 ────────────────────────────────────────────────────────

    /**
     * 启动 WebSocket 服务端
     *
     * 复用自原 globalWebSocketManager.ts,删除了跨窗口文件锁逻辑:
     *  - 端口探测仅用于单实例保护,不再写端口文件
     *  - 不再有"主窗口/从窗口"之分
     */
    private async startWebSocket(): Promise<void> {
        // 单实例保护:端口已占用则退出
        if (await this.isPortInUse(this.opts.port)) {
            Logger.error("ws", `端口 ${this.opts.port} 已被占用`, {
                hint: "可能已有 scriptcat-sync 实例运行,或被其他程序占用",
            });
            process.exit(1);
        }

        // 用 Bun.serve 启动 WebSocket 服务端(Bun 原生,无需 ws 包)
        // 心跳由 Bun 内置 sendPings(默认开启)自动维持,无需手动 ping
        // 客户端 ID 在 fetch(upgrade) 时分配,通过 ws.data 传递到 open 回调
        this.server = Bun.serve({
            port: this.opts.port,
            fetch: (req, server) => {
                this.clientSeq += 1;
                const ok = server.upgrade(req, {
                    data: { id: this.clientSeq },
                });
                if (!ok) {
                    return new Response("WebSocket upgrade failed", {
                        status: 400,
                    });
                }
                return; // 升级成功,不返回 Response
            },
            websocket: {
                // 声明 ws.data 类型,在所有 handler 中复用
                data: {} as { id: number },
                // idleTimeout 比 ScriptCat 扩展的保活需求留足余量(秒)
                idleTimeout: 240,
                open: (ws) => {
                    const id = ws.data.id;
                    const addr = ws.remoteAddress || "未知";
                    this.clientInfo.set(ws, { id, addr });
                    // ScriptCat 连接后发送 hello,与原实现保持一致
                    ws.send(JSON.stringify({ action: "hello" }));
                    Logger.info("ws", `客户端 #${id} 连接`, {
                        client: `#${id}`,
                        addr,
                        total: this.clientInfo.size,
                    });
                },
                close: (ws) => {
                    const info = this.clientInfo.get(ws);
                    this.clientInfo.delete(ws);
                    Logger.info("ws", `客户端 #${info?.id ?? "?"} 断开`, {
                        client: info ? `#${info.id}` : "?",
                        addr: info?.addr ?? "未知",
                        remaining: this.clientInfo.size,
                    });
                },
                message: (ws, message) => {
                    // ScriptCat 扩展通常不发消息,收到时仅 debug 记录,便于排查
                    const info = this.clientInfo.get(ws);
                    const size =
                        typeof message === "string"
                            ? message.length
                            : message.byteLength;
                    Logger.debug("ws", "收到客户端消息", {
                        client: info ? `#${info.id}` : "?",
                        size,
                    });
                },
            },
        });

        Logger.info("ws", "WebSocket 服务监听中", {
            url: `ws://127.0.0.1:${this.opts.port}`,
            port: this.opts.port,
        });
    }

    // ── 文件监听 ────────────────────────────────────────────────────────────────

    /**
     * 启动文件监听
     *
     * 替换原 VSCode 的 createFileSystemWatcher 为 mtime 轮询:
     *  - 目录模式:递归监听所有 *.user.js(对应原 autoTarget)
     *  - 单文件模式:监听指定文件(对应原 scriptcat.target)
     *
     * 轮询间隔 500ms,兼顾响应性与开销
     */
    private startWatcher(): void {
        const target = path.resolve(this.opts.target);
        this.watcher = new PollingWatcher(
            target,
            this.opts.isFile,
            POLL_INTERVAL_MS,
            (file) => this.onChange(file),
        );
        this.watcher.start();
        Logger.info(
            "watch",
            `监听${this.opts.isFile ? "文件" : "目录"}(轮询 ${POLL_INTERVAL_MS}ms)`,
            {
                mode: this.opts.isFile ? "file" : "dir",
                target,
                ...(this.opts.isFile ? {} : { glob: DEFAULT_GLOB }),
            },
        );
    }

    // ── 变更处理与广播 ──────────────────────────────────────────────────────────

    /**
     * 文件变更处理:读取内容并广播
     *
     * 消息格式与原 sync.ts.onChange 完全一致:
     *   { action: "onchange", data: { script: <文件内容>, uri: <file:///> } }
     *
     * @param fullPath 变更文件的绝对路径
     */
    private onChange(fullPath: string): void {
        // 单文件模式下 fullPath 可能不是 .user.js,但仍要同步(用户明确指定)
        if (!this.opts.isFile && !fullPath.endsWith(".user.js")) {
            return;
        }

        const startedAt = performance.now();
        try {
            const stat = fs.statSync(fullPath);
            const code = fs.readFileSync(fullPath, "utf8");
            const uri = this.toFileUri(fullPath);
            const message = {
                action: "onchange" as const,
                data: { script: code, uri },
            };
            const targets = this.collectClientTargets();
            this.broadcast(message);
            const readMs = +(performance.now() - startedAt).toFixed(3);

            if (targets.length === 0) {
                // 无客户端:变更检测到了但没有接收方,降级为 WARN 提示用户
                Logger.warn(
                    "sync",
                    `变更未送达:${path.basename(fullPath)} (无客户端连接)`,
                    {
                        file: fullPath,
                        uri,
                        mtime: new Date(stat.mtimeMs).toISOString(),
                        size: stat.size,
                        readMs,
                    },
                );
            } else {
                Logger.info(
                    "sync",
                    `已广播 ${path.basename(fullPath)} → ${targets.length} 个客户端 [${targets
                        .map((t) => `#${t.id}`)
                        .join(", ")}]`,
                    {
                        file: fullPath,
                        uri,
                        mtime: new Date(stat.mtimeMs).toISOString(),
                        size: stat.size,
                        readMs,
                        targets,
                    },
                );
            }
        } catch (err: any) {
            Logger.error("sync", "读取/广播失败", {
                file: fullPath,
                error: err.message,
            });
        }
    }

    /**
     * 收集当前所有已连接客户端的标识列表(用于广播日志的"更新目标"字段)
     *
     * @returns 客户端标识数组,每项含 id(自增序号)与 addr(IP:端口)
     */
    private collectClientTargets(): { id: number; addr: string }[] {
        const list: { id: number; addr: string }[] = [];
        for (const [ws, info] of this.clientInfo) {
            if (ws.readyState === WS_OPEN) {
                list.push({ id: info.id, addr: info.addr });
            }
        }
        return list;
    }

    /**
     * 广播消息给所有已连接的 WebSocket 客户端
     * 复用自原 globalWebSocketManager.ts.broadcast
     *
     * @param message - 任意可序列化对象
     */
    private broadcast(message: unknown): void {
        if (!this.server) return;
        const msgStr = JSON.stringify(message);
        let sent = 0;
        let skipped = 0;
        for (const [ws] of this.clientInfo) {
            if (ws.readyState === WS_OPEN) {
                ws.send(msgStr);
                sent++;
            } else {
                skipped++;
            }
        }
        Logger.debug("ws", "广播完成", { sent, skipped, bytes: msgStr.length });
    }

    // ── 工具方法 ────────────────────────────────────────────────────────────────

    /**
     * 检测端口是否被占用
     * 复用自原 globalWebSocketManager.ts.isPortInUse
     *
     * @param port - 待检测端口
     * @returns true 表示端口已被占用
     */
    private isPortInUse(port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const server = net.createServer();
            server.once("error", (err: NodeJS.ErrnoException) => {
                resolve(err.code === "EADDRINUSE");
            });
            server.once("listening", () => {
                server.close();
                resolve(false);
            });
            server.listen(port);
        });
    }

    /**
     * 把本地路径转为 file:// URI
     * 与原 VSCode 扩展的 uri.toString() 格式对齐(正斜杠)
     * 例如 C:\\Users\\a.user.js → file:///C:/Users/a.user.js
     *
     * @param p - 本地绝对路径
     * @returns file:// 形式的 URI
     */
    private toFileUri(p: string): string {
        const normalized = p.replace(/\\/g, "/");
        return "file:///" + normalized;
    }

    /**
     * 安装 SIGINT / SIGTERM 优雅退出处理
     */
    private installSignalHandlers(): void {
        const handler = async () => {
            await this.stop();
            process.exit(0);
        };
        process.on("SIGINT", handler);
        process.on("SIGTERM", handler);
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// 入口
// ─────────────────────────────────────────────────────────────────────────────

const opts = parseArgs(process.argv.slice(2));
// 将 verbose 开关注入 Logger,控制 DEBUG 级别输出
Logger.verbose = opts.verbose;
const daemon = new SyncDaemon(opts);
daemon.start().catch((err: any) => {
    Logger.error("main", "启动失败", { error: err?.message ?? String(err) });
    process.exit(1);
});
