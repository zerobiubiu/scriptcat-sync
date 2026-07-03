<!--
文档类型:🔧开发指导
文档状态:✅已执行
-->

# 05 - 打包模式变更(exe → JS bundle)

## 1. 背景

### 1.1 变更前(单二进制 exe)

`package.json` 的 `build` 脚本:

```sh
bun build --compile --target=bun-windows-x64 src/index.ts --outfile scriptcat-sync
```

`--compile` 把 Bun 运行时 + 应用代码打包成单可执行文件 `scriptcat-sync.exe`(约 94 MB),目标机器无需装 Bun。

### 1.2 变更动机

- **体积大**:94 MB 仅为了一个 13 KB 的应用逻辑,分发/侧载成本高
- **平台绑定**:`--target=bun-windows-x64` 只产 Windows,跨平台需多次构建
- **调试不便**:exe 无法直接查看/修改代码,出问题只能重新编译
- **运行时耦合**:Bun 升级需重新 compile,产物与运行时版本强绑定

用户要求改为 TS/JS 文件分发,目标机器装 Bun 即可。

## 2. 新方案(JS bundle)

### 2.1 build 脚本

```sh
bun build src/index.ts --outfile dist/index.js
```

- 去掉 `--compile`(不再编译为二进制)
- 去掉 `--target`(不再绑定平台)
- 产物:`dist/index.js`,单文件 JS bundle(约 13 KB),含应用代码 + `logger.ts` 内联
- 保留 shebang `#!/usr/bin/env bun`,可直接 `bun run dist/index.js`

### 2.2 package.json 字段变更

| 字段 | 变更前 | 变更后 |
|---|---|---|
| `module` | `src/index.ts` | `dist/index.js` |
| `bin` | `src/index.ts` | `dist/index.js` |
| `scripts.build` | `bun build --compile --target=bun-windows-x64 src/index.ts --outfile scriptcat-sync` | `bun build src/index.ts --outfile dist/index.js` |
| `scripts.start` | `scriptcat-sync` | `bun run dist/index.js` |
| `scripts.dev` | `bun run src/index.ts` | 不变(开发态直接跑 TS) |

### 2.3 关于 `ws` 依赖(无法 bundle 的说明)

尝试用 `--packages bundle` / `--packages=bundle` / `--conditions=require` 把 `ws` 也打包进 `dist/index.js`,均未生效,产物仍为 `import { WebSocketServer } from "ws"`(external)。

根因:`ws@8` 的 `package.json` 用 ESM wrapper 设计:

```jsonc
"exports": {
  ".": {
    "browser": "./browser.js",
    "import": "./wrapper.mjs",   // ESM 入口
    "require": "./index.js"       // CJS 入口
  }
}
```

`wrapper.mjs` 内部用 `createRequire` 动态引入 CJS `index.js`,Bun 1.3.14 的 bundler 无法静态分析这种模式,于是把整个 `ws` 视为 external。这是 Bun bundler 的已知限制,非配置问题。

**结论**:`ws` 作为运行时依赖保留在 `node_modules`,目标机器需 `bun install ws`(或随仓库 `bun install`)。应用代码本身已内联到 `dist/index.js`。

### 2.4 与旧 exe 的关系

- 旧的 `scriptcat-sync.exe`(项目根,被 `.gitignore` 忽略)仍是可用的独立二进制,可继续使用
- 它不再是当前 `build` 脚本的产物,如需重新生成 exe,临时执行:`bun build --compile --target=bun-windows-x64 src/index.ts --outfile scriptcat-sync`
- 是否删除旧 exe 由用户决定,本变更不主动删除(保留可恢复手段)

## 3. 分发与运行

### 3.1 方式 A:构建产物分发(推荐)

```sh
# 构建端
bun run build                              # 产出 dist/index.js
cp dist/index.js /target/dir/index.js

# 目标端(需装 Bun)
cd /target/dir
bun install ws                             # 装运行时依赖
bun run index.js ~/userscripts
```

