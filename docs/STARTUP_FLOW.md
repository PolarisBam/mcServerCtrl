# BlockCraft 启动流程详解

本文按当前源码整理，讲清楚三件事：**面板本身怎么起来**、**面板启动后做了哪些初始化**、**一个 Minecraft 世界从点击「启动」到真正就绪之间发生了什么**，以及停服、崩溃和看门狗兜底的处理。

> 相关文档：[项目使用手册](PROJECT_GUIDE.md) · [更新记录](../CHANGELOG.md) · [README](../README.md)

---

## 0. 一图看懂

```text
[触发层]
  Windows : BlockCraft.exe（Go 托盘启动器）
  Linux   : bin/boot.sh（DSH 插件 / crontab）· bin/ubuntu.sh（手动）· systemd(blockcraft.service)
  Docker  : docker compose up -d
            │
            ▼
[面板层]  node --experimental-strip-types server/src/index.ts
            │   boot()：建目录 → 加载 panel.json → 鉴权/路由 → 对账 reconcile → 3 秒后 autostart → listen
            ▼
[守护层]  server/src/watchdog.ts（每 60 秒一轮，只走面板 HTTP API）
            │   面板挂了两轮才拉起 / FRP 通道掉了重启 / 卡死世界先停再拉 / autostart 兜底
            ▼
[世界层]  supervisor.start(id)
            │   加实例锁 → 解析 Java → 校验服务端产物 → 写 server.properties(含 RCON) → 组件检查
            │   → 写 JVM 参数 → 端口检查 → spawn(java) → 写 server.pid → 挂输出/状态
            ▼
[Minecraft 进程]  stdout/stderr 直写 instances/<id>/logs/server.out
                  ├─ startTail 每秒读文件末尾 → 看到 Done 行 → state 变 running，发 ready 事件
                  └─ applyGamerulesWhenReady 每 2 秒 RCON list 轮询 → 就绪后下发 gamerules
```

一句话总结：**面板只负责「拉起」和「观察」Java 进程，不持有它的管道**。服务的就绪靠日志文件里的 `Done` 判定，命令交互走 RCON，所以面板重启、崩溃、被看门狗重新拉起，都不会影响已经在跑的世界。

---

## 1. 环境变量与目录约定

所有路径都由 `server/src/core/paths.ts` 在模块加载时确定，环境变量优先于仓库默认值：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `BC_ROOT` | 仓库根目录 | 项目根，WEB_DIST、bin 等相对它定位 |
| `BC_DATA_DIR` | `<BC_ROOT>/data` | 面板配置、日志、任务、下载缓存、自备 JDK |
| `BC_INSTANCE_DIR` | `<BC_ROOT>/instances` | 每个世界的独立目录 |
| `BC_HOST` / `BC_PORT` | `0.0.0.0` / `8081` | 面板监听地址，环境变量永远覆盖 `panel.json` |
| `BC_TOKEN` | 首次运行随机生成 | 面板登录令牌 |
| `BC_SESSION_HOURS` | `720` | 登录会话有效期（小时） |
| `BC_SECRETS_FILE` | `<BC_ROOT>/.secrets/frp.env` | 可选私密文件，预填 FRP 参数 |
| `BC_WATCHDOG_INTERVAL` | `60` | 看门狗巡检间隔（秒） |
| `BC_WATCHDOG_GRACE` | `45` | 看门狗启动后的首次静默宽限（秒） |

运行期会用到的主要数据文件：

```text
data/
  panel.json          面板配置（端口、令牌、FRP、镜像、限额；缺字段按默认值补齐）
  ports.json          已登记的端口
  logs/               panel.out、boot.log、watchdog.log、watchdog.heartbeat、audit.jsonl …
  jobs/               任务记录（含面板启动任务）
  store/ jdk/         缓存与面板自备 Java
instances/<世界ID>/
  config.json         世界配置（加载器、端口、RCON、内存、gamerules、autostart…）
  state.json          运行状态（status、pid、startedAt、phase、lastError…）
  server.pid          当前 Java 进程 PID（启动时写，退出时删）
  .stop-intent        存在 = 用户主动停服，看门狗不要自动拉起
  logs/server.out     Minecraft 进程 stdout/stderr（追加写，面板重启后可续读）
  logs/console.log    面板侧保存的控制台历史
  server/             服务端本体：jar / libraries / server.properties / user_jvm_args.txt / eula.txt / 存档
```

