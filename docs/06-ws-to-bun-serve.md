<!--
文档类型:🔧开发指导
文档状态:✅已执行
-->

# 06 - WebSocket 实现:ws 包 → Bun.serve

## 1. 背景

### 1.1 变更前(使用 `ws` 包)

`src/index.ts` 用 `ws` 包提供 WebSocket 服务端:

```typescript
import { WebSocketServer, WebSocket } from "ws";
this.wss = new WebSocketServer({ port });
this.wss.on("connection", (ws, req) => { ... });
```

问题(详见 `05-build-mod.md` §2.3):

- `ws@8` 的 `exports` 用 ESM wrapper(`wrapper.mjs` 内部 `createRequire` 动态引入 CJS),Bun bundler 无法静态分析,整个 `ws` 被视为 **external**
- 导致 `dist/index.js` 产物不能单文件分发,目标机器必须额外 `bun install ws`
- `ws` 是运行时依赖,增加分发复杂度

### 1.2 变更动机

让 `dist/index.js` 成为**真正的零依赖单文件**:目标机器只需装 Bun,复制一个 JS 文件即可运行。Bun 内置 `Bun.serve` 原生支持 WebSocket 服务端(基于 uWebSockets,性能也更好),完全可以替代 `ws`。

## 2. 新方案(Bun.serve)

### 2.1 API 映射

| 能力 | `ws` 包 | `Bun.serve` |
|---|---|---|
| 启动服务 | `new WebSocketServer({ port })` | `Bun.serve({ port, fetch, websocket })` |
| 连接事件 | `wss.on("connection", (ws, req) => {})` | `websocket.open(ws)` + `fetch` 里 `server.upgrade(req, { data })` |
| 客户端地址 | `req.socket.remoteAddress` + `remotePort` | `ws.remoteAddress`(仅 IP,无端口) |
| 关闭事件 | `ws.on("close", ...)` | `websocket.close(ws)` |
| 消息事件 | `ws.on("message", ...)` | `websocket.message(ws, msg)` |
| 发送 | `ws.send(str)` | `ws.send(str)`(返回 number:-1 backpressure / 0 dropped / 1+ bytes) |
| 广播 | `wss.clients.forEach(c => c.send)` | 遍历自维护的 `clientInfo` Map(或用 `server.publish` pub/sub) |
| 心跳 | 手动 `setInterval` + `ws.ping()` | **无需**,Bun 内置 `sendPings: true`(默认开启)自动维持 |
| 关闭服务 | `wss.close()` | `server.stop(true)`(true 表示主动断开现有连接) |

### 2.2 客户端 ID 传递

`ws` 包在 `connection` 事件里直接拿到 `ws` 与 `req`,可就地分配 ID。

`Bun.serve` 分两层:
- `fetch(req, server)`:HTTP 层,在此调 `server.upgrade(req, { data: { id } })`,把 ID 放进 `data`
- `websocket.open(ws)`:WebSocket 层,通过 `ws.data.id` 取回 ID

这样 ID 在 upgrade 时分配,open 时使用,跨层传递。

### 2.3 心跳简化

`ws` 包需手动 `setInterval` 调 `ws.ping()` 维持长连接(原 `HEARTBEAT_INTERVAL_MS = 60_000`)。

`Bun.serve` 的 `websocket.idleTimeout` 默认 120 秒,且 `sendPings` 默认 true —— Bun 自动发 ping 保活。本实现设 `idleTimeout: 240`(留余量),删除手动心跳定时器与 `HEARTBEAT_INTERVAL_MS` 常量。

### 2.4 客户端地址差异

- `ws`:`req.socket.remoteAddress` + `remotePort` → `127.0.0.1:59093`(含端口)
- `Bun.serve`:`ws.remoteAddress` → `::ffff:127.0.0.1`(仅 IP,无端口)

日志的 `addr` 字段因此不再含端口。但客户端稳定 ID(`#1 #2 ...`)仍能区分同一 IP 的多个连接,排查不受影响。

## 3. 代码变更

### 3.1 `src/index.ts`

| 部分 | 变更 |
|---|---|
| import | 删除 `import { WebSocketServer, WebSocket } from "ws"`;新增常量 `WS_OPEN = 1`(替代 `WebSocket.OPEN`) |
| 常量 | 删除 `HEARTBEAT_INTERVAL_MS`(Bun 自动心跳) |
| `SyncDaemon` 字段 | `wss: WebSocketServer` → `server: Bun.Server<{ id: number }>`;删除 `heartbeatTimer`;`clientInfo` 类型 `Map<WebSocket, ...>` → `Map<Bun.ServerWebSocket<{ id: number }>, ...>` |
| `startWebSocket` | 整体重写:`Bun.serve({ port, fetch, websocket: { open, close, message, data, idleTimeout } })`;ID 在 `fetch` 的 `server.upgrade` 时分配,经 `ws.data` 传到 `open` |
| `stop` | `wss.close()` → `server.stop(true)`;删除 heartbeatTimer 清理 |
| `broadcast` | 遍历 `this.wss.clients` → 遍历 `this.clientInfo` 的 keys;`WebSocket.OPEN` → `WS_OPEN` |
| `collectClientTargets` | 同上,遍历 `clientInfo` 并检查 `ws.readyState === WS_OPEN` |