### 3.2 方式 B:源码直接运行(Bun 原生跑 TS,无需构建)

```sh
git clone <repo-url> scriptcat-sync
cd scriptcat-sync
bun install
bun run src/index.ts ~/userscripts
```

Bun 原生支持 TS,开发/自用场景无需 build。

### 3.3 全局安装(可选)

```sh
# 在仓库目录
bun link                                   # 注册 scriptcat-sync 命令(bin 指向 dist/index.js)
# 需先 build,否则 dist/ 不存在
```

## 4. .gitignore 说明

`.gitignore` 已忽略 `dist/` 与 `*.exe`,故:

- `dist/index.js` 不入库,用户构建生成
- 旧 `scriptcat-sync.exe` 不入库,本地保留

## 5. 涉及文件

| 文件 | 变更 |
|---|---|
| `package.json` | `build` 脚本去掉 `--compile`/`--target`;`bin`/`module` 改指 `dist/index.js`;`start` 改为 `bun run dist/index.js` |
| `README.md` | "安装"段改为需 Bun + 克隆;"构建产物侧载"改为"构建"段,说明 JS bundle 与 ws 依赖 |
| `docs/README.md` | 文档清单登记 05;相关文件链接更新 build 描述 |

> 注:`docs/01-design.md` / `02-usage.md` / `03-test-record.md` 为历史定稿(✅已执行),按 migration 原则不改;其中关于"单二进制/exe"的描述为旧规格,以本文件为准。

## 6. 执行验证记录

### 验证环境

- 日期:2026-07-03
- 运行时:Bun 1.3.14(Windows)
- 测试端口:18643

### 验证步骤

1. `rm -rf dist && bun run build` → 产出 `dist/index.js`(13320 字节,2 modules)
2. 确认产物首行 shebang:`head -1 dist/index.js` → `#!/usr/bin/env bun`
3. 确认 `ws` 为 external:`grep 'from "ws"' dist/index.js` → 命中 `import { WebSocketServer, WebSocket } from "ws"`
4. 运行产物 `bun run dist/index.js test/ --port 18643 -v`,连 WS 客户端 + 触发文件变更

### 验证输出(摘录)

```
$ bun build src/index.ts --outfile dist/index.js
Bundled 2 modules in 12ms
  index.js  13.32 KB  (entry point)

$ head -1 dist/index.js
#!/usr/bin/env bun

# 运行产物
2026-07-03 22:23:34.662 [INFO ] [ws] WebSocket 服务监听中 {"url":"ws://127.0.0.1:18643","port":18643}
2026-07-03 22:23:34.663 [INFO ] [watch] 监听目录(轮询 500ms) {...}
2026-07-03 22:23:34.663 [INFO ] [main] 已启动 | 端口 18643 | 目标 ...
2026-07-03 22:23:36.070 [INFO ] [ws] 客户端 #1 连接 {...}
2026-07-03 22:23:36.705 [INFO ] [sync] 已广播 test.user.js → 1 个客户端 [#1] {"targets":[{"id":1,"addr":"..."}]}
```

### 断言结果(8/8,验证脚本临时已删除)

| 项 | 结果 |
|---|---|
| 产物 shebang `#!/usr/bin/env bun` | ✅(`head -1` 确认) |
| 启动日志 `[main] 已启动` | ✅ |
| WS 监听 `[ws]` | ✅ |
| 文件监听 `[watch]` | ✅ |
| 客户端连接 `#1` | ✅ |
| 广播成功 `[sync] 已广播` | ✅ |
| 扩展收到 `onchange` 消息 | ✅ |
| 日志结构化字段 `targets` | ✅ |

### 结论

打包模式已从 `--compile` 单二进制 exe 切换为 `bun build` JS bundle(`dist/index.js`)。产物功能与源码一致(启动/监听/广播/日志全正常),`ws` 作为运行时依赖保留(受 Bun bundler 对 ESM wrapper 的限制),目标机器需装 Bun + `ws`。旧 `scriptcat-sync.exe` 保留未删,可继续使用或手动重建。