---

## 2. 面板是怎么被拉起来的（五条路径）

### 2.1 Windows 发布包：`BlockCraft.exe`

`packaging/windows/main_windows.go` 是一个 Go 编写的托盘启动器：

1. 读取发布目录下的 `runtime\node.exe`，缺失则弹窗提示重新解压完整包。
2. 以隐藏窗口方式启动 `node.exe --experimental-strip-types --use-env-proxy server/src/index.ts`，子进程脱离托盘进程。
3. 关闭/托盘菜单支持：打开面板（带 `?token=`）、**仅重启面板**（不碰世界进程）、**安全停止所有世界后退出**（走受保护的停服路径，失败则保留现场）。
4. 发布包更新时由启动器落新包并在下次启动切换。

### 2.2 Linux 源码运行：`bin/ubuntu.sh`

日常手动启动用，参数支持 `--no-browser` 和 `--watchdog`：

1. **准备 Node**：系统 `node` 满足 ≥ 22.6 直接用；否则按架构下载 Node `v24.19.0`（`BC_UBUNTU_NODE_VERSION` 可覆盖）解压到 `.runtime/node`。
2. **准备 pnpm**：优先系统 `pnpm` → `corepack pnpm` → 用 npm 把 `pnpm@11` 装到 `.runtime/tools`。
3. 导出 `BC_ROOT`、`BC_DATA_DIR`、`BC_INSTANCE_DIR`，创建 `data/logs`。
4. 首次运行（没有 `node_modules`）执行 `pnpm install --frozen-lockfile`。
5. **每次都重新构建前端** `pnpm -C web build`，保证 `git pull` 后界面立即生效。
6. 后台启动面板：`node --experimental-strip-types server/src/index.ts`。
7. 轮询 `http://127.0.0.1:<port>/api/ping`，最长等 90 秒；失败则提示查看 `data/logs/`。
8. 如果带 `--watchdog`，再后台启动 `server/src/watchdog.ts`。
9. 从 `panel.json` 读 token，拼接 `http://127.0.0.1:<port>/?token=...`，有桌面环境则 `xdg-open` 打开（首次访问自动写 Cookie 并重定向去掉地址栏 token）。
10. 脚本退出时通过 trap 停掉它拉起的看门狗与面板（**不会结束正在运行的 Minecraft 世界**）。

### 2.3 无 systemd 的后台常驻：`bin/start.sh` + `bin/boot.sh`

适合由 DSH 的 web profile 插件或 crontab 在开机时调用：

- **`bin/start.sh`**：幂等。先 `curl /api/ping`，面板已在就跑；否则 `setsid nohup node ... >> data/logs/panel.out`，最多轮询 20 秒确认起来。
- **`bin/boot.sh`**：先调 `start.sh` 拉起面板（面板会顺便把两条 FRP 通道拉起来），再用 `bin/proc-find.sh` 在 `/proc` 里按可执行文件和 cmdline 精确查找 `server/src/watchdog.ts` 是否已在运行；没有则 `setsid nohup` 启动看门狗，PID 写入 `data/logs/watchdog.pid`。
- 整个启动过程会 tee 一份流水到 `data/logs/boot.log`（谁在何时触发、结果如何），方便事后核对是否真的随开机启动。

### 2.4 systemd 托管：`bin/install-systemd.sh`

`sudo bash bin/install-systemd.sh` 会生成 `/etc/systemd/system/blockcraft.service`：

- `ExecStart=/usr/bin/env bash bin/ubuntu.sh --no-browser --watchdog`
- `ExecStop=/usr/bin/env bash bin/systemd-stop.sh`（走面板的受保护停服流程，等世界、FRP、面板都停下）
- `Restart=on-failure`、`RestartSec=10`、`KillMode=process`
- 卸载：`sudo bash bin/install-systemd.sh uninstall`

### 2.5 Docker 与纯源码

- **Docker**：`node:24-bookworm-slim` 基础镜像，装 JDK 17/21，`pnpm install && pnpm -C web build`，`CMD ["node", "--experimental-strip-types", "server/src/index.ts"]`。挂载 `./data`、`./instances`，暴露 `8081` 与 `25565-25574`，`shm_size: 512m`，健康检查就是 `/api/ping`。停止信号会优雅退出，不杀正在跑的世界。
- **纯源码**：

  ```bash
  corepack enable
  corepack pnpm install --frozen-lockfile
  corepack pnpm build
  node --experimental-strip-types server/src/index.ts
  ```

  开发模式：`pnpm dev` 同时起后端和 Vite（5173）。

