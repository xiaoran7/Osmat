# 11 — Osmat 超集定位与 `osmat-runner` 原生集成演进架构

- **作者**：Tanner · **文档状态**：战略架构设计与落地路线图（`v2.6.4` 已落地 P0 + P1 单点自动绑定 + P2a/P2b 远控复用 Runner + P3a/P3b 双向跨端互控与原生后台保活）
- **终极目标**：**电脑启动一个 Osmat 就够了，手机启动一个 Osmat 也够了** — 将 Osmat 建设为 AgentHub 的完整超集，把原独立 `agenthub-runner` 逐步原生融合为随 Osmat 自动启动的 `osmat-runner`，最终实现 PC 端与手机端双端单应用闭环。

---

## 1. 战略定位：为什么是超集与单入口收敛

当前多端协作存在"双套工具并存"的割裂感：
- **PC 端现状（4 个分散进程 + 2 套配置目录 + 2 次登录）**：
  1. `osmat-desktop.exe`（Tauri v2 壳 + `osmat-win-driver`）；
  2. 系统 `node.exe` 运行的 `hub/osmat-hub.mjs`（`:4390`，仍要求本机预装 Node.js）；
  3. 独立下载/管理的 `agenthub-runner.exe`（`:4200`，读写 `~/.agenthub/{identity,device,binding}.json`，且 `tauri.conf.json` 当前尚未将其打入 Windows 安装包）；
  4. 外部手动启停的 `OpenUU` 远程桌面宿主服务。
- **手机端现状**：虽然 `Osmat Android` 已内置 Termux、Shizuku、FCM 推送与 OpenUU 远控，但部分能力仍把 AgentHub 视作"外挂子站"，导致设备状态、远控入口与跨端防打扰未完全统一。

**终态目标（单应用闭环）**：

| 维度 | 现状（分散协作） | 终态（Osmat 超集单入口） |
| :--- | :--- | :--- |
| **PC 端进程体验** | Osmat + Node Hub + `agenthub-runner` + OpenUU 分散管理 | 启动 **一个 Osmat** 即自动拉起 `osmat-runner`（随 Osmat 启动，关窗退托盘 `< 20 MB` 常驻保活，退出原子清场） |
| **PC 端登录与目录** | `~/.Osmat/` 与 `~/.agenthub/` 双目录；网页登一次，`:4200` 再绑一次 | 统一 `~/.Osmat/runner/`（自动无损迁移旧 `~/.agenthub/`），**一次登录同时完成客户端认证与本机节点绑定** |
| **被管会话范围** | Runner 仅暴露外部 CLI（Claude Code / Codex / Antigravity） | 既管全部外部 CLI，又把 **PC 端 Osmat 自己的本地会话** 暴露给手机实时接管 |
| **硬件信息与远程桌面** | 埋在 AgentHub 首页按钮中，旧 Runner 缺 `system` 动作 | 右侧栏全舞台常驻展示实时 CPU/内存/磁盘/电源与一键远程桌面；`osmat-runner` 原生内置 `osmat-win-driver` 遥测与 OpenUU 宿主托管 |
| **手机端体验** | 仍需在 AgentHub Web/PWA、Osmat 与远控 App 间切换 | 启动 **一个 Osmat Android** 即覆盖：本地对话 + 多机 CLI/Osmat 会话 + Snug 单窗口远程桌面 + 统一 FCM 智能防打扰推送 |

---

## 2. 现状代码深度盘点：哪些地方必须改（8 大实测缺口）

对照当前仓库真实代码，以下 **8 项缺口** 决定了从"外挂 Sidecar"迈向"原生 `osmat-runner` 超集"必须补齐的改造面：

