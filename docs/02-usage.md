<!--
文档类型:📄参考说明
文档状态:✅已执行
-->

# 02 - 使用手册

## 1. 安装

### 方式 A:单二进制(推荐)

Windows 构建产物为 `scriptcat-sync.exe`,单文件无依赖,放到任意目录即可使用。

### 方式 B:从源码运行

```sh
git clone <repo-url> scriptcat-sync
cd scriptcat-sync
bun install
bun run src/index.ts <dir>
```

需要本地装 Bun 1.3+。

## 2. 命令行参数

```
scriptcat-sync [options] <target>

target:
  目录路径或文件路径(必填)

options:
  -f, --file           单文件模式(显式指定 target 是文件)
  --port <port>        WebSocket 端口,默认 8642
  -v, --verbose        详细日志
  -h, --help           显示帮助
```

## 3. 典型用法

### 监听整个脚本目录

```sh
scriptcat-sync ~/userscripts
```

递归监听 `~/userscripts/**/*.user.js`,任一文件保存即同步。

### 监听单个脚本

```sh
scriptcat-sync -f ~/userscripts/jhs.user.js
```

只同步这一个文件(对应原 `scriptcat.target` 命令)。

### 在脚本工作目录侧载

```sh
# 把 exe 放到工作目录,直接运行
cd ~/userscripts
./scriptcat-sync.exe .
```

### 自定义端口

```sh
scriptcat-sync . --port 9000
```

注意:ScriptCat 端的连接端口也要相应改。

## 4. Zed 集成

### 4.1 项目级任务

在项目根创建 `.zed/tasks.json`:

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

`task: spawn` → 选 `scriptcat-sync`,守护进程在后台终端常驻,关闭终端即停止。

### 4.2 全局任务

编辑 `~/.config/zed/tasks.json`(Windows: `%APPDATA%/Zed/tasks.json`),加入同样的任务定义,所有项目可用。

### 4.3 绑定快捷键(可选)

在 `keymap.json`:

```json
[
  {
    "context": "Workspace",
    "bindings": {
      "alt-s": ["task::Spawn", { "task_name": "scriptcat-sync" }]
    }
  }
]
```

`Alt+S` 一键启动同步。

## 5. 与 ScriptCat 的对接

守护进程启动后:
1. 打开 ScriptCat 浏览器扩展设置
2. 确认 WebSocket 连接地址为 `ws://localhost:8642`(默认即是)
3. 编辑器保存 `.user.js` → ScriptCat 自动收到新脚本内容

如果原 VSCode 扩展配置过 ScriptCat,端口无需任何改动。

## 6. 构建单二进制

```sh
bun install
bun run build
```

生成 `scriptcat-sync.exe`(Windows)。Bun 的 `--compile` 把运行时打包进二进制,目标机器无需装 Bun。

跨平台构建示例:

```sh
bun build --compile --target=bun-windows-x64 src/index.ts --outfile scriptcat-sync-win
bun build --compile --target=bun-darwin-arm64 src/index.ts --outfile scriptcat-sync-mac
bun build --compile --target=bun-linux-x64 src/index.ts --outfile scriptcat-sync-linux
```

## 7. 故障排查

| 现象 | 排查 |
|---|---|
| 启动报"端口已被占用" | 已有实例运行,或 8642 被占;用 `--port` 换端口 |
| ScriptCat 连不上 | 检查防火墙;确认浏览器扩展端口配置 = 守护进程端口 |
| 文件保存不同步 | 检查守护进程日志是否有 [sync] 记录(用 -v);网络盘 mtime 更新可能延迟 |
| 同步了但脚本没更新 | 检查 ScriptCat 是否信任该脚本;查 ScriptCat 日志 |