### 3.2 `package.json`

```diff
- "dependencies": {
-   "ws": "^8.18.3"
- },
- "devDependencies": {
-   "@types/ws": "^8.5.13",
-   "bun-types": "latest"
- }
+ "dependencies": {},
+ "devDependencies": {
+   "bun-types": "latest"
+ }
```

`bun install` 后 lockfile 移除 `ws` / `@types/ws`。

### 3.3 产物变化

| 指标 | 变更前(05,含 ws external) | 变更后 |
|---|---|---|
| `dist/index.js` 大小 | 13.32 KB | 12.42 KB |
| `ws` 引用 | `import { WebSocketServer } from "ws"`(external) | 无 |
| 外部依赖 | 需 `ws` | **零依赖** |
| 运行时要求 | Bun + `bun install ws` | 仅 Bun |

## 4. 与 05 的关系

`05-build-mod.md` §2.3 记录了"ws 因 ESM wrapper 无法 bundle,作为运行时依赖保留"——**该部分被本变更取代**。05 主体(exe → JS bundle 的打包模式变更)仍然有效,但其中关于 ws 依赖的说明已过期,以本文件为准:

- 05 §2.3(ws 无法 bundle)→ 历史记录,不再适用
- 05 §3.1 方式 A("目标机器需 `bun install ws`")→ 已简化为目标机器只需 Bun

## 5. 对外协议不变

广播给浏览器扩展的 WebSocket 消息仍为:

```jsonc
{ "action": "onchange", "data": { "script": "...", "uri": "file:///..." } }
```

连接后仍先发 `{ "action": "hello" }`。ScriptCat 端零改动,默认连接 `ws://localhost:8642` 不变。

## 6. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/index.ts` | 重写 `startWebSocket` 用 `Bun.serve`;字段/`broadcast`/`collectClientTargets`/`stop` 适配;删 ws import 与心跳 |
| `package.json` | 删除 `ws` / `@types/ws` 依赖 |
| `examples/tasks.json` | 命令从 `scriptcat-sync` 改为 `bun run dist/index.js`(适配 JS 产物) |
| `README.md` | 构建段更新为零依赖单文件 |
| `docs/README.md` | 文档清单登记 06;阅读顺序说明 06 取代 05 的 ws 部分 |

## 7. 执行验证记录

### 验证环境

- 日期:2026-07-03
- 运行时:Bun 1.3.14(Windows)
- 测试端口:18644

### 验证步骤

1. `bun install` → lockfile 移除 ws(3 packages removed)
2. `bun run build` → 产出 `dist/index.js`(12420 字节,2 modules)
3. 确认产物无 ws 引用:`grep 'from "ws"' dist/index.js` → 无匹配
4. 确认产物含 `Bun.serve`:`grep -c 'Bun.serve' dist/index.js` → 1
5. 运行 `bun run dist/index.js test/ --port 18644 -v`,用 **Bun 内置 WebSocket 客户端**(`new WebSocket(url)`,不 import ws)连接,触发文件变更

### 验证输出(摘录)

```
$ bun build src/index.ts --outfile dist/index.js
Bundled 2 modules in 40ms
  index.js  12.42 KB  (entry point)

$ grep 'from "ws"' dist/index.js   # 无输出(零依赖)

# 运行产物
2026-07-03 22:37:37.539 [INFO ] [ws] WebSocket 服务监听中 {"url":"ws://127.0.0.1:18644","port":18644}
2026-07-03 22:37:38.956 [INFO ] [ws] 客户端 #1 连接 {"client":"#1","addr":"::ffff:127.0.0.1","total":1}
2026-07-03 22:37:39.592 [DEBUG] [ws] 广播完成 {"sent":1,"skipped":0,"bytes":278}
2026-07-03 22:37:39.593 [INFO ] [sync] 已广播 test.user.js → 1 个客户端 [#1] {"targets":[{"id":1,"addr":"::ffff:127.0.0.1"}]}
2026-07-03 22:37:40.580 [INFO ] [ws] 客户端 #1 断开 {"client":"#1","addr":"::ffff:127.0.0.1","remaining":0}
2026-07-03 22:37:41.139 [WARN ] [sync] 变更未送达:test.user.js (无客户端连接) {...}
```

### 断言结果(8/8,验证脚本临时已删除)

| 项 | 结果 |
|---|---|
| WS 监听 `[ws]` | ✅ |
| 客户端连接 `#1` | ✅ |
| 收到 `hello` 握手 | ✅ |
| 广播成功 `[sync]` 含 `[#1]` | ✅ |
| 扩展收到 `onchange` 消息 | ✅ |
| 客户端断开 `#1` | ✅ |
| 变更未送达 WARN(无客户端) | ✅ |
| 无 `Cannot find module 'ws'` 错误 | ✅ |

### 结论

WebSocket 服务端已从 `ws` 包切换为 Bun 内置 `Bun.serve`。`ws` / `@types/ws` 依赖已从 `package.json` 移除,`dist/index.js` 现为**零外部依赖单文件**(12.42 KB),目标机器只需装 Bun。对外 WS 协议(`hello` / `onchange`)与端口(8642)不变,ScriptCat 端零改动。`05` 中关于 ws 依赖的部分被本变更取代。
