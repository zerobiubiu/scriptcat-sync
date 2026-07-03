# scriptcat-sync

> ScriptCat / Tampermonkey 脚本同步守护进程 —— 在任何编辑器里保存 `.user.js`,实时同步到浏览器扩展,无需再为同步单独开 VSCode。

## 这是什么

一个独立常驻进程,同时做两件事:

1. 监听 `8642` 端口的 WebSocket(与原 `scriptcat-vscode` 扩展完全一致),供 ScriptCat 浏览器扩展连接;
2. 用 mtime 轮询监听本地 `*.user.js` 文件变更,文件保存时读取内容,通过 WebSocket 广播 `{action:"onchange", data:{script, uri}}` 给浏览器。

ScriptCat 端零改造,连接方式与原 VSCode 扩展完全相同。

## 为什么不是 Zed 扩展

Zed 扩展运行在 WebAssembly 沙箱中,无法监听端口、无法做文件系统监听、无保存钩子。把同步逻辑从编辑器扩展里剥离成独立进程,反而更干净:

- **跨编辑器**:Zed / Neovim / Cursor / Sublime 都能用,一次启动全程同步;
- **零侵入**:不依赖任何 IDE 的扩展宿主,不会因 IDE 重启而中断;
- **代码复用**:直接搬运原 `globalWebSocketManager.ts` / `sync.ts` 的 WebSocket 和广播逻辑。

## 快速开始

### 安装

需要 [Bun](https://bun.sh) 运行时。克隆仓库后安装依赖:

```sh
git clone <repo-url> scriptcat-sync
cd scriptcat-sync
bun install
```

也可构建为单文件 JS bundle 后侧载(见下文“构建”)。

### 运行

```sh
# 监听整个目录(递归所有 *.user.js,对应原 autoTarget)
scriptcat-sync ~/userscripts

# 监听单个文件(对应原 scriptcat.target)
scriptcat-sync -f ~/userscripts/foo.user.js

# 自定义端口
scriptcat-sync . --port 9000
```

启动后在 ScriptCat 浏览器扩展里连接 `ws://localhost:8642`(默认已配置),编辑任意 `.user.js` 并保存,脚本即刻同步到浏览器。

## Zed 集成

在项目 `.zed/tasks.json` 中添加:

```json
[
  {
    "label": "scriptcat-sync",
    "command": "scriptcat-sync .",
    "use_new_terminal": false,
    "reveal": "no_focus",
    "hide": "never"
  }
]
```

`task: spawn` → 选 `scriptcat-sync` 即可后台启动,之后正常编辑保存即可同步。

## 构建

```sh
bun run build
```

生成 `dist/index.js`(单文件 JS bundle,约 12 KB,**零外部依赖** — WebSocket 服务用 Bun 内置 `Bun.serve`)。目标机器只需装 Bun:

```sh
# 复制 dist/index.js 到目标机器后
bun run dist/index.js ~/userscripts
```

或直接随仓库用源码运行:`bun run src/index.ts ~/userscripts`(Bun 原生跑 TS,无需构建)。

## 与原 VSCode 扩展的差异

| 功能 | VSCode 扩展 | 本守护进程 |
|---|---|---|
| WebSocket 服务 | ✅ | ✅ 完全保留 |
| 文件监听 → 广播 | ✅ | ✅ 用 mtime 轮询替代(chokidar 在 Bun+Win 下不稳定) |
| 跨窗口单例(文件锁/端口文件) | ✅ | ❌ 删除(单进程无需) |
| `scriptcat.target` / `autoTarget` 命令 | ✅ | 🔄 改为 `-f` / 默认目录参数 |
| 语义高亮 / 诊断 / snippets | ✅ | ❌ 不提供(编辑器侧能力) |
| 国际化 | ✅ | ❌ 仅中文 |

## 文档

- [docs/README.md](docs/README.md) - 文档清单与阅读顺序
- [docs/01-design.md](docs/01-design.md) - 设计方案与架构
- [docs/02-usage.md](docs/02-usage.md) - 使用手册
- [docs/04-logging.md](docs/04-logging.md) - 日志增强
- [docs/05-build-mod.md](docs/05-build-mod.md) - 打包模式变更(exe → JS bundle)

## License

MIT