| # | 现状模块 | 实测问题 / 阻断原因 | 改造目标 |
| :-: | :--- | :--- | :--- |
| **G1** | `apps/desktop-win/src-tauri/tauri.conf.json` + `scripts/stage-agenthub-runner.mjs` | `stage-agenthub-runner.mjs` 已把验签二进制放入 `src-tauri/binaries/`，但 `tauri.conf.json` 仅打包 `resources/hub/*`，**安装包并未内置 Runner** | 在 `tauri.conf.json` 正式声明 `externalBin` / `resources` 打包 `osmat-runner`，做到开箱即用 |
| **G2** | `apps/server/src/agenthub-runner-sidecar.ts` + `apps/desktop-win/src-tauri/src/host_runtime.rs` | 当前 Runner 作为 `node osmat-hub.mjs` 的孙进程启动，依赖 `OSMAT_AUTO_START_RUNNER=1` 且不在 Rust 一级监管下；关窗释放 WebView2 时缺乏独立健康探针与指数退避自愈 | 将 `osmat-runner` 生命周期托管上收至 Rust `host_runtime.rs`（独立 `FloorJobCage` 原子清场、随 Osmat 启停、托盘态保活、断线退避重启） |
| **G3** | `apps/server/src/agenthub-runner-sidecar.ts`（`~/.agenthub/`） + `osmat-home.ts`（`~/.Osmat/`） | Runner 身份与绑定文件仍在 `~/.agenthub/{identity,device,binding}.json`，与 `~/.Osmat/` 割裂；用户在 Osmat 登录云端网关后仍需另行绑定 Runner | 统一存储至 `~/.Osmat/runner/`（启动时只读兼容并引导无损迁移旧 `~/.agenthub/` 保留 `device_id`）；Osmat 登录后经本机安全通道一键完成 `osmat-runner` 网关配对 |
| **G4** | `apps/desktop-win/crates/win-driver/src/system_telemetry.rs` + 远端 `/v3/remote/runners/:id/system` | 本机已通过 `osmat-win-driver` 实现纯 Win32 实时采样，但跨机查看时若对方还是旧版 `agenthub-runner` 会报 `unsupported_insights_action` | 原生 `osmat-runner` 直接静态链接 `osmat-win-driver` crate，零子进程开销原生提供 `system` 硬件指标与安全门禁 |
| **G5** | `apps/web/src/components/RemoteDesktopStage.tsx` + 本机 OpenUU 宿主 | 右侧栏已完成实时硬件信息与远程桌面直达入口（`ContextHostTelemetryCard`），但 PC 端 OpenUU 宿主进程仍需人工单独安装/启停 | `osmat-runner` 集成 OpenUU 宿主状态监督、可选自动随启与 9 位设备码只读同步（严守零明文 PIN 与零公共中继红线） |
| **G6** | `apps/server/src/product-store.ts` + `apps/web/src/state/useAgentHubStore.ts` | 手机在 AgentHub 模式下只能看到外部 CLI 会话，**看不到 PC 端 Osmat 自己开启的本地对话会话** | `osmat-runner` 将本机 Osmat `@osmat/harness` 会话作为一等 `agent: "osmat"` 提供方注册到会话发现树，实现 PC 本地对话与手机端无缝接力 |
| **G7** | `apps/desktop-win/src-tauri/src/host_runtime.rs`（`resolve_node_binary`） | 桌面端启动 `osmat-hub.mjs` 仍强依赖用户系统预装 Node.js 22+，非开发者电脑首启存在门槛 | 短期：安装包可选内嵌精简 Node Runtime；中长期：将 `:4390` 本地控制面核心路由逐步下沉至 Rust（与 `osmat-runner` 合并为单进程本地守护服务） |
| **G8** | `apps/android-edge/` + `apps/server/src/fcm-push.ts` + 跨端通知 | 电脑正在前排活跃使用时，手机仍可能重复响 FCM；手机端已具备 `LoopbackControlServer` + Termux + Shizuku 但尚不能作为可选移动节点被 PC 调度 | 联动 PC `DeviceSystemSnapshot.activityState` 实现"人前静默、离席推手机"智能防打扰；规划可选 `osmat-runner (mobile)` 让 PC 经审批调用手机能力 |

---

## 3. 分阶段演进路线图（P0 -> P4，零中断平滑替代）

> **核心原则**：每一阶段独立可验收、向后兼容现有云端 AgentHub 中继与尚未升级的工作站，严禁"大爆炸重写"导致日常开发断流。

### P0 — 随 Osmat 自动启动与安装包内置（立即着手）

1. **统一命名与安装包内嵌**：
   - 将受管二进制统一对外命名为 `osmat-runner`（过渡期底层仍由 `agenthub-compat.json` SHA-256 锁定验证过的 Rust Runner 构建产物，支持 `osmat-runner.exe` 优先、回退探测 `agenthub-runner.exe`）。
   - 修改 `apps/desktop-win/src-tauri/tauri.conf.json`，将 `binaries/osmat-runner-*` 纳入打包清单，确保安装版 `Osmat` 自带 Runner。