---

## 3. 面板进程内部：`boot()` 初始化顺序

入口 `server/src/index.ts` 的 `boot()` 按以下顺序执行：

1. **`ensureDirs()`**：创建 `data`、`instances`、`instances/.trash`、`data/logs`、`data/store`、`data/jobs`、`bin`。
2. **`markInterrupted()`**：把上一次面板中断时遗留的 running 任务标记为中断。
3. **`loadConfig()`**：读取 `data/panel.json`；不存在则生成默认配置（随机 token）并落盘；老配置按字段合并默认值；环境变量覆盖端口/host/token。
4. **Express 基础中间件**：关闭 `x-powered-by`，默认 JSON 限制 2 MB（MOD 上传与文件文本写入路由单独放宽）。
5. **免鉴权路由**：皮肤分配图 `/internal/skin-assignments/...`、`POST /api/login`（定长时间比较 token；同一 IP 连续失败触发 10 分钟限流）、`GET /api/ping`。
6. **鉴权中间件**：`/api` 下除 `login`、`ping` 外都要求 `bc_session` Cookie（或 `?token=`）；所有非 GET/HEAD 请求必须带 `X-Blockcraft: 1` 头。
7. **任务窗口计数**：创建/导入/复制/重装等请求从进入到响应结束期间计入 `beginJobSetup()`，避免托盘安全退出把初始化中的面板误判为空闲。
8. **注册全部路由**：system、instances、console、frp、backups、mods、players、packs、performance、files、tasks、notifications，随后启动通知监控 `startNotificationMonitor()`。
9. **带 token 的根路径自动登录**：`GET /?token=...` 校验通过后写 Cookie 并 302 到 `/`，token 不留在浏览器历史。
10. **静态资源**：存在 `web/dist` 时托管并做 SPA 回退；不存在则提示先构建前端。
11. **统一错误处理**：结构化错误码；超过大小限制明确返回 413。
12. **启动对账**：
    - `evSystem('面板已启动')` 写入事件日志；
    - `sup.reconcile()` 接管面板外仍在运行的世界（详见第 7 节）；
    - `sup.sweepDeadWorlds()` 清理「状态写着在跑、进程其实没了」的世界；
    - `setTimeout(..., 3000)` 后执行 `sup.startAutostartWorlds()`，按 `autostart` 依次拉起世界（比等看门狗快）；
    - `ports.reconcile()` 清理幽灵端口登记。
13. **记录与清理**：写入一条「面板启动」任务；清理过期登录会话，之后每小时一次。
14. **`app.listen(host:port)`**：默认 `0.0.0.0:8081`，`requestTimeout` 放宽到 2 小时（备份/存档上传可能很大）。
15. **启动后台服务**：`startFrpService()`（面板通道 + 世界通道）、`startScheduler()`（定时任务）、`startPerformanceHistory()`（性能采样历史）。

信号处理：面板收到 `SIGTERM` / `SIGINT` 直接记录日志并退出，**不会结束正在运行的 Minecraft 世界**。

---

## 4. 看门狗：`server/src/watchdog.ts`

当环境没有 systemd 或需要额外兜底时，看门狗负责「面板活着 + 通道不掉 + 世界按需拉起 + 卡死自愈」。它**只通过面板的 HTTP API 操作**，不直接碰世界进程，避免和面板抢控制权。

- 启动后先静默 `BC_WATCHDOG_GRACE`（默认 45 秒），之后每 `BC_WATCHDOG_INTERVAL`（默认 60 秒）执行一轮 `tick()`。
- 每轮结束写心跳文件 `data/logs/watchdog.heartbeat`，日志在 `data/logs/watchdog.log`。

每轮 `tick()` 的顺序：

| 步骤 | 动作 |
|---|---|
| 0 | `POST /api/maintenance/sweep-dead`：让面板先把「进程不在了」的世界标记出来（含读取崩溃报告） |
| 1 | `GET /api/ping`：失败则累计连续失败次数；**必须连续失败 ≥ 2 次且端口确实无人监听**才拉起面板（`spawn node server/src/index.ts` 分离进程，输出追加到 `data/logs/panel.out`），等 15 秒后返回 |
| 2 | 首次登录换取 Cookie，供后续 API 调用 |
| 3 | `GET /api/frp/status`：若已配置且某条通道未运行，调用 `POST /api/frp/restart` 让面板重启该通道 |
| 4 | 遍历世界：`status === 'stuck'` 持续超过 2 分钟 → 先 `POST .../stop`（30 秒超时）→ 等 5 秒 → `POST .../start` |
| 5 | 其余世界：`autostart=true`、非 `intentionalStop`、状态为 `stopped`/`crashed`，且连续两次巡检都看到它没跑（首次巡检豁免）→ `POST .../start` |

