# 11 — Osmat 超集定位与 `osmat-runner` 原生集成演进架构

- **作者**：Tanner · **文档状态**：演进架构与现状台账（按 `v2.9.8` 源码核对）
- **终极目标**：**电脑启动一个 Osmat 就够了，手机启动一个 Osmat 也够了** — 将 Osmat 建设为 AgentHub 的完整超集，把原独立 `agenthub-runner` 融合为随 Osmat 托管的 `osmat-runner`，实现 PC 与手机双端单应用闭环。

---

## 1. 当前实现（基于源码）

Windows 桌面与 Web/Server 共用仓内 `vendor/agenthub`（npm workspace + Rust Runner，由 `agenthub-compat.json` 锁定同提交版本与 SHA-256，当前 `2.8.81`）：

- **子会话读取**。基于 AgentHub `6d30dae` 和 Osmat 原有嵌入适配，锁定本地适配提交 `2f4fe9ec1c40c24e65ae65d2e6e4ead2174d4b65`（`refs/osmat/embedded/2.8.81-subagents`，未发布到上游）。Codex 的子日志可能紧接父级元数据，只有派生来源和父线程 ID 都匹配时才接受继承链，从带父轮次归属的子任务开始读取。Claude Code 分支按实际子任务目录关联，只在子会话读取侧链，首次读取和增量刷新保持一致。客户端按工作站和会话 ID 关联标题与父级，预览不触发恢复；远端工作站需更新其实际运行的 Runner。
- **侧聊隔离**。交互参考 `openai/codex` 的 Side Chat 会话隔离策略。Web 向当前 Hub 或 Android 本机的 `POST /v1/sidechat` 提交最近六轮侧聊和本次问题；勾选引用时另附最近四条可见消息的文本，不附工具输出或隐藏思考。每次使用独立请求标识和取消信号，直接调用已配置的默认模型，工具列表为空，不写入主线程或主任务队列。侧聊只保存在当前会话视图的内存中。
- **单包捆绑与随启托管**。Tauri 和 Windows ZIP 携带 Hub、控制服务、Node.js、QuickJS、Windows 驱动、Runner 和各自的许可文件。宿主通过独立的 Win32 `FloorJobCage` 托管 Hub 与 Runner，支持 `--headless-tray` 启动并在退出时整树清理。
- **精确输入**。收到 Unicode 码点时，在 `browser` 的 `fill` 操作中传 `codePoints` 数组，例如 `["U+4E2D","U+6587"]`，省略 `text`。工具在本地构造字符串，填入后读取实际值并返回 `exactMatch`。提交前核对码点和读回结果。无效码点、空字符和矛盾的输入会在填写前被拒绝。
- **Codex 会话工具**。Windows 宿主向内置 Runner 传入 Node 和 `osmat-control.mjs` 的绝对路径。建会话或恢复前通过 `config/read` 读取目标 `cwd` 的实际配置。用户、受信任项目或请求中已有同名服务时沿用其设置，包括 HTTP 服务和 `enabled = false`。配置读取失败、缺少文件时跳过注入，Codex 自身的会话错误仍按原协议返回。
- **共享 App Server**。只为报告 Windows 且 `codexHome` 与当前主目录一致的本机共享连接合并会话级参数。新建会话可加载工具，恢复时仅在原线程未加载时补充。已加载线程沿用原工具集。多个客户端共享同一服务进程时，各自新建会话的设置互相独立。
- **普通 CLI**。在 Windows 本机执行器卡片选择"为 CLI 启用"。Osmat 将运行文件复制到 `OSMAT_HOME/control` 下的独立目录，再以原子替换方式写入 `CODEX_HOME/config.toml`，两者默认分别位于 `~/.Osmat` 和 `~/.codex`。Windows 端启动时更新已启用的旧版和缺件组件。卡片支持修复和移除，保留其他同名服务及用户禁用状态。开发构建也可用 `osmat-runner-native.exe codex-control status|enable|repair|remove` 管理。配置编辑使用 [toml_edit](https://github.com/toml-rs/toml)，组件暂存使用 [tempfile](https://github.com/Stebalien/tempfile)，版本比较使用 [semver](https://github.com/dtolnay/semver)。
- **使用范围**。新开 CLI 后用 `/mcp` 检查。Codex CLI 0.174.0 下，默认写入 `omit_tools_from = ["code_mode", "deferred"]`。控制服务提供五项工具：`control_status`、`desktop_inspect`、`desktop_act`、`browser` 和 `browser_upload`。终端审批规则仍适用。只读且审批策略为 `never` 的批处理任务可能拒绝需要批准的浏览器操作。移除普通 CLI 注册后，内置 Runner 仍能按会话添加工具。如需同时禁用，在同名用户配置下设置 `enabled = false`。
- **文件上传**。先通过 `browser` 快照核对目标网站、标签页和文件字段，再用 `browser_upload` 选择用户明确指定上传到该网站的文件。页面选中文件后即可读取内容，无需等到点击提交。回执不明时先核对页面，不重复提交。
- **检测连接**。`POST /v1/desktop/control-status` 并行执行组件自检和已连接线程检查。桌面和浏览器各有 15 秒检测时限。Hub 通过本机鉴权的 `GET /api/codex-control` 请求 Runner 在实际线程上调用 `mcpServerStatus/list`。选中其他工作站、没有已连接会话、多条会话待选择、禁用和部分工具加载均独立显示。组件或会话未就绪时返回 503 和分项结果。解锁后可在原会话重试 `control_status`。
- **浏览器与输入**。隔离浏览器使用 [Microsoft Playwright](https://github.com/microsoft/playwright) 的 `playwright-core` 驱动本机 Chrome 或 Edge。可通过 `OSMAT_CONTROL_BROWSER` 指定浏览器 exe 绝对路径，未设置时依次查找 Windows App Paths 和常见安装路径。每个控制进程独享临时配置。长页将 `nextOffset` 和 `snapshotId` 传给同一标签的 `snapshot`，省略偏移量可刷新。用 `scroll` 按 `ref` 定位或按 `deltaY` 滚动。页面变化后刷新引用，断线后用 `open` 重连。提交结果不明时先查回执。访问已有标签页或登录态需原连接。桌面 `set_value_uia` 必须提供字符串，明确传空字符串才清空。
- **防双 Runner 撞车**：`runner_runtime.rs` 与服务端 `AgentHubRunnerSidecarManager` 启动前探测 `127.0.0.1:4200`；若已有外部 Runner 运行，进入只读复用态（`external_running`），拒绝停止外部实例（`409 EXTERNAL_RUNNER_PROTECTED`），并提供迁移入口。
- **目录与登录收敛**：Runner 身份与绑定统一迁至 `~/.Osmat/runner/`（`osmat-home.ts`，支持 `/v1/desktop/osmat-runner/migrate-legacy` 从旧 `~/.agenthub/` 无损迁移，保留 `device_id`）；登录后经 `/v1/desktop/osmat-runner/auto-bind` 自动向本机 Runner 下发绑定。
- **原生 Rust `osmat-runner` crate**：`apps/desktop-win/crates/osmat-runner/`（`config.rs`、`discovery.rs`、`lib.rs`、`main.rs`、`process_probe.rs`、`remote_control.rs`）静态链接 `osmat-win-driver` 提供配置/探测/远控元数据，并构建 `osmat-runner-native.exe`。实际被管工作站守护进程仍由 `vendor/agenthub` 编译为 `runner/osmat-runner.exe`（`cargo build --locked --release --no-default-features --bin agenthub-runner`）。
- **本机会话与远程操控**：`routes-agenthub-v3.ts` 提供 `/v1/osmat-runner/local-sessions` 与 `/v1/osmat-runner/models`，由内置 ACP 桥暴露本机 Osmat 会话。远程操控当前由 `RemoteDesktopStage.tsx` 经已鉴权 `osmat-runner` 网关隧道接收 H.264 推流（旧版 runner 使用自适应 JPEG 增量帧），无需单独配置端口、设备码或 PIN（详见 [10-DEVICE-TELEMETRY-AND-REMOTE-DESKTOP.md](10-DEVICE-TELEMETRY-AND-REMOTE-DESKTOP.md)）。
- **防打扰与双向跨端互控**：`routes-agenthub-v3.ts` 提供 `/v1/desktop/presence`，`fcm-push.ts` 支持 `suppressWhenPcActive`（PC 活跃时抑制手机重复 FCM）。`cross-device-bridge.ts` 与 `AndroidCrossDeviceBridge.kt` 提供可开关的跨端工具（`pc_list_devices` / `pc_control` / `remote_phone_list` / `remote_phone_control`）。Android 端 `OsmatKeepAliveService` 默认 `DEFAULT_PERSISTENT_KEEPALIVE = false`（零常驻通知栏图标），用户开启后才维持前台常驻通知与 `NativeAgentHubKeepAliveStream` 原生上游 SSE 保活流。

---

## 2. 按模块落地状态清单

| 阶段 | 涉及路径 | 核心内容 | 状态 |
| :-: | :--- | :--- | :-: |
| **右侧栏遥测与远控** | `apps/web/src/components/{ContextHostTelemetryCard,RemoteDesktopOverlayHost,OsmatContextSidebar}.tsx`<br>`apps/web/src/App.tsx` | 全局抬升 `useRemoteDesktopStore` 与远控浮层；右侧栏展示本机/远端硬件信息、Runner 状态与远程操控入口 | **已落地** |
| **P0（随启内置）** | `apps/desktop-win/src-tauri/tauri.conf.json`<br>`apps/desktop-win/src-tauri/src/{runner_runtime,host_runtime,lib}.rs`<br>`scripts/stage-agenthub-runner.mjs` | 打包 `resources/runner/osmat-runner.exe`；Rust `FloorJobCage` 随启、托盘保活、防撞车只读复用与 `--headless-tray` 开机自启 | **已落地** |
| **P1（目录与登录合一）** | `apps/server/src/{osmat-home,agenthub-runner-sidecar,agenthub-client,routes-agenthub-v3}.ts`<br>`apps/web/src/components/AgentHubRunnerSidecarCard.tsx` | 路径统一至 `~/.Osmat/runner/`（支持迁移 `~/.agenthub/` 保留 `device_id`）；复用已配置的 AgentHub 网关登录态自动配对（`/v1/desktop/osmat-runner/auto-bind`） | **已落地** |
| **P2a（原生 crate 与本地会话）** | `apps/desktop-win/crates/osmat-runner/`<br>`apps/server/src/routes-agenthub-v3.ts`（`/v1/osmat-runner/local-sessions`） | 原生 Rust `osmat-runner` crate 与 `osmat-runner-native.exe`；暴露本机 Osmat 会话与模型接口 | **已落地** |
| **P2b（远控与 Runner 深化）** | `apps/desktop-win/crates/osmat-runner/src/remote_control.rs`<br>`apps/server/src/cross-device-bridge.ts`<br>`apps/web/src/lib/remoteDesktopClient.ts` | Runner 隧道 JPEG 增量远控已落地；后端远控元数据探测与 URL 安全校验保留 | **已落地（隧道 JPEG）**；低延迟直连流与 Tailnet 快路径 **未落地** |
| **P3a（PC 活跃态防打扰）** | `apps/server/src/fcm-push.ts`<br>`apps/server/src/routes-agenthub-v3.ts`（`/v1/desktop/presence`）<br>`apps/web/src/components/SettingsNotificationsPanel.tsx` | `/v1/desktop/presence` 与 `suppressWhenPcActive` 智能门控 | **已落地** |
| **P3b（手机闭环与跨端互控）** | `apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/agenthub/{NativeAgentHubKeepAliveStream,AndroidCrossDeviceBridge}.kt`<br>`apps/server/src/cross-device-bridge.ts`<br>`apps/web/src/components/SettingsCrossDevicePanel.tsx` | 可选常驻保活流（默认关常驻通知）与双向跨端工具（`pc_*` / `remote_phone_*`） | **已落地** |
| **P4（去 Node 与旧端退场）** | `scripts/bundle-desktop-hub.mjs`<br>`scripts/release-sync.mjs`<br>`apps/desktop-win/`、`agenthub-compat.json` | 短期随包内嵌 `node.exe`（消除预装 Node.js 门槛） | **短期已落地**；长期把 `:4390` 控制面下沉 Rust、用原生 crate 取代 `vendor/agenthub` 二进制与退役独立 AgentHub **规划中** |

---

## 3. 尚未落地的剩余目标（P2 尾项与 P4 长期）

1. **完全合入原生 Rust Runner**：将 `vendor/agenthub` 编出的 `agenthub-runner` 进程进一步吸收或替换，消除单独的 `vendor/agenthub` 锁文件与双进程/双二进制维护。
2. **低延迟直连远控与 Tailnet 快路径**：若需要超越 Runner 隧道 JPEG 帧率的实时视频流，需另行引入并接入自建低延迟传输或 Tailnet 直连快路径。
3. **桌面端彻底去 Node 化（P4 长期）**：目前安装包已内嵌便携 `node.exe`；长期目标是将 `apps/server` 桌面必需控制面路由下沉至 Rust `osmat-desktop` / `osmat-runner`。
4. **独立 AgentHub 退场判据**：在主力工作站（Windows / Linux）长期稳定运行、全部外部 CLI 接管/审批/洞察/远控回归通过、且手机端 Osmat 独立承接日常远程协作后再评估退役独立 AgentHub 客户端与 `agenthub-compat.json`。

---

## 4. 架构红线与风险防线

1. **防双 Runner 撞车**：同一台机器不允许同时运行两个绑定同一 `device_id` 的 Runner；启动前强制探测端口并只读复用外部实例。
2. **桌面常驻内存纪律**：窗口关闭退入托盘后销毁 WebView2 渲染进程（`lib.rs` `win.destroy()`），仅保留 Rust 壳、Hub 与受管 Runner。
3. **开源溯源与 MIT 合规**：始终保留上游 [xiaoran7/agenthub](https://github.com/xiaoran7/agenthub)（MIT）归属声明。
4. **安全边界零退化**：Magpie 严守只读边界（禁触 `:3430`）；远控 URL 校验硬禁第三方公共中继与公共 STUN、零明文 PIN 落盘；自动化操控受 Windows 安全门（`safety_gate.rs` / `SelfSet`）与 Android `CashierHardFence` + StrongBox/TEE 验签保护。
