# Osmat 真实待办清单 (TODO.md)

本文件遵循**零模拟、零硬编码、未做即明示**原则：尚未真实落地的能力在生产路径统一返回 `501 NOT_IMPLEMENTED` 或 `503` 明确错误码，绝不返回伪造数据或模拟轨迹。

---

## 会话闪屏与同步审计（2026-12-18，2.9.5 已回归）

使用 Chrome 155、独立 Windows WebView2 159 逐帧回放 2.9.4 的触发顺序。受控回放使用脱敏数据。另用 WebView2 加载本机真实会话，在网关列表和事件流挂起、恢复及刷新时观察正文和选中项。

### 正文与侧栏

- [x] **旧历史覆盖实时消息。** 挂起历史请求，先投递 `item/completed`，再放行旧响应和追平的快照。此前回复数为 8 → 9 → 8 → 9，修复后为 8 → 9 → 9 → 9，末条节点复用。补测首轮请求前已收到增量、同帧旧快照与预热游标。
- [x] **启动二次加载。** 保留上次选择，清空启动配置缓存，正文出现后才返回配置。8 条回复持续可见。首次配置补齐保留连接，已知账号或网关变化清理旧缓存与请求。
- [x] **历史裁剪导致整组重建。** 展开末轮工具，在缺少 ID 的快照中删除并恢复首轮一条工具。8 条回复节点全部复用，工具保持展开。单测覆盖整轮裁剪、重复内容及本机与云端游标交接。
- [x] **目录截断导致行丢失。** 2 条绑定和 3 条发现会话遇到部分目录时仍为 5 行，完整目录可恢复到 2 行，完整空目录可清除旧候选。Runner 测试覆盖空数组、1024 条、超出条数和 960 KiB 两种截断。
- [x] **筛选错位。** 在 1440 × 900 回放中，Codex 两行和 Claude Code 三行各自保持筛选，部分目录到达时首行纵坐标维持 232 像素，选中项和节点保持一致。
- [x] **旧消息估高引起阅读位置跳动。** WebView2 切换 A → B → A，原先滚动位置从 420 变为 170。按实际高度排版后回到 420。裁剪上方工具时，阅读行纵坐标保持 233 像素。
- [x] **归档行短暂出现。** 实测轻量绑定缺少原生归档标记。待首批本机目录确定后，已归档记录始终留在普通列表之外，另一个未归档会话保持选中。

### 网关与离线恢复

- [x] **网关选择。** 使用本机同一绑定只读访问内网，列表、详情、目录、事件流均返回 200。故障注入覆盖内网断连时切回公网、保留事件游标和回放代次、冷却后回探、鉴权失败及写请求单次发送。
- [x] **本机先显示。** 挂起云端请求，独立读取本机列表、目录、详情和历史。两条真实会话分别显示 9 和 15 条回复，释放云端请求后继续刷新，正文出现后均未观测到空白帧。
- [x] **离线恢复。** 单测覆盖零游标、仅本机快照、超时、同机别名、缺失的云端绑定和恢复后按完整列表更新。已结束轮次在迟到的运行状态和旧快照到达后保持完成。

## P0 — 真机与实网闭环验收

### 1. `dev.tanner.osmat` 内置 Termux 真机冷启验收与可选 `x86_64` 构建
- **现状**：Android 端锁定 `targetSdk = 28` 并移除外部 `com.termux` IPC，内置 `bootstrap-aarch64.zip` 已裁剪至 `37.83 MB`（95 个运行时包，408 个 ELF64 `DT_NEEDED` 零缺失，`RUNPATH` 指向 `/data/data/dev.tanner.osmat/files/usr/lib`）。
- **待办**：在未装外部 Termux 的 ARM64 真机全新安装 `arm64` APK，验收首次自动解压 `$PREFIX` 并跑通 `bash`/`pkg`/`git`/`curl`/`ssh`；模拟器按需执行 `build-osmat-termux-bootstrap.ps1 -Arch x86_64`。

### 2. Osmat Agent 与 AgentHub Remote v3 验收清单（2026-12-18）

Server、Android 与 Web 统一消费 `@xiaoran7/agenthub-remote-core@2.8.79`，覆盖 `/v1/auth/login`、`/v3/remote/*`、`fs_guard` 目录启动、审批、提问与控制权围栏。桌面通过 `AgentHubRunnerSidecarManager` 只读复用已有 `:4200` 实例。

自动化已覆盖四协议的签名及工具结果回放、切分支和冷缓存重开、Android 160 条裁剪、归档回执乱序与切账号、委派超时和网关 SQLite 回执查询。下列勾选项留给真实宿主验收。每次记录日期、两端及网关提交、设备、模型、协议、实际结果与脱敏证据。

#### 双端归档

使用同一账号登录 Windows 和 Android，网关会话快照须带 `archives`。准备一条工作站会话和一条有工作站镜像的 Osmat 本机会话。

- [ ] 桌面单条归档，手机关闭抽屉后回到前台，恢复该会话。交换方向，覆盖批量选择和撤销。两端列表各只出现一条对应会话，原文和工作站文件可读。
- [ ] 手机断网归档并重启，桌面同时恢复另一条。重连后两项变更都生效。延迟桌面的归档回执，手机先恢复同一条，旧回执返回后两端均应保持已恢复。
- [ ] 账号 A 上传中切到 B，在 B 归档另一条。B 可立即同步。放行 A 的旧回执再切回 A，检查各自的归档列表、待发项及请求次数，已确认的修改只发一次。

#### 记忆、工具与上下文