---

## 5. 核心：一个世界的启动流程 `supervisor.start(id)`

集中在 `server/src/services/supervisor.ts` 的 `start(id, { wait?, signal?, successTopic? })`，整个函数包在实例级互斥锁 `withLock('instance:' + id)` 里，避免并发启动/停止同一世界。

### 5.1 启动前守卫

- 面板正在关闭（`panelShutdownRequested`）→ 拒绝启动。
- PID 文件指向的进程仍存活：状态是 `stuck` 则提示先停止；否则提示已在运行。
- 进入准备阶段，`startupPreparing.set(id, ...)` 记录当前阶段，前端据此显示阶段文案而不是「已停止」。

### 5.2 分步流程

| 步骤 | 阶段提示 | 实际动作 |
|---|---|---|
| 1 | 正在检查 Java 环境 | `ensureJava(cfg.mc, cfg.loader)`：按 MC 版本/加载器确定所需 Java 大版本；优先用世界配置的 `javaPath`，没有兼容版本时自动下载 Temurin 到 `data/jdk`。随后用 `selectCompatibleJava` 复核实际版本（防止迁移或系统更新后 `javaMajor` 与实际路径不符），有变化则写回 `config.json` |
| 2 | 正在检查服务端文件 | `validateInstall` → `planLaunch` 按加载器生成启动方案并列出必需产物（见 5.3），缺文件直接返回明确错误 |
| 3 | — | `I.writeProperties(id)`：**按面板配置重写 `server.properties`**（`server-port`、`query.port`、`rcon.port`、`rcon.password`、`enable-rcon=true`、`level-name` 及视野/难度/PVP 等属性项），旧文件备份为 `.bak`；没有 `eula.txt` 则写入 `eula=true`。幂等操作，保证 RCON 一定可用 |
| 4 | 正在准备 Paper 服务端文件 | 仅 Paper：`ensurePaperclipServerCache` 按面板镜像预热并校验 Paperclip 缓存 |
| 5 | 正在检查 Fabric 服务端依赖 | `ensureFabricApiSupport`：Fabric 世界补齐 Fabric API 等依赖 |
| 6 | 正在检查服务端组件 | `ensureSkinSupport`：为旧版本创建的世界补装服务端皮肤组件 |
| 7 | 正在准备性能采集组件 | `ensureSparkSupport`：按加载器补装 Spark 性能组件 |
| 8 | 正在启动 Minecraft 服务端 | `preparePerformanceAgent`：有 javac/jar 时生成性能采集 agent；组装 JVM 参数（`-Xms/-Xmx` + `jvmExtra` + agent）。Java 9+ 写入 `user_jvm_args.txt` 并以 `@user_jvm_args.txt` 引用；Java 8 直接内联参数。agent 参数保留为独立 argv，规避 Windows 下 `@argfile` 解析问题 |
| 9 | — | 删除残留的 `.stop-intent` 与 `server.pid` |
| 10 | — | `portOpen(cfg.port)` 检查游戏端口，被占用则报错让用户重新分配 |
| 11 | — | 打开（追加）`instances/<id>/logs/server.out`，`startTail(id)` 开始跟读；`spawn(javaPath, javaArgs, { cwd: serverDir, detached: true, windowsHide: true, stdio: ['pipe', logFd, logFd] })`；关闭父进程手里的 fd 并 `child.unref()` |
| 12 | — | 进程拿到 PID 后：登记到内存 `procs`、写 `server.pid`、`attachOutput(child, id)` 挂接 stdout/stderr 与退出处理、`saveState` 为 `starting`（记录 `pid`、`startedAt`、`phase: 正在启动`） |
| 13 | — | `void applyGamerulesWhenReady(id, pid)` 异步轮询 RCON，就绪后下发游戏规则（见第 6 节） |
| 14 | — | 写启动事件 `evStart`，清除准备阶段标记 |
| 15 | — | 若 `wait === false`（API、autostart、看门狗）到此直接返回 `{ ok, pid }` |
| 16 | — | 否则进入等待循环：每秒检查一次，最多 10 分钟；进程中途消失则用 `detectFailure` 从本次启动后的输出判断原因并标记 `crashed`；检测到就绪（`detectPhase` 为 `running` 或 state 已变 `running`）即返回成功；超时返回「世界启动超过 10 分钟仍未就绪」 |