2. **Rust 一级生命周期监管（随 Osmat 启动）**：
   - 在 `apps/desktop-win/src-tauri/src/host_runtime.rs` 新增 `osmat_runner` 守护模块（独立 `FloorJobCage`），随 `osmat-desktop` 启动自动拉起：
     - **防撞车红线**：拉起前先探 `127.0.0.1:4200/api/status` 与互斥锁；若检测到用户手工启动的旧版 `agenthub-runner`，自动进入只读复用态（`external_running`），绝不抢端口或触发同一 `device_id` 双连互踢，并在 UI 提示一键迁移关闭旧进程。
     - **托盘常驻模式**：支持 Windows 开机静默托盘自启（`--headless-tray`），仅维持 Rust 托盘 + `osmat-runner`（不创建 WebView2，总内存保持 `< 20 MB` 级），让手机随时随地连回电脑。
     - **优雅清场**：用户点击"彻底退出 Osmat"时，通过 `FloorJobCage.terminate()` 在 `< 2 ms` 内同步清理 `osmat-hub` 与 `osmat-runner`，零孤儿进程。
3. **前端控制面与设置对齐**：
   - 在"设置 -> 桌面与关于"新增开关：**随 Osmat 自动启动 `osmat-runner`**（已绑定网关时默认开启）、**开机静默进入托盘保持工作站在线**；
   - 在右侧辅助侧栏 `ContextHostTelemetryCard` 与 `AgentHubRunnerSidecarCard` 中展示 `osmat-runner` 实时状态（在线 / 外部复用 / 未绑定）与一键启停。

### P1 — 身份、配置与单次登录合一（消灭 `~/.agenthub` 割裂）

1. **目录收敛至 `~/.Osmat/runner/`**：
   - 统一存放 `identity.json`、`device.json`、`binding.json`、`workspaces.json` 与日志；
   - 首次启动若 `~/.Osmat/runner/` 为空而 `~/.agenthub/` 存在，提供一键无损复制迁移（保留原 `device_id` 与网关配对，避免手机端出现重复幽灵设备）。
2. **单点登录自动配对（Zero Double-Login）**：
   - 用户在 Osmat 设置中登录云端网关后，服务端通过本地回环受权接口自动向 `osmat-runner` 下发/写入绑定令牌并热重载连接；
   - 彻底告别"Osmat 登一次、再去浏览器打开 `:4200` 扫/输一遍"的双重操作。
3. **协议双栈兼容**：
   - 保持 100% 兼容 AgentHub Remote v3 线协议与 `@xiaoran7/agenthub-remote-core`，使已切到 `osmat-runner` 的电脑与仍跑旧 `agenthub-runner` 的电脑可在同一列表无缝混排。

### P2 — 原生 Rust `crates/osmat-runner` 与核心能力超越 AgentHub

在 `apps/desktop-win/crates/` 新增独立 Rust crate `osmat-runner`（完整保留 `xiaoran7/agenthub` MIT 开源溯源声明），把外部黑盒二进制演进为 Osmat 原生一等引擎：

1. **原生合入 `osmat-win-driver`**：
   - 直接库级复用 `system_telemetry.rs`（实时 OS / CPU / 内存 / 磁盘 / 电源 / 用户空闲秒数），彻底消灭跨机 `unsupported_insights_action`；
   - 直接复用 11 级桌面安全门（禁控 KeePassXC / UAC / 密码窗、PrintWindow、UIA 观测），支持经手机审批后的受控桌面自动化。
2. **Osmat 本地会话接入 Runner 发现树（关键超集能力）**：
   - 除发现并接管本机 Claude Code、Codex、Antigravity、Gemini CLI、OpenCode、Cursor 外，把本机 `@osmat/server` 的 SQLite 本地会话以 `provider: "osmat"` 暴露给 `osmat-runner`；
   - 效果：你在电脑上用 Osmat 聊到一半出门，打开手机 Osmat 即可继续无缝接管同一个会话，且共享工作区、检查点与 MCP 工具。
3. **Tailnet 直连快路径（可选零中继）**：
   - `osmat-runner` 在 `/hello` 中可选通告 Tailnet 直连地址；当 PC 与手机同处 Tailnet 且直连健康探测通过时，终端流、大文件与截图优先走 Tailnet 直连，离开内网自动无感切回公网云端中继。
4. **OpenUU 远程桌面宿主一体化监督**：
   - 由 `osmat-runner` 托管本机自建 OpenUU 宿主启停、自动采集只读 9 位设备码与自建路由健康度，右侧栏点"远程桌面"直通画面（严守硬禁 `1kb.ren` / `iroh.link` 公共中继与零明文 PIN 持久化红线）。