- [ ] Windows 原生 Agent 和内置 ACP 各跑一次读取文件、发现扩展工具、修改临时文件、执行测试。用 `memory_manage` 保存可辨识的短记忆，按关键词查回。在检查点刷新记忆，改项目指令后重开，确认预览和实际请求均包含新指令。
- [ ] 在工具发现前分出两条会话分支，只在一支搜索工具、记录私有关键词并委派。连续两次 `/compact 关注未完成任务` 后冷启动。检查本地压缩零模型请求，工具顺序、首条任务和最新游标可恢复，另一分支回查不到关键词。关闭扩展后重开，工具列表应与可用权限一致。
- [ ] Android 原生 Agent 在同一轮读屏、取截图和调用工具。测试拒绝权限、重新授权、收银台保护及急停。写检查点后累计超过 160 条记录再重开，确认摘要、工具及委派游标可续用，`recall` 只返回本地仍保留的原文。
- [ ] 分别把自动压缩阈值设为 0 和较低值，设置保留 1 轮和 3 轮。长输出下验证按需折叠、整批调用与结果配对、最近轮次保留、溢出压缩成功后最多重试一次。只在估算用量下降时提交自动压缩。

#### 工作站委派

网关须支持 `/v3/remote/sessions/:runner/:hub/replies?after=N&commandId=ID`。手机和桌面分别发起，记录每次派发的命令 ID 与读取游标。

- [ ] 新建和续接各一次，核对所选设备、工作区及 Agent。先见 `queued`，工作站确认后再见 `accepted`。跨页读取同一 ACP 片段，压缩、重开后从最新游标续读，按序拼接，核对重复、遗漏和工具私有输出。
- [ ] 覆盖建立会话前拒绝、执行失败、结果未明和提交后断线。按原命令 ID 查单，核对状态、错误码、游标与实际执行次数。取消运行后核对会话终态。跨账号或跨会话查询须失败。
- [ ] 真机和 PC 复验多机洞察、SSE 重连、跨端审批和 Sidecar 启停，复用已有工作站时验证 `409 EXTERNAL_RUNNER_PROTECTED`。

#### 真实模型缓存

同一协议固定提供方、模型、项目、工具集和足够长的输入。逐次保存首轮、相同前缀续问、发现工具、压缩前、压缩后、冷启动续问的原始用量字段，核对工具 ID、签名与请求顺序。命中率按有缓存数据的请求汇总，使用缓存读取量之和除以完整输入量之和。缺报标为"未提供"，请求字节数另记。

- [ ] Anthropic Messages 核对普通输入、缓存读取、缓存写入及签名思考块。三项输入相加计入分母。
- [ ] OpenAI Responses 核对会话缓存键、工具 `call_id`、`input_tokens` 和其中的 `cached_tokens`。
- [ ] Chat Completions 核对 `prompt_tokens`、缓存子项及适用模型的推理字段。DeepSeek 同时核对命中与未命中计数。
- [ ] Gemini 核对 `promptTokenCount`、`cachedContentTokenCount` 和并行调用的 `thoughtSignature`。

### 3. Android StrongBox / TEE 生物识别签名真机回归
- **现状**：`ShizukuController.kt` 与 `BiometricGuard.kt` 绑定 `SHA256withECDSA` 硬件验签（含指纹变更 `KeyPermanentlyInvalidatedException` 自动轮换），无有效签名 Fail-Closed。
- **待办**：在 StrongBox 与 TEE 机型实测 `BiometricPrompt` 签名解锁控屏及锁屏/急停立即撤防。

---

## P1 — 未落地能力（当前显式返回 `501` / `503`）

### 4. ACP `stdio` 协议扩展多轮本地工具循环（`v2.6.7` 已完成）
- **现状**：`apps/server/src/acp-server.ts` 已全面接入 `runAdaptiveAgentLoop`、`NodeWorkspaceOperations`、`createServerHostToolHandlers` 与 `productionOnly: true` QuickJS-WASI 沙箱，支持多轮本地工具调用、`tool_call`/`tool_call_update` 实时推送、跨轮无损会话回放及 `session/cancel`（未配上游诚实返回 `-32005 acp_upstream_unconfigured`），已通过 `desktop-agent-runtime.test.ts` 回归验证。

### 5. 手机端真机轨迹录制与技能自动归纳闭环
- **现状**：`/v1/mobile/simulate`、`/v1/mobile/closed-loop`、`/v1/mobile/verify-migration` 与 `/v1/agenthub/relay-handoff` 已停用离线模拟实现并诚实返回 `501 NOT_IMPLEMENTED`。
- **待办**：基于真实 Shizuku/ADB UI 树与操作回执录制真机 Trace，经 `SkillPiiScrubber` 脱敏后归纳参数化 Skill 并接入真机回放漂移检测。

### 6. Windows 桌面原生二进制 Release 自动打包（`v2.6.7` 已完成）
- **现状**：`apps/desktop-win/package.json`（`build:driver` / `build:hub` / `build:host`）与 `scripts/bundle-desktop-hub.mjs`、`scripts/stage-agenthub-runner.mjs` 已自动化编译并封装 `osmat-win-driver.exe`（连同 `osmat-hub.mjs`、`node.exe`、`quickjs.wasm` 至 `src-tauri/resources/hub/`）及带 SHA-256 校验的 `osmat-runner`（至 `src-tauri/resources/runner/`）；独立开发态未检测到二进制时仍诚实返回 `DRIVER_BINARY_NOT_FOUND` / `RUNNER_BINARY_NOT_FOUND`。