### 5.3 五种加载器的启动方案（`server/src/launcher/index.ts`）

| 加载器 | 启动产物 | 启动参数形态 |
|---|---|---|
| vanilla | `minecraft_server.jar` | `-jar minecraft_server.jar nogui` |
| paper | `paper.jar` | `-jar paper.jar nogui` |
| fabric | `fabric-server-launch.jar` | `-jar fabric-server-launch.jar nogui` |
| neoforge | `libraries/net/neoforged/neoforge/<ver>/` 下的 `unix_args.txt`（Linux）/ `win_args.txt`（Windows） | `@unix_args.txt nogui` |
| forge | 1.17+ 用 `libraries/net/minecraftforge/forge/<mc>-<ver>/` 下的 `unix_args.txt` / `win_args.txt`；1.16.5 及更早用 `forge-<mc>-<ver>.jar` | `@unix_args.txt nogui` 或 `-jar forge-*.jar nogui` |

### 5.4 进程输出与退出处理

`attachOutput(child, id)` 做两件事：

- `stdout` / `stderr` → 按行推入该世界的内存控制台缓冲（页面实时看到）。
- 监听 `exit`：从 `procs` 移除、停止 tail、删除 `server.pid`。**判断是否崩溃**：没有 `.stop-intent` 且退出码非 0 → `crashed`，优先读取服务端崩溃报告（6 小时内最新），其次用日志特征 `detectFailure` 推断原因，写入 `lastError` 并发崩溃事件；否则记为正常停止并发停止事件。

`detectFailure` 能识别的典型原因包括：Java 版本过低、缺少模组依赖、模组加载失败、端口被占用、内存不足（OutOfMemoryError）、未同意 EULA 等。

---

## 6. 就绪判定与 gamerules 下发

这里有三条并行的「就绪线索」，各司其职：

1. **`startTail(id)`（每秒）**：从 `logs/server.out` 初始偏移处持续读取新增字节，按行推入控制台缓冲，同时解析 `xxx joined the game` / `left the game` 写玩家进退事件。一旦读到 `Done (Xs)!` 且状态仍为 `starting`/`stopped` → 落盘 `status: running`、`phase: 服务端已就绪`，并发出 ready 事件。这一步保证即使 `start()` 的等待超时或 API 早已返回，状态最终也会变成 running。
2. **`start()` 的等待循环**：用 `detectPhase()` 只看最近一次 `Starting ...` 之后的日志，避免上一轮的 `Done` 误判；`Starting` / `Stopping` / `Done` / `Preparing spawn area: N%` 决定 `starting` / `stopping` / `running` 与进度。
3. **`applyGamerulesWhenReady(id, pid)`**：进程起来后每 2 秒尝试 `RCON list`，最长等 10 分钟；RCON 能响应说明主线程已在运行，此时把 `config.json` 里的 `gamerules` 下发一次。它不再依赖日志里的 `Done` 文本（tail 分块读文件可能把一行拆到两次读取里而匹配不到），也能覆盖 `wait:false` 的启动路径；10 分钟仍不通会打警告日志。世界因此**不需要用户手动再保存一次规则**。

游戏规则下发的细节：

- 面板内部键（如 `spawn_phantoms`）经 `gameruleName()` 翻译为原版规则名（`doInsomnia`）再发送 `gamerule <name> <true|false>`。
- 原版对不存在的规则不会让 RCON 报错，而是把 `Unknown game rule` 当普通响应返回；因此响应中出现 `unknown/incorrect/does not exist/未知/不存在` 会被记为失败。
- 连接层错误（拒绝连接、超时、密码错误等）意味着后续命令也不可能成功，**立即把剩余规则标记失败并中止**，不把保存请求卡在多次超时上。
- 失败的规则汇总成一条警告日志，附上 RCON 原始响应。
- **世界运行中保存配置**：`PUT /api/instances/:id` 发现 `gamerules` 有变化才调用 `applyGamerules`，并把 `{ applied, failed }` 返回前端；前端据此提示「已下发 N 条」「部分失败」「下次启动生效」。
- **世界停止时保存配置**：规则只写进 `config.json`，下次该世界启动、RCON 就绪后由 `applyGamerulesWhenReady` 自动补发。

