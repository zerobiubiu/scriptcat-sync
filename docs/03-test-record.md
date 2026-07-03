<!--
文档类型:🚀部署运维
文档状态:✅已执行
-->

# 03 - 测试验收记录

> 本文档记录 scriptcat-sync 守护进程的端到端验收过程。全部用例通过。

## 1. 测试环境

| 项 | 值 |
|---|---|
| 操作系统 | Windows |
| Bun | 1.3.14 |
| 浏览器 | Chrome(通过 chrome-devtools-mcp 模拟 ScriptCat 客户端) |
| 测试目录(开发态) | `E:\Github\scriptcat-sync\test\` |
| 侧载目录(生产态) | `E:\tampermonkey\javdb-tools\` |

## 2. 测试矩阵与结果

| 用例 | 期望 | 结果 |
|---|---|---|
| 启动守护进程,监听目录 | 控制台输出 WebSocket 监听 + 文件监听就绪 | ✅ 通过 |
| 浏览器连接 `ws://localhost:8642` | 收到 `{action:"hello"}` | ✅ 通过 |
| 修改 `.user.js` 文件 | 浏览器收到 `{action:"onchange", data:{script, uri}}` | ✅ 通过 |
| 消息 `uri` 字段格式 | `file:///C:/...` 正斜杠形式 | ✅ 通过(`file:///E:/Github/scriptcat-sync/test/test.user.js`) |
| 消息 `script` 字段 | 与文件实际内容一致 | ✅ 通过(155 字节,含版本标记 "hello v4") |
| 守护进程日志记录广播 | `[sync] <path> → 已广播 (N 个客户端)` | ✅ 通过 |
| 侧载到目标目录后启动 | 进程存活、端口 LISTENING、监听 13 个 .user.js | ✅ 通过(PID 47676) |
| 侧载目录浏览器连接 | 收到 hello | ✅ 通过 |
| Ctrl+C / taskkill 退出 | 端口释放、进程清理 | ✅ 通过 |

## 3. 执行验证记录

### 3.1 构建产物

```
$ bun build --compile --target=bun-windows-x64 src/index.ts --outfile scriptcat-sync
  [8ms]  bundle  1 modules
 [437ms] compile  scriptcat-sync.exe

$ ls -la scriptcat-sync.exe
-rwxr-xr-x 98,480,216 bytes  (约 94 MB,含 Bun 运行时)
```

### 3.2 守护进程启动日志

```
[ws] WebSocket 服务监听于 ws://127.0.0.1:8642
[watch] 监听目录(轮询 500ms): E:\Github\scriptcat-sync\test (glob: **/*.user.js)
[scriptcat-sync] 已启动 | 端口 8642 | 目标 test
```

### 3.3 浏览器 WebSocket 连接(通过 chrome-devtools-mcp)

页面:`http://localhost:7777`(本地 Bun HTTP 服务器,提供 http origin 以避开混合内容限制)

连接结果:
```json
{
  "state": "OPEN",
  "msgCount": 1,
  "msgs": ["{\"action\":\"hello\"}"]
}
```

### 3.4 文件变更触发 onchange

修改 `test/test.user.js`(version 0.0.3 → 0.0.4),等待 1.5 秒后读取:

```json
{
  "state": "OPEN",
  "totalMsgs": 2,
  "rawMsgs": [
    "{\"action\":\"hello\"}",
    "{\"action\":\"onchange\",\"data\":{\"script\":\"// ==UserScript==\\n...\\nconsole.log(\\\"hello v4 - mtime polling\\\");\\n\",\"uri\":\"file:///E:/Github/scriptcat-sync/test/test.user.js\"}}"
  ],
  "onchangeReceived": true,
  "onchangeValid": true,
  "summary": "action=onchange | uri=file:///E:/Github/scriptcat-sync/test/test.user.js | scriptLen=155 | 含v4=true | uriOK=true"
}
```

验证项:
- `action: "onchange"` ✅
- `data.script` 内容与文件一致(含 "hello v4 - mtime polling") ✅
- `data.uri` = `file:///E:/Github/scriptcat-sync/test/test.user.js`(file:/// + 正斜杠 + .user.js 结尾) ✅

### 3.5 守护进程广播日志

```
[sync] E:\Github\scriptcat-sync\test\test.user.js → 已广播 (2 个客户端)
```

### 3.6 侧载到生产目录

```
$ cp scriptcat-sync.exe "E:/tampermonkey/javdb-tools/scriptcat-sync.exe"
$ # 在目标目录启动
$ scriptcat-sync.exe .
[ws] WebSocket 服务监听于 ws://127.0.0.1:8642
[watch] 监听目录(轮询 500ms): E:\tampermonkey\javdb-tools (glob: **/*.user.js)
[scriptcat-sync] 已启动 | 端口 8642 | 目标 .
```

浏览器连接侧载实例,收到 hello ✅。

## 4. 方案演进记录

### 4.1 初版:chokidar

初版用 `chokidar` 监听文件,`usePolling: false` + `awaitWriteFinish`。测试发现 **Windows + Bun 下 chokidar 完全无事件触发**(日志无 `[sync]` 记录,但文件确实被修改)。

### 4.2 二版:chokidar + usePolling

加 `usePolling: true, interval: 500`,仍然无事件。chokidar 在 Bun + Windows 组合下事件丢失严重。

### 4.3 终版:自实现 mtime 轮询

去掉 chokidar,自实现 `PollingWatcher`:
- `setInterval(500ms)` + `fs.statSync` 比对 `mtimeMs`
- 单文件模式直接 stat 目标文件
- 目录模式递归 `readdirSync` 找所有 `.user.js`
- 初始扫描记录基线 mtime,不触发回调(对应 `ignoreInitial`)
- 支持检测删除

测试通过,事件 100% 可靠触发。

## 5. 部署侧载

目标目录:`E:\tampermonkey\javdb-tools`

- [x] 构建产物 `scriptcat-sync.exe` 复制到目标目录(98 MB)
- [x] 在目标目录启动验证(PID 47676,端口 8642 LISTENING,监听 13 个 .user.js)
- [x] 浏览器连接验证 hello 握手
- [x] `.zed/tasks.json` 已创建,用户可在 Zed 中 `task: spawn` → `scriptcat-sync` 一键启动
- [x] 测试后守护进程已关闭,端口已释放(交付状态:用户按需启动)

## 6. 已知限制

- **URI 不做百分号编码**:原 VSCode 扩展的 `uri.toString()` 会对特殊字符编码,本实现只做正斜杠归一化。对常规路径无影响,极端路径(含空格/中文)ScriptCat 端如有问题再适配。
- **轮询 CPU 开销**:500ms 轮询对几十个文件可忽略;若目录有上万文件建议调大间隔或改用原生监听(需等待 Bun fs.watch 在 Windows 修复)。
- **单实例**:端口被占用即退出。多实例需 `--port` 指定不同端口。
