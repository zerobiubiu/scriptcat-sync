<!--
文档类型:🔧开发指导
文档状态:✅已执行
-->

# 01 - 设计方案与架构

## 1. 背景与动机

原 `scriptcat-vscode` 扩展在 VSCode 中提供"保存即同步"能力:文件保存 → WebSocket 广播 → ScriptCat 浏览器扩展更新脚本。用户迁移到 Zed 后发现该能力不可用,且不能无损转换(详见 `scriptcat-vscode` 仓库的分析)。

根本原因:Zed 扩展运行在 WebAssembly 沙箱中,无法:
- 监听 TCP 端口(WebSocket 服务端不可行)
- 做递归文件系统监听(无 `FileSystemWatcher` 等价 API)
- 在文件保存时触发钩子(Zed `hooks` 仅支持 `create_worktree`)

## 2. 方案选型

| 候选方案 | 可行性 | 评价 |
|---|---|---|
| 用 Zed 扩展实现 | ❌ | 沙箱限制,根本不可行 |
| Zed task + 外部 CLI | ⚠️ | 无 save hook,只能手动触发 |
| **独立守护进程** | ✅ | 自监听文件 + WebSocket,跨编辑器 |

选定**独立守护进程**:把同步主体从编辑器扩展中剥离,作为独立常驻进程运行。这反而比原 VSCode 架构更干净——原插件那套"主窗口/从窗口/文件锁/端口文件"机制完全是为了应对"每个 VSCode 窗口都跑一份扩展"才发明的,单进程下毫无必要。

## 3. 架构

```
┌─────────────┐    保存    ┌──────────────┐
│  Zed / 任意  │ ────────▶ │  本地文件系统  │
│   编辑器     │            │  *.user.js   │
└─────────────┘            └──────┬───────┘
                                  │ mtime 轮询(statSync)
                                  ▼
                         ┌────────────────┐
                         │ scriptcat-sync │
                         │   守护进程      │
                         └────────┬───────┘
                                  │ WebSocket 8642
                                  ▼
                         ┌────────────────┐
                         │  ScriptCat     │
                         │  浏览器扩展     │
                         └────────────────┘
```

## 4. 代码复用映射

从 `scriptcat-vscode` 仓库复制并改造:

| 原文件 | 复用部分 | 改造 |
|---|---|---|
| `src/globalWebSocketManager.ts` | `WebSocketServer` 启动、`connection` 事件、`hello` 握手、心跳 ping、`broadcast`、`isPortInUse` | 删除:锁文件、端口文件、跨窗口文件监听、主从窗口逻辑 |
| `src/sync.ts` | `onChange` 的消息格式 `{action:"onchange", data:{script, uri}}` | 删除:`sendMessageViaFile` 文件通信、`workspaceState`、`showInformationMessage` |

## 5. 消息协议(与原扩展完全兼容)

```jsonc
// 客户端连接后服务端立即发送
{ "action": "hello" }

// 文件变更时广播
{
  "action": "onchange",
  "data": {
    "script": "// 文件完整内容...",
    "uri": "file:///C:/path/to/script.user.js"
  }
}
```

URI 格式 `file:///` + 正斜杠绝对路径,与原 VSCode `Uri.toString()` 对齐。

## 6. 技术栈

- **运行时**:Bun(单二进制编译,无需用户装 Node)
- **WebSocket**:`ws`(与原扩展同包)
- **文件监听**:自实现 mtime 轮询(替代 VSCode FileSystemWatcher;chokidar 在 Bun+Windows 下事件丢失,改用朴素轮询)
- **语言**:TypeScript(Bun 原生支持)

## 7. CLI 设计

```
scriptcat-sync <dir>                 # 目录模式,递归 **/*.user.js
scriptcat-sync -f <file.user.js>     # 单文件模式
scriptcat-sync --port 9000           # 自定义端口
scriptcat-sync -v                    # 详细日志
scriptcat-sync -h                    # 帮助
```

默认端口 `8642`,与原扩展一致,ScriptCat 端零配置。

## 8. 单实例保护

启动前用 `net.createServer` 探测端口占用:
- 被占用 → 报错退出(避免多实例抢端口)
- 不再写端口文件 / 锁文件(单进程无需)

如需多实例,用 `--port` 指定不同端口。