---

## 7. 停止、崩溃与面板重启接管

### 停止（`stop()`）

1. 先写 `.stop-intent`（看门狗看到它就不会再自动拉起）并把状态置为 `stopping`、`intentionalStop: true`。
2. 优先走 RCON 的优雅停服（保存世界后退出），超时再强杀；托盘「安全退出」使用 `safeOnly` 只允许优雅停服，失败则保留现场。

### 面板重启后的对账（`reconcile()` + `sweepDeadWorlds()`）

- 每次面板启动会清掉上一轮残留的 `intentionalStop` 意图（否则「手动停过一次」会让 `autostart` 永久失效）。
- 对每个世界读 `server.pid`：若进程存活且命令行符合 `java` + `nogui|unix_args` → **接管**：从 `logs/console.log` 恢复最近 3000 行历史，重新 `startTail`，再结合日志阶段与最近一次 ready 事件决定状态是 `running` 还是 `starting`；PID 指向别的程序则清理 PID 文件。
- `sweepDeadWorlds()`：状态为 `running`/`starting` 但进程已不在的世界，结合崩溃报告改写为 `crashed` 或 `stopped`，避免「面板显示在跑、其实早没了」。

### 面板启动时的自启动（`startAutostartWorlds()`）

- `boot()` 后 3 秒执行；遍历全部世界，跳过未开 `autostart` 或正在运行/启动/停止中的。
- 内存门槛分三档：可用内存 < `memoryMb × 0.9` 跳过（看门狗稍后再试）；< `× 1.05` 照常启动但警告；否则直接启动。
- 每个世界创建一个 `start` 任务，调用 `start(id, { wait: false })`，等待任务完成后同步一次 FRP，并**间隔 15 秒**再起下一个，避免几个整合包同时把内存吃满。

---

## 8. 日志与排错速查

| 现象 | 先看哪里 | 常见原因 |
|---|---|---|
| 面板打不开、`/api/ping` 不通 | `data/logs/panel.out`、`data/logs/boot.log` | 端口被占用、Node 版本低于 22.6、前端未构建 |
| `BlockCraft.exe` 直接弹窗报错 | 发布目录是否缺少 `runtime\node.exe` | 压缩包解压不完整 |
| 面板正常但世界起不来 | 界面阶段文案、`instances/<id>/logs/server.out`、`server.pid` | Java 版本不匹配、缺少加载器产物、端口被占用、模组依赖缺失、内存不足 |
| 游戏规则改了不生效 | 面板日志里的 gamerule 警告、`server.properties` 的 `enable-rcon` | RCON 未开启/密码不一致（启动前会自动重写）、服务端版本不支持该规则（如旧版没有 `fallDamage`） |
| 世界显示运行中但实际已退出 | 看门狗日志、`state.json` 的 `lastError` | 进程被系统杀掉；`sweepDeadWorlds` 与看门狗会修正 |
| 自启没生效 | `config.json` 的 `autostart`、`state.json` 的 `intentionalStop`、可用内存 | 未开启自启、内存不足被跳过、看门狗在两次巡检确认后才会拉起 |
| 面板重启后登录态丢失 | `data/logs/audit.jsonl`、`data/panel.json` | 令牌变化或会话过期（默认保留 720 小时） |

---

## 9. 常用命令

```bash
# 手动前台运行（构建前端后启动面板，可加 --watchdog）
bash bin/ubuntu.sh --no-browser --watchdog

# 后台常驻（幂等）
bash bin/start.sh
bash bin/boot.sh

# 只停面板，不停正在运行的世界
bash bin/stop.sh

# 更新源码并只重启面板（世界继续运行）
bash bin/hot-update.sh

# 安装 / 卸载 systemd 服务
sudo bash bin/install-systemd.sh
sudo bash bin/install-systemd.sh uninstall

# 单独启动看门狗
node --experimental-strip-types server/src/watchdog.ts

# 测试
pnpm test:server     # 服务端单测（含 gamerules 下发测试）
pnpm test            # 前端测试
```

更多页面说明、整合包导入、FRP、备份迁移与目录结构见 [项目使用手册](PROJECT_GUIDE.md)。