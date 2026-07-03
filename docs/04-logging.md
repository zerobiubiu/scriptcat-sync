<!--
文档类型:🔧开发指导
文档状态:✅已执行
-->

# 04 - 日志增强

## 1. 背景与目标

### 1.1 现状(变更前)

原日志全部用裸 `console.log/error/warn` 输出,格式为 `[tag] msg`,例如:

```
[ws] 客户端连接: 127.0.0.1
[sync] C:\path\foo.user.js → 已广播 (2 个客户端)
```

痛点:

- **无时间戳** —— 无法定位"何时"发生
- **无级别** —— INFO/WARN/ERROR 混在一起,无法过滤
- **客户端无标识** —— 只有数量 `2 个客户端`,无法关联同一客户端的连接/广播/断开生命周期
- **文件变更无上下文** —— 没有 mtime、文件大小、读取耗时,排查"保存了但没同步"时缺线索
- **无结构化字段** —— 无法被 grep/jq/日志采集器解析

### 1.2 目标

让日志能看清:

| 维度 | 说明 |
|---|---|
| **操作时间** | 毫秒精度时间戳 |
| **更改来源** | 触发同步的文件路径、mtime、大小、读取耗时 |
| **更新目标** | 广播给哪些客户端(每个客户端的稳定 ID + 远端地址) |
| **日志级别** | DEBUG/INFO/WARN/ERROR |
| **来源标签** | main / ws / watch / sync,标识日志产生模块 |

## 2. 实现方案

### 2.1 新增 `src/logger.ts`

抽出独立日志模块,`Logger` 静态类,提供 `debug/info/warn/error` 四个级别方法。

- 静态属性 `verbose` 控制 DEBUG 级别是否输出(由 CLI `-v` 设置)
- `LogFields` 接口支持结构化字段,以 JSON 追加在行尾
- 时间戳取本地时间,格式 `YYYY-MM-DD HH:mm:ss.SSS`
- 级别固定 5 字符宽,保证列对齐
- WARN/ERROR → stderr,INFO/DEBUG → stdout(符合 Unix 惯例,便于分离过滤)
- 纯文本无 ANSI 颜色,Zed task 终端与重定向到日志文件都能正常显示

### 2.2 WebSocket 客户端稳定 ID

`SyncDaemon` 新增:

- `clientSeq: number` —— 自增计数器
- `clientInfo: Map<WebSocket, { id, addr }>` —— 连接对象 → 标识映射

`connection` 事件中分配 `#1 #2 #3 ...`,在连接/断开/广播日志中复用同一 ID,从而能追踪一个客户端的完整生命周期。

`addr` 格式为 `IP:port`(如 `127.0.0.1:59093`),便于区分同 IP 多连接。

### 2.3 文件变更日志增强(`onChange`)

广播后输出两条互补信息:

- **消息体**(人类可读):`已广播 foo.user.js → 2 个客户端 [#1, #2]`
- **结构化字段**(机器可解析):
  - `file` —— 变更文件绝对路径(更改来源)
  - `uri` —— `file:///` 形式 URI(与广播给扩展的消息一致)
  - `mtime` —— 文件修改时间(ISO 8601 UTC,更改来源)
  - `size` —— 文件字节数
  - `readMs` —— stat + 读取 + 广播总耗时(毫秒)
  - `targets` —— 目标客户端数组 `[{id, addr}]`(更新目标)

无客户端时降级为 WARN,消息变为 `变更未送达:foo.user.js (无客户端连接)`,提示用户扩展未连接。

### 2.4 对外协议不变

广播给浏览器扩展的 WebSocket 消息仍为:

```jsonc
{ "action": "onchange", "data": { "script": "...", "uri": "file:///..." } }
```

日志增强只影响**终端输出**,不影响 WS 协议。ScriptCat 端零改动。

## 3. 日志格式规范

### 3.1 总格式

```
<时间戳> [<级别>] [<标签>] <消息> {<结构化字段JSON>}
```

示例:

```
2026-07-03 22:14:10.795 [INFO ] [sync] 已广播 test.user.js → 1 个客户端 [#1] {"file":"E:\\...\\test.user.js","uri":"file:///E:/.../test.user.js","mtime":"2026-07-03T14:14:10.761Z","size":164,"readMs":0.549,"targets":[{"id":1,"addr":"::ffff:127.0.0.1:62993"}]}
```