5. **多机用量洞察 + Magpie 遥测融合**：
   - `osmat-runner` 采集各机本地 CLI 用量并与全屏 `MagpieStage` 配额账本对齐，形成统一的个人 AI 算力与费用总览。

### P3 — 手机端 "启动一个 Osmat 就够了" 完整闭环

1. **全舞台一致入口（已完成第一步）**：
   - 右侧栏 `ContextHostTelemetryCard` 已支持在任意页面切换目标电脑、看实时硬件负载并一键进远程桌面；
   - 手机端继续强化 `RemoteDesktopStage` Snug 单窗口触控条、虚拟快捷键（`Ctrl+C` / `Esc` / `Tab` / 方向键）与语音输入直传。
2. **基于 PC 活跃态的智能通知路由（防双端骚扰）**：
   - 云端推送（`OsmatPushManager` + `fcm-push.ts`）结合目标工作站最近 `activityState`：
     - PC 处于 `active` 且 Osmat 窗口前台聚焦 -> 优先走 PC 桌面轻提示，手机端可选静默免打扰；
     - PC 处于 `idle` 或锁屏 -> 自动升格为手机高优 FCM 非驻留弹窗，点击通知直达对应审批卡片或远端会话。
3. **离线缓存与弱网秒开**：
   - 手机端持久化最近会话列表与最后同步消息快照，电梯/地铁切换网络时先秒开只读上下文，恢复后按 `seq` 增量补齐。
4. **可选 Phone-as-a-Node（反向移动端节点）**：
   - 将 `apps/android-edge` 现有的 `LoopbackControlServer` + `OnDeviceAgentRunner` + 内置 Termux + Shizuku 封装为可选移动端 `osmat-runner`（默认关闭，需手动授权开启）；
   - 开启后电脑端 Osmat 可在 `CashierHardFence` 与 StrongBox 验签保护下，远程调用手机端文件、通知或受控自动化脚本。

### P4 — 桌面端去 Node 化与独立 AgentHub 平滑退役

1. **桌面端摆脱系统 Node.js 依赖**：
   - **短期方案（低风险）**：在 Windows 安装包内可选打包精简版便携 Node 运行时或 `node --experimental-sea`，保证零环境预装直接双击运行；
   - **长期方案（终态）**：将 `apps/server` 中桌面端必需的本地控制面路由（会话存储、文件浏览、模型代理、MCP 转发）逐步合并入 Rust `osmat-desktop` / `osmat-runner`，PC 端真正收口为 **单二进制 + 单进程树**。
2. **云端中继演进（`agenthub-server` -> `osmat-relay`）与退场判据**：
   - 保持在役云端中继零停机；待以下条件全部满足后再退役独立 AgentHub 客户端与 `agenthub-compat.json` 外部锁：
     1. 所有主力工作站（Windows / Linux）已稳定运行原生 `osmat-runner` 满 30 天无断连/漏审批；
     2. PC 端本地会话发现、外部 CLI（Claude Code / Codex / Antigravity）接管、多机洞察、审批/提问与 OpenUU 远控全部 100% 回归通过；
     3. 手机端 Osmat Android 独立承接全部日常远程协作、FCM 推送与远控，不再需要打开独立 AgentHub Web/PWA。

---

## 4. 按模块代码改动清单（施工地图）

| 阶段 | 涉及路径 | 核心改造项 | 状态 |
| :-: | :--- | :--- | :-: |
| **已落地（右侧栏远控）** | `apps/web/src/components/ContextHostTelemetryCard.tsx`<br>`apps/web/src/components/RemoteDesktopOverlayHost.tsx`<br>`apps/web/src/components/OsmatContextSidebar.tsx`<br>`apps/web/src/App.tsx` | 全局抬升 `useRemoteDesktopStore` 与远控浮层；右侧栏全舞台展示本机/远端实时硬件信息、Runner 状态与一键远程桌面入口 | **已完成 (v2.6.3)** |
| **P0（随启内置）** | `apps/desktop-win/src-tauri/tauri.conf.json`<br>`apps/desktop-win/src-tauri/src/runner_runtime.rs`<br>`apps/desktop-win/src-tauri/src/host_runtime.rs`<br>`apps/desktop-win/src-tauri/src/lib.rs`<br>`scripts/stage-agenthub-runner.mjs` | `tauri.conf.json` 内置打包 `resources/runner/osmat-runner.exe`；Rust 一级 `FloorJobCage` 随启/托盘保活/防撞车复用；新增 Tauri IPC 启停与 HKCU 开机静默托盘自启 | **已完成 (v2.6.3)** |
| **P1（目录与登录合一）** | `apps/server/src/osmat-home.ts`<br>`apps/server/src/agenthub-runner-sidecar.ts`<br>`apps/server/src/agenthub-client.ts`<br>`apps/server/src/routes-agenthub-v3.ts`<br>`apps/web/src/components/AgentHubRunnerSidecarCard.tsx` | 配置路径统一迁至 `~/.Osmat/runner/`（一键无损迁移 `~/.agenthub/` 保留 `device_id`）；复用 `platform.example.com` 账号单点登录后自动向本机 `osmat-runner` 完成一次性绑定码配对（`/v1/desktop/osmat-runner/auto-bind`） | **已完成 (v2.6.4)** |
| **P2a（原生 crate 基座）** | `apps/desktop-win/crates/osmat-runner/`<br>`apps/server/src/routes-agenthub-v3.ts` (`/v1/osmat-runner/local-sessions`) | 新建原生 Rust `osmat-runner` workspace crate（静态链接 `osmat-win-driver` 原生硬件遥测与本地多 CLI 根目录发现 + `osmat-runner-native` CLI）；暴露本机 Osmat 会话发现接口 | **已完成 (v2.6.3)** |
| **P2b（远控复用 Runner 与中继深化）** | `apps/desktop-win/crates/osmat-runner/src/remote_control.rs`<br>`apps/server/src/cross-device-bridge.ts`<br>`apps/web/src/lib/remoteDesktopClient.ts` | 远程操控全面复用 `osmat-runner` 与 `platform.example.com` 非敏通告（自动同步设备码与自建/Tailnet 路由，UI 统一命名"远程操控"）；原生 WS 隧道与原生 ACP 接管 PC Osmat 会话持续演进 | **部分完成 (v2.6.4)** |
| **P3a（PC 活跃态防打扰）** | `apps/server/src/fcm-push.ts`<br>`apps/server/src/routes-agenthub-v3.ts` (`/v1/desktop/presence`)<br>`apps/web/src/components/SettingsNotificationsPanel.tsx` | 新增 `/v1/desktop/presence` 与 `suppressWhenPcActive` 智能门控：电脑活跃时自动跳过手机重复 FCM，离席空闲恢复推送，显式测试不静默 | **已完成 (v2.6.3)** |
| **P3b（手机全闭环与双向跨端互控）** | `apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/agenthub/{NativeAgentHubKeepAliveStream,AndroidCrossDeviceBridge}.kt`<br>`apps/server/src/cross-device-bridge.ts`<br>`apps/web/src/components/SettingsCrossDevicePanel.tsx` | Android 原生前台常驻保活与上游 SSE 缓冲重放；原生集成可开关的双向跨端 Tool（手机操控同账号电脑 `pc_list_devices`/`pc_control`、电脑操控同账号手机 `remote_phone_list`/`remote_phone_control`）与 `platform.example.com` 移动节点中继 | **已完成 (v2.6.4)** |
| **P4（去 Node 与旧端退场）** | `scripts/bundle-desktop-hub.mjs`<br>`apps/desktop-win/`<br>`agenthub-compat.json` | 消除系统 Node.js 外部依赖；云端中继升级为 `osmat-relay` 并安全解除外部 Runner 强耦合 | 规划中 |

---

## 5. 架构红线与风险防线（迁移期严禁突破）

1. **防双 Runner 撞车与掉号**：同一台机器绝不允许同时运行两个绑定同一 `device_id` 的 Runner；启动前强制端口探测 + 文件锁 + 外部只读复用。
2. **桌面常驻内存纪律**：窗口关闭退入托盘后必须销毁 WebView2 渲染进程，仅保留 Rust 壳与轻量 `osmat-runner`，防止 15.3G RAM 开发机内存膨胀。
3. **开源溯源与 MIT 合规**：在 `README.md` 与 `osmat-runner` 模块头始终保留上游 [xiaoran7/agenthub](https://github.com/xiaoran7/agenthub)（MIT）与 [onekb/OpenUU](https://github.com/onekb/OpenUU)（MIT）归属声明。
4. **安全边界零退化**：
   - Magpie 始终严守只读边界（绝不触碰控制面端口或重启在线服务）；
   - OpenUU 始终硬锁禁用第三方公共中继与公共 STUN、零明文 PIN 落盘；
   - 自动化操控始终受 Windows 11 级安全门（KeePassXC / UAC 禁控）与 Android `CashierHardFence` + StrongBox 验签保护。