无结构化字段时,行尾不追加 JSON:

```
2026-07-03 22:14:08.760 [INFO ] [ws] WebSocket 服务监听中 {"url":"ws://127.0.0.1:18642","port":18642}
```

### 3.2 日志级别

| 级别 | 输出流 | 何时输出 | 受 `-v` 控制 |
|---|---|---|---|
| DEBUG | stdout | 广播字节数、发送/跳过计数等细节 | ✅ 仅 `-v` 时输出 |
| INFO | stdout | 正常事件:启动、监听、连接、断开、广播成功 | 否,始终输出 |
| WARN | stderr | 变更未送达(无客户端)、stat 失败 | 否,始终输出 |
| ERROR | stderr | 读取/广播失败、端口占用、服务器错误 | 否,始终输出 |

### 3.3 来源标签

| 标签 | 模块 | 典型事件 |
|---|---|---|
| `main` | 入口/生命周期 | 启动、停止、启动失败 |
| `ws` | WebSocket 服务 | 监听就绪、客户端连接/断开/错误、广播完成 |
| `watch` | 文件监听 | 开始监听(目录/文件模式) |
| `sync` | 变更处理 | 已广播、变更未送达、读取/广播失败 |

## 4. 各事件日志字段详解

### 4.1 启动 `[main] 已启动`

```jsonc
{
  "mode": "dir",            // "file" | "dir"
  "target": "E:\\...",      // 监听目标绝对路径
  "port": 8642,
  "verbose": false,         // 是否 -v
  "pollMs": 500             // 轮询间隔
}
```

### 4.2 监听就绪 `[ws] WebSocket 服务监听中`

```jsonc
{ "url": "ws://127.0.0.1:8642", "port": 8642 }
```

### 4.3 开始监听 `[watch] 监听目录/文件`

```jsonc
// 目录模式
{ "mode": "dir", "target": "E:\\...", "glob": "**/*.user.js" }
// 单文件模式(无 glob 字段)
{ "mode": "file", "target": "E:\\...\\foo.user.js" }
```

### 4.4 客户端连接 `[ws] 客户端 #N 连接`

```jsonc
{ "client": "#1", "addr": "127.0.0.1:59093", "total": 1 }
```

### 4.5 客户端断开 `[ws] 客户端 #N 断开`

```jsonc
{ "client": "#1", "addr": "127.0.0.1:59093", "remaining": 0 }
```

### 4.6 广播完成 `[ws] 广播完成`(DEBUG,仅 `-v`)

```jsonc
{ "sent": 1, "skipped": 0, "bytes": 275 }
```

### 4.7 同步成功 `[sync] 已广播`

```jsonc
{
  "file": "E:\\...\\foo.user.js",
  "uri": "file:///E:/.../foo.user.js",
  "mtime": "2026-07-03T14:14:10.761Z",  // ISO 8601 UTC
  "size": 164,                           // 字节
  "readMs": 0.549,                       // stat+读+广播耗时
  "targets": [{ "id": 1, "addr": "127.0.0.1:59093" }]
}
```

### 4.8 变更未送达 `[sync] 变更未送达`(WARN,无客户端时)

```jsonc
{
  "file": "E:\\...\\foo.user.js",
  "uri": "file:///E:/.../foo.user.js",
  "mtime": "2026-07-03T14:14:12.380Z",
  "size": 165,
  "readMs": 0.244
  // 无 targets 字段
}
```

## 5. 使用建议

### 5.1 日常使用(默认)

```sh
scriptcat-sync .
```

只输出 INFO + WARN + ERROR,流量小,关键事件全覆盖。

### 5.2 排查问题(详细)

```sh
scriptcat-sync . -v
```

额外输出 DEBUG,能看到每次广播的字节数与发送/跳过计数,排查"消息发了但扩展没收到"。

### 5.3 日志归档

```sh
# stdout(INFO/DEBUG)与 stderr(WARN/ERROR)分别归档
scriptcat-sync . -v >>sync.log 2>>sync.err
```

### 5.4 过滤某一客户端的生命周期

```sh
# 假设想看 #1 客户端的所有行为
grep "#1" sync.log sync.err
```

### 5.5 提取所有同步事件的 mtime/size(jq)

```sh
grep '\[sync\] 已广播' sync.log | sed 's/.*} //' | jq .
```

> 注:Windows 下可用 Git Bash 自带的 grep/sed/jq,或用 Bun 写一行解析脚本。

## 6. 涉及文件

| 文件 | 变更 |
|---|---|
| `src/logger.ts` | 新增:Logger 模块(LogLevel / LogFields / Logger 静态类) |
| `src/index.ts` | 引入 Logger;`SyncDaemon` 新增 `clientSeq` / `clientInfo`;`onChange` 增强 stat+耗时+targets;`broadcast` 加 DEBUG;`startWebSocket` 分配客户端 ID;所有 `console.*` 替换为 `Logger.*` |

## 7. 执行验证记录

### 验证环境

- 日期:2026-07-03
- 运行时:Bun(Windows)
- 测试端口:18642(避免与默认 8642 实例冲突)
- 测试目标:`test/` 目录(含 `test.user.js`)

### 验证脚本(临时,已删除)

`_verify-logging.ts`,流程:

1. `Bun.spawn` 启动 daemon(`--port 18642 -v`),收集 stdout + stderr
2. `new WebSocket` 连一个客户端(模拟 ScriptCat)
3. 写文件触发变更 → 验证 INFO `[sync] 已广播 ... [#1]` 路径
4. `wsClient.close()` → 再写文件 → 验证 WARN `[sync] 变更未送达` 路径
5. `proc.kill()` 停止 daemon,恢复 `test.user.js`

### 验证输出(摘录)

```
2026-07-03 22:14:08.760 [INFO ] [ws] WebSocket 服务监听中 {"url":"ws://127.0.0.1:18642","port":18642}
2026-07-03 22:14:08.761 [INFO ] [watch] 监听目录(轮询 500ms) {"mode":"dir","target":"...","glob":"**/*.user.js"}
2026-07-03 22:14:08.761 [INFO ] [main] 已启动 | 端口 18642 | 目标 ... {"mode":"dir","port":18642,"verbose":true,"pollMs":500}
2026-07-03 22:14:10.157 [INFO ] [ws] 客户端 #1 连接 {"client":"#1","addr":"::ffff:127.0.0.1:62993","total":1}
2026-07-03 22:14:10.795 [DEBUG] [ws] 广播完成 {"sent":1,"skipped":0,"bytes":275}
2026-07-03 22:14:10.795 [INFO ] [sync] 已广播 test.user.js → 1 个客户端 [#1] {"file":"...","uri":"file:///...","mtime":"2026-07-03T14:14:10.761Z","size":164,"readMs":0.549,"targets":[{"id":1,"addr":"::ffff:127.0.0.1:62993"}]}
2026-07-03 22:14:11.769 [INFO ] [ws] 客户端 #1 断开 {"client":"#1","addr":"::ffff:127.0.0.1:62993","remaining":0}
2026-07-03 22:14:12.805 [DEBUG] [ws] 广播完成 {"sent":0,"skipped":0,"bytes":276}
2026-07-03 22:14:12.806 [WARN ] [sync] 变更未送达:test.user.js (无客户端连接) {"file":"...","uri":"file:///...","mtime":"2026-07-03T14:14:12.380Z","size":165,"readMs":0.244}
```

### 断言结果(20/20 通过)

| 项 | 结果 |
|---|---|
| 时间戳格式 `YYYY-MM-DD HH:mm:ss.SSS` | ✅ |
| INFO / WARN / DEBUG 级别 | ✅ |
| `[main]` `[ws]` `[watch]` `[sync]` 标签 | ✅ |
| 已广播消息含客户端列表 `[#N]` | ✅ |
| 变更未送达 WARN(无客户端) | ✅ |
| 客户端连接/断开日志 `#N` | ✅ |
| 字段 `mtime` `size` `readMs` `targets` `file` `uri` `client` `addr` | ✅ |

### 结论

日志增强功能完整可用,覆盖"操作时间 / 更改来源 / 更新目标 / 级别 / 来源标签"全部维度,WS 对外协议未变。
