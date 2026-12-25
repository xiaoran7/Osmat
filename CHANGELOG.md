# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

### 2026-12-25 · 加固 Windows 退出门控、开机自启校验与控制 CLI 清理

- **退出清理门控**：`apps/desktop-win/src-tauri/src/lib.rs` 新增 `QUIT_CLEANUP_DONE` 原子门控并与 `window_lifecycle::decide_exit_requested` 协同，确保 `release_main_webview` 触发 `win.destroy()` 后 `RunEvent::ExitRequested` 持续拦截提前退出，直到注销电源监听、停止 `osmat-runner` 与本地 Hub 优雅停机完成后再退出进程。
- **开机自启注册表校验**：`apps/desktop-win/src-tauri/src/desktop_actions.rs` 的 `get_launch_at_login` 改为读取并解码 `REG_SZ` UTF-16 命令、校验格式与可执行文件在磁盘上真实存在；`set_launch_at_login` 启用时改用 `RegCreateKeyExW` 自动创建缺失的 `HKCU\...\Run` 子键，关闭时仅对成功或 `ERROR_FILE_NOT_FOUND` 返回 `Ok(false)`，其余注册表错误如实上抛。
- **控制 CLI 路径大小写与旧运行目录清理**：`apps/desktop-win/crates/osmat-runner/src/control_cli.rs` 在 Windows 上按大小写不敏感与分隔符归一化匹配 `root`/`dir`/`command`/`args[0]`，避免误将 Osmat 自管 MCP 项判为 `External`；`apply` 仅清理当前 `config.toml` 明确替换或移除的 `previous` 自管 `cli-*` 目录（保护共用 `control` 根目录的其他 `CODEX_HOME` profile），并在 `node.exe` 已缺失（`NotFound`）或 `osmat-version` 缺失时继续回收旧目录，同时保留被运行中进程锁定的 `node.exe` 目录与只读 `status` 零清扫边界。

### 2026-12-25 · 补齐 Windows 浏览器上传防护

- 用 `OSMAT_HOME` 或 `OSMAT_DATA_DIR` 自定义数据目录并经 Codex 启动时，隔离浏览器现在能收到这两个变量，拒绝上传该目录里的文件。已启用的 CLI 配置在 Osmat 升级后首次启动时补上，保留用户自己加的变量。
- 数据目录写成 8.3 短名或 `subst` 盘符时，也能认出真实路径下的文件。
- 拒绝上传 `AppData` 下的 gcloud、GitHub CLI、Windows 凭据，以及 Chrome、Edge、Firefox 等浏览器的用户数据。
- `osmat_control.rs` 是 Osmat 在 `vendor/agenthub` 内的专有文件，上游没有；`agenthub-compat.json` 只更新校验值，上游提交不变。

### 2026-12-25 · 工作区记忆与手机梦游

- 收紧梦游证据边界：剔除含结构化凭据的片段、守卫/控制提醒等非真实用户文字；提交前校验来源会话仍存在且活动分支未变；兼容 Markdown 代码围栏返回与损坏 `workspace-summaries.json` 隔离恢复。修复 `acp-stdio-shutdown` 真信号测试在临时目录脱离 workspace 找不到 `@osmat/protocol` 导致的 CI 失败。
- 独立 Android 端支持工作区记忆、自动梦游、手动总结与跨会话召回。手机的工作区摘要保存在应用私有目录。
- 手机和 Hub 在摘要以外保留最多 12 条带主题词和同义词的细节，按命中词数和时间选取最多 3 条。支持单独关闭引用记忆，手动设为通用偏好，或在远端会话的附件菜单中预览并插入草稿。
- 修正 Android 断线重连测试的 HTTP 日期精度。503 的 Retry-After 取整秒后仍留足一秒，保留原有 800 毫秒断言。

- Osmat Hub 新增按工作区隔离的记忆摘要。可立即总结或开启空闲 2 分钟后的自动梦游，支持来源回看、编辑、清除和跨会话召回。只向已配置的模型发送筛选后的用户文字和已有摘要，默认关闭自动整理。
- 视口回归在每个场景启动前清理上个场景保存的会话选择，确保欢迎页和已打开会话按顺序验收。

### 2026-12-25 · 审查整合批次（Batch 10，共 4 项）

- **切源凭据隔离与思考强度契约（`#475`）**：`applyOriginSafeSettingsPatch` 对历史凭据来源判定改为 fail-closed（切源/置空同步清理 `upstreamApiKey` 与全部 AgentHub 凭据，兼容无协议头 URL）；`GET /v1/product/bootstrap` 与 `resolveLiveOsmatModels` 接入 `hasSameUrlOrigin` 守卫；保留 `POST /v1/runs/stream` 显式 `effort: ""` 重置与回退模型 `supportedEfforts`。
- **网关冷启动 401 清理与 Web Push 归属校验（`#492`）**：冷启动 401 时立即清理租户缓存并本地退订推送（跳过无鉴权服务端删除）；持久化推送归属 `user_id`/`endpoint`，校验 `applicationServerKey` 字节并在 VAPID 轮换或保存失败时自动轮换/回滚。
- **本机直连边界契约修复（`#493`）**：较新本地绑定省略 `desktop_active` 时清除陈旧云端占用；映射 `command_timeout` -> HTTP 504（`indeterminate: true`）与派发前守护进程异常 -> HTTP 503（`not_delivered`）；阻断合成 `local-osmat-runner` 透传至云端网关。
- **跨会话搜索跳转视口与命中标记（`#499`）**：仅页内查找时暂停 `useOsmatChatViewportStage`，新增一次性 `jumpToMessage` 定位移交与早期条目 `windowLimit` 展开，抽离共享 `SearchHitBadge` 并补齐浅/深色 `>= 4.5:1` 对比度样式。

### 2026-12-25 · 审查整合批次（Batch 9，共 65 项）

- **服务端、隔离浏览器与 ACP 加固（`#402`、`#436`、`#440`、`#441`、`#445`、`#448`、`#451`、`#452`、`#454`、`#455`、`#456`、`#457`、`#459`、`#477`、`#478`、`#490`、`#498`、`#501`、`#517`、`#534`、`#537`）**：新增隔离浏览器等待/下拉/前进后退/弹窗/路径守卫上传；设置页补齐本地 MCP 服务直接增删启停；修复工作树锁文件 CRLF/LF 归一化、Dovet 凭据源站持久化与本地令牌鉴权、损坏 `state.json` 保留与去重备份、FTS5 中文短语分词、ACP 私有记忆白名单重建与图片附件转发、活跃分支导出投影、多协议工具调用回放、编辑后 TS 语法检查与长任务提示词缓存冻结。
- **Web 状态、稳定性、远程与交互体验（`#439`、`#443`、`#444`、`#446`、`#447`、`#450`、`#458`、`#461`、`#462`、`#465`、`#467`、`#468`、`#470`、`#473`、`#476`、`#479`、`#481`、`#484`、`#491`、`#504`、`#506`、`#512`、`#515`、`#519`、`#521`、`#526`、`#536`）**：加固网关切换/错误边界/断流 rAF/429 冷却/超时组合/发送去重锁/暂停队列出队/快照退化守卫与离线收敛围栏；优化活动块引用对账、差异块行预算渐进展开、内联文件路径解析、设备防碰撞消歧标签、首帧主题防闪烁、StrictMode URL 令牌清理与 Android WebView 前台提醒委派。
- **Windows 桌面与 Android 端加固（`#438`、`#500`、`#502`、`#510`、`#511`、`#513`、`#514`、`#520`、`#522`、`#523`、`#527`、`#528`、`#530`、`#531`、`#532`、`#533`、`#535`）**：Windows 侧加固 UIA 合取选择器、UTF-16 读回、锁屏门控、桌面缩放缓存同步与另存为句柄同文件检测；Android 侧统一 Dovet 路由门控与拉取越狱防护、原子写盘与回环 IO 隔离、单调会话代次与 409 冲突校验、网关 429/网络切换恢复、悬浮窗 IME/旋转/拖拽修复、历史裁剪与压缩边界保护、会话搜索摘要与前台静默审批处理。

### 2026-12-25 · 同步 AgentHub 2.8.81

- `vendor/agenthub` 升级到上游 `65c675a6`（`2.8.81`）：随包 Runner 新增 Windows 桌面 H.264 推流（DXGI 截屏、码率与分辨率自适应、输入执行回执），配合新版网关后远程操控不再逐帧拉取 JPEG；同时带入上游 `2.8.80`、`2.8.81` 的会话与状态修复，以及单窗口截图卡住时无法松键或断开、重发冲突命令拒绝回执时断线的修复。Osmat 独有的 Codex 控制注入、命令输出合并和会话分段识别均保留。
- 适配新版共享核心：历史消息按原始 ID 与实时更新合并，界面 ID 仍带会话前缀，时间与耗时不受影响，重复 ID 的消息各自显示正确时间（`apps/web/src/lib/agenthubRemoteFold.ts`、`remoteHistoryIds.ts`）；会话 ID 缺失或为空的回执或回合结束事件仍会触发历史核对（`apps/web/src/lib/remoteStreamGuard.ts`、`apps/web/src/state/agentHubPreload.ts`）。

### 2026-12-25 · 审查整合批次（Batch 8，共 11 项）

- **安全围栏与服务端稳健性（`#367`、`#368`、`#410`、`#415`）**：Android `shizuku-shell` 双层收紧 `cmd`/`dumpsys` 白名单、拒绝 `--skip` 并补齐 `isms` 拦截（同步修复 `NativeAgentHubKeepAliveStreamTest` RFC-1123 整秒余量）；统一搜索 `subPath` 前置归一化、嵌套花括号 Glob 与 `AbortSignal` 传播；托管 `osmat-runner` 增补有界 HTTP 探活、PID 锁内复核与 Windows `stop()` `intentionallyReaped` 防误报；ACP 释放改异步有界关闭并修复 Windows PowerShell 单测调用符与 `timer.unref` 退出码问题。
- **Web 状态、本地 MCP、快捷键与国际化（`#406`、`#414`、`#417`、`#421`）**：串行化技能变更 FIFO 队列并加固空工作区与 Android 独立模式旧快照防污染；设置页新增本地 MCP 实时状态、单服重连、隔离只读探测（`pooled: false`）与跨作用域慢保存锁；新增统一快捷键注册表与可搜索双语速查弹窗（支持搜索框与设置页内 `Ctrl/Cmd+/` 关闭）；拆分多面板双语词典并新增英文渲染守卫（修复插件按钮 `Enable`/`Disable` 动词词条）。
- **长任务连续性与远程桌面推流（`#424`、`#431`、`#432`）**：借鉴 Alma 补齐宣布步骤续行、流中断自动续接与压缩结转清单（无 `node:*`/DOM 耦合）；打通桌面服务/Android 回环/Web 端 H.264 桌面画面推流与自动重连（含来源校验、慢消费者背压、首帧输入门控、配置串行合并与 `input_result` 回执防丢草稿，旧端自动优雅回退 JPEG）。

- 新增三端 GitHub Actions PR 验证工作流 `.github/workflows/ci.yml`（`#399`）：全部使用 40 位 SHA 固定的 GitHub 官方动作（`actions/*`），常驻运行 `verify-node`，按路径触发 `test-android-jvm` 与 `test-desktop-rust`（Windows 原生环境，规范化 `TEMP`/`TMP` 并预构建 Tauri `resources/hub/`），在合入 `main` 时全量执行并由 `ci-gate` 汇总校验，同步更新 `AGENTS.md` 门禁说明。

### 2026-12-25 · 从 Git 仓库安装技能

- 设置里的"技能"页可从公开 Git 仓库安装技能：填写 `作者/仓库` 或 https 地址，查看仓库里的 `SKILL.md` 与扫描结果，勾选后安装；附带的脚本和参考文件一并复制到 `<dataDir>/skills/<id>/`。
- 可检查更新并重新安装；本地改过的技能会先提示改动将丢失。更新保留启用状态，仓库不能自行开启"每次对话自动加载"。
- 安装前扫描技能的全部文本文件，发现危险命令、与内置或已有技能同名、超过 300 个文件或 10 MB 时拒绝。只允许 https，不运行仓库钩子，也不使用本机 Git 配置里的内容过滤器（含 Git LFS）、模板和子模块设置，各系统都不安装符号链接；包含 Git LFS 文件的技能会提示暂不支持。
- Hub 镜像带上 Git；缺少 Git 时会明确提示。
- 新增 `/v1/skill-sources` 接口；`skill_view` 返回技能所在目录，文件夹改名后随之更新；`SKILL.md` 支持多行 `description`，嵌套字段不再覆盖顶层字段。
- 流程借鉴 [Alma](https://github.com/yetone/alma)（MIT），代码按 Osmat 结构独立实现。

### 2026-12-25 · 常驻助手

- 设置里的"执行器、跨端与插件"新增"常驻助手"：每个助手有自己的设定、对话和 `MEMORY.md`，`USER.md` 与其他会话共用。模型和工作区以它的对话为准。
- 可以重开对话，设定、记忆、运行模式和定时任务会跟过去，旧对话保留为普通会话；"始终允许"的工具授权不带走。旧对话已被删除时，定时任务会跟过去但先停用，由用户重新开启。删除助手会删掉它的记忆并停用它的定时任务，对话保留。助手运行时不能忘掉记忆，避免旧内容被写回。
- 在助手的对话里新建定时任务，默认在这个对话里运行。
- 新增 `/v1/bots` 接口；定时任务、团队、看板和助手的服务统一由 `createAutomation` 创建。

### 2026-12-25 · 任务看板

- 新增任务看板：待办、进行中、待验收、已完成四列。每张卡片在自己的后台会话里运行，停下后进入待验收；可以继续追问、打开会话，只有用户能验收为已完成。运行失败的卡片也进入待验收并显示原因，不会自动重试。
- 可设置自动开始待办卡片，同时最多 4 张，默认关闭。卡片在创建时固定工作区；服务重启时仍在运行的卡片会标明结果未确认。
- 新增 `/v1/board` 接口、右侧栏"任务看板"面板和 `board` 工具。工具新增、修改和运行卡片前需用户确认（完全访问模式除外）。
- 看板流程借鉴 [Alma](https://github.com/yetone/alma)（MIT），代码按 Osmat 结构独立实现。

### 2026-12-25 · 团队 lead 模式

- Agent 团队新增 lead 模式：协调者只拆分任务、派活和汇报。开启后，协调者从下一次运行起只有读取、搜索、待办、记忆和 `team` 工具，写文件、执行命令、后台进程、桌面操作和 MCP 工具既不提供也拒绝执行，完全访问模式下同样如此。可由 Agent 在建队时开启，也可在"Agent 团队"面板随时切换。
- `team` 工具新增 `transcript`，读取成员最近 3 条完整回复。

### 2026-12-25 · 多 Agent 团队

- 新增 Agent 团队：发起会话作为协调者，用 `team` 工具添加最多 8 个成员。每个成员有自己的持续会话，通过共享留言板协作；留言里的 `@成员名` 或 `@all` 会在对方空闲后唤醒它，以 `[done]` 开头的留言标记完成并通知协调者。成员没写 `@` 的留言会送达协调者。团队在建立时固定工作区，所有自动运行都在其中进行，协调者会话中途切换工作区也不影响；工作区未登记时拒绝建队。成员没有留言时，最终回复会自动转给协调者；运行失败也会通知。
- 新增 `/v1/teams` 接口和右侧栏"Agent 团队"面板，可查看成员状态与留言、发言、停止成员、结束团队。添加成员前需用户确认（完全访问模式除外），成员使用与定时任务相同的 `auto`/`strict` 权限策略。
- 所有团队合计最多同时运行 4 个成员。每个团队自动运行 60 次后暂停，等用户继续；超过 3 分钟无人运行且仍有成员未报完成时提醒协调者，最多 3 次。团队保存在数据目录的 `teams.json`，服务停止时中断的运行标为失败并通知协调者。
- 打开的会话现在会在 4 秒内接上由服务端自行启动的运行（定时任务、团队唤醒），避免此时发消息把它顶掉；会话列表和已结束的短运行每 30 秒同步一次。
- 留言板、`@` 唤醒与停滞提醒借鉴 [Alma](https://github.com/yetone/alma)（MIT）的公开机制，代码为独立实现。

### 2026-12-25 · 定时任务

- 新增本机定时任务：支持一次性、固定间隔和带时区的 5 字段 cron，可新建会话运行或续写指定会话，提供暂停、立即运行、超时停止和每个任务最近 20 次运行记录。任务保存在数据目录的 `schedules.json`；服务停止期间错过的多次触发合并为一次补跑，运行中断记为"已中断"。一次性任务会拒绝不存在的日期（如 2 月 30 日）。
- 新增 `/v1/schedules` 接口、`schedule_manage` 工具和设置页"定时任务"面板。工具新建、修改、删除和立即运行任务前需用户确认（完全访问模式除外），定时运行使用 `auto` 权限策略（`omo-guarded` 会话使用 `strict`），且不能再新建或修改定时任务。工具只能把任务放在当前会话或当前工作区，传入其他会话、工作区或模型会被忽略。

### 2026-12-25 · 审查整合批次（Batch 7，共 19 项）

- 同步 `Osmat v2.10.9` 各端版本号（`#422`）：对齐工作区 `package.json`/`package-lock.json`、Tauri/Cargo、Android `versionCode`/`versionName` 与 `docs/00-INDEX.md`。
- 服务端与协作稳健性（`#370`、`#390`、`#405`）：代理 CONNECT 透传 TLS 主机与重定向体销毁；ADB `AbortSignal`/超时与同步 spawn 容错；按规范化 `workspacePath` 隔离 Intent-CAS 账本/读快照与锁。
- Web 会话、恢复与清理（`#379`、`#381`、`#400`、`#403`、`#407`、`#409`、`#411`、`#413`、`#416`）：活跃会话缓存固定防驱逐与直连重试去重；活跃回合尾部思考流光精确门控；抽离 `useNativeModalDialog` 与 `LazyStageSlot` 并完整整合 `#408` 错误边界双语与凭据脱敏诊断复制；补齐 `DovetStage`/工作区文件行内错误恢复、SSE 续接终态审批核对与时间线行内编辑/分支；清理不可达终端页与孤立 `AgentHubTurnDiffRollup`/`copyLabels`。
- Android 端加固与清理（`#396`、`#412`、`#418`）：`WorkspacePathGuard` 改用 `Path.toRealPath()` 统一防软链接与悬空软链接逃逸并去重目录循环；Android 回环 SSE 队列溢出快速断连与序号跳号守卫；移除未使用 `SignedMigrationImporter` 与过时路线图引用。
- Windows 桌面与门禁（`#398`、`#401`、`#404`）：`check:lines` 升级 CRLF 为硬失败并新增 `check:css`（`!important <= 90`）与 `.githooks/pre-commit`；临时启动失败武装 Hub Watchdog；`win-driver` 抽离共享 `UiaPidGate` 安全门控模块。

### 2026-12-24 · Stitch Batch 6 审查整合

- 修复 `POST /v1/checkpoints/:id/rollback` 在异常捕获外调用 `getCheckpoint` 导致损坏压缩快照返回 HTTP 500 及缺失 SQLite `checkpoint_blobs` 行或外置 JSON 快照文件时静默回退空串覆盖工作区文件的问题：新增仅读元数据的 `ProductStore.getCheckpointMeta` 供路由做存在性与工作区鉴权，在 `ProductSqliteEngine.getCheckpointWithBlobs` 对非截断（`truncated !== 1`）缺失 blob 行快速抛错，在 `loadPersistedCheckpoints` 中对缺失/损坏外置 JSON 快照标记 `blobCorrupt` 并阻止 SQLite 迁移或异步落盘伪造空快照，统一返回 HTTP 409 `rollback_failed` 且不改写工作区文件。
- 修复 Windows 桌面端外观偏好高频触发主题写盘、切色闪烁与跟随系统模式失效问题：拆分 `useUiPreferences` 副作用使滑块调节不再触发 `osmat_set_window_theme`，在 `applyOsmatTheme`、`useTauriDesktopLifecycle` 与 `syncDesktopWindowTheme` 中透传并按 `(mode, dark)` 去重（按单调序号校验并在 IPC 异常或返回 `false` 持久化失败回执时清缓存重试）；将 Rust 主题解析、持久化与 `osmat_set_window_theme` 命令抽离至 `apps/desktop-win/src-tauri/src/window_theme.rs`，`PersistedWindowTheme` 新增 `mode` 字段（向后兼容旧 `{ "dark": bool }` 文件），以轻量 `Mutex` 原子维护 `(latest, gen)` 防止并发 `gen` 乱序覆写与重复 `init_theme_preference` 用旧磁盘值覆盖未落盘状态，`osmat_set_window_theme` 改为 `async` 命令，先即时派发主线程刷新活窗 `set_background_color` 再 `await` 后台 `spawn_blocking` 落盘结果回传前端，`"system"` 模式在冷启动与托盘重开时重新探测 Windows 注册表主题。
- 修复 `stripJsoncToCleanJson`（`packages/plugins/src/registry.ts`）未剥离前导 UTF-8 BOM（`\uFEFF`）导致含 BOM 的 DIY JSONC 配置被 `JSON.parse` 报 `SyntaxError` 并整份回退至 `Osmanthus Default` 的问题：在扫描入口与无注释/无尾逗号快速返回路径同步跳过索引 `0` 的 `\uFEFF`，保留字符串字面量内部 `\uFEFF` 及纯 BOM 空输入 `applied_fallback` 语义，并补充回归测试（`packages/plugins/test/plugins.test.ts`）。
- 修复 `subscribeRemoteStream`（`apps/web/src/lib/agenthubRemoteClient.ts`）游标解析在 SSE 帧同时携带 JSON `cursor: 0` 与正整数 `frame.id` 时误选 `0` 并绕过 `snapshotCursorRef` 守卫的问题：抽离并复用 `resolvePositiveFrameCursor`，统一优先解析正安全整数 `parsed.cursor > 0`、其次回退至正安全整数 `Number(frame.id)`、否则返回 `0`（非数字与负数 `frame.id` 干净回退为 `0`，真正无游标但含有效对象载荷的帧继续正常投递 `onEvent`）。
- 修复 `buildAgentHubSidebarModel` 中 `isBetterBoundItem` 将 `lastActivityAtMs` 排在 `statusPriority` 与 `controlConnected` 之前导致较新只读 `idle` 绑定覆盖同会话运行中/待审批受控绑定的问题：调整比较顺序为 `statusPriority` -> `controlConnected` -> `pendingCount` -> `lastActivityAtMs`，并在完全平局时按 `key` 字典序确定性决胜（补充双向输入顺序与平局回归测试）。
- 修复 `bg_process`（`action: "start"`）绕过 Shell 审批门控及服务端灾难命令正则偏窄的问题：`packages/harness/src/agent-loop-helpers.ts` 的 `evaluateToolApprovalRequirement` 现对 `bg_process` 的 `start` 操作提取 `command` 走与 `exec_shell` 一致的 `CATASTROPHIC_SHELL_RE` 与 `HIGH_RISK_SHELL_RE` 校验（非 `start` 操作不误触发），并将 `format [a-z]:`、`shutdown -[hr]`、`reboot`、`poweroff`、`reg delete hklm` 合并入导出的同构 `CATASTROPHIC_SHELL_RE`，`apps/server/src/bg-process-manager.ts` 复用同一正则替代本地 `CATASTROPHIC_BG_CMD_RE`。
- 修复同会话多轮运行下文件检查点 ID 碰撞及回滚误命中旧文件的问题：`runAdaptiveAgentLoop`（`packages/harness/src/agent-loop.ts`）改为通过本地 `nextCheckpointId` 将 `runTag` 纳入检查点 ID（`${sessionId}-${runTag}-cp-NN`）；`routes-product-runtime.ts` 在 `onCheckpointCreated` 中将 `productStore.addCheckpoint` 返回的规范 `checkpointId` 回写至检查点对象，`agent-loop-subagents.ts` 同步将重映射后的规范 `checkpointId` 回写至子 Agent 检查点，确保 `checkpoint_created` SSE 事件与持久化记录一致并准确回滚目标文件。
- 优化 Antigravity Swarm 服务端只读索引与摘要列表性能（`apps/server/src/antigravity-swarm.ts`）：将 `getWorkerToCoordinatorMap` 缓存 TTL 由 5s 延长至 60s 并叠加 `brainRoot` `mtimeMs` 校验与同根在途刷新去重（不绑定调用方 `AbortSignal`），彻底消除前端 6s 轮询 worker 会话时的全目录重复扫描；在 `findAntigravitySwarmForConversation` 中校验缓存命中协调者的 `parent` 与 `selfMember`，当协调者已删除或成员不再归属旧 Swarm 时立即失效缓存并重扫解析，同时对超过 5s 的索引 miss 触发刷新以覆盖加入既有 Swarm 的场景；新增轻量 `readAntigravitySwarmSummaryByCoordinatorDir` 供 `listAntigravitySwarms` 使用，跳过 `board.jsonl` 尾读、任务映射与成员排序，并将目录扫描并发上限收敛至 16（全部 HTTP 响应契约保持不变）。
- 修复 `AgentHubInsightsPanel` 用量趋势柱图与 90 天活跃热力图无障碍缺陷（WCAG 2.2 Level A SC 1.1.1 / SC 1.4.1 / SC 2.1.1）：将双图表抽离至 `apps/web/src/components/AgentHubInsightsCharts.tsx`（`InsightsTrendChart` 与 `InsightsActivityHeatmap`），以 `<section>`（`aria-labelledby` / `aria-describedby`）与 `.visually-hidden` 数据表向读屏器暴露完整明细，将柱条与热力格升级为原生 `<button type="button">` 并支持 roving `tabIndex` 键盘方向键/`Home`/`End` 巡检与 `aria-live="polite"` 实时读数，为错误时段补齐斜纹填充、顶部标记、高对比度边框与 `错误 N 次` 文案（并在切换时间窗口/指标/工作站范围时重置焦点索引），补充回归测试（`apps/web/test/agenthub-insights-charts-a11y.test.ts`）。
- 修复 Android 远端并发审批丢失与 `cancel_question` 浮窗清理缺陷：`WorkApproval.remote` 在 `turn` 为空时若匹配会话与代次的多条待审批共享同一非空 `turn_id` 则确定性返回首条（跨轮次或含空 `turn_id` 仍返回 `null` 防误判）；`syncAndroidWork` 改为按 `runnerId`/`hubSessionId`/`hostGeneration`/`currentTurnId` 过滤全部匹配审批并优先透出首条 `decision?.status !== 'pending'` 的可操作审批（全部在途时清空 `approval` 载荷并保持在线会话 `state: 'waiting'`），同时在单条 `waiting_input` 待回答提问时透传 `questionId`；`AgentHubFcmPayloadHandler.handleIncoming` 处理 `cancel_question` 时经 `OsmatWorkOverlayManager.onRemoteQuestionCancelled` 将 `questionId` 转发至 `RemoteWorkMonitor.cancelQuestionFromPush`（并在 `reconcile` 中同步提取 `pending_questions` 的唯一 `question_id`），仅在非空 `sessionKey`、`matchesTurn(turnId)`、`state == "waiting_input"`、`approval == null` 且 `questionId` 精确匹配时即时恢复 `running`，缺失 ID 时先触发网关权威状态刷新而非直接改写为 `running`。
- 优化流式 Markdown 增量分块缓存（`stepStreamingMarkdownCache`，`apps/web/src/components/MarkdownView.tsx`）：新增 `StreamingMarkdownCache` 并在缓存中追踪已定型原始前缀长度 `settledRawLength` / `settledRawPrefix`，流式增量仅对未定型尾部 `rawContent.slice(settledRawLength)` 执行换行与 LaTeX 分隔符归一化，通过本地 `mapNormalizedOffsetToRaw` 映射回原始坐标（不改动 `vendor/agenthub`），并在跨分片尾 `\r`、未闭合 `\[`、未闭合/跨边界行内代码反引号与合成 `\[...\]` 边界处安全延迟定型；将 2,000 分片流式解析由 O(N²) 降至 O(N)，新增回归测试 `apps/web/test/streaming-markdown-cache.test.ts`。
- 修复 `AndroidRunRegistry` 在中止（`abortRun`/`abortSessionRun`）、同会话新轮次取代（`startDetachedRun`）、服务关闭（`close()`）与竞态迟到注册（`RunHandle.setActiveProcess`）时先对根 Shell 调用 `destroyForcibly()` 导致子进程被 Linux 重新托管、`/proc` 进程树清理漏杀孙进程的问题：`cancelEntryExecution` 改为先取消 `entry.job` 再通过 `ProcessTreeReaper.submitTermination` 异步调用 `ProcessTreeReaper.terminateProcessTree(proc)`，`RunHandle.setActiveProcess` 同步改用异步 `ProcessTreeReaper.submitTermination`，保持毫秒级非阻塞中止并补齐三层 Shell 进程树回归测试（`AndroidRunRegistryProcessTreeTest.kt`）。
- 规范化标准 OpenAI 兼容网关模型发现元数据并修复服务端回退：`resolveWireProtocol` 在缺少 `native_endpoints`/`endpoints` 时默认路由至 `openai-completions`（`wire-client.ts` / `wire-protocol-helpers.ts` 同步新增 `isAnthropicEndpointBase`，保障直连 `api.anthropic.com` 与 `generativelanguage.googleapis.com` 保持各自原生协议）；`classifyMagpieModel` 支持解析 `architecture.input_modalities`/`output_modalities`、`context_length`、`max_model_len`、`top_provider.max_completion_tokens`、`max_completion_tokens` 与 `supported_parameters`，并以 `ModelDescriptor.modalitiesUnknown` 区分"显式纯文本"与"网关省略模态"，避免 `adaptive-router.ts` 对标准代理模型误启 `multimodal-context-firewall`；服务端抽离 `resolveModelDescriptor` 改为"实时发现 -> 内置目录回退 -> 兜底分类"顺序解析（并对命中内置 ID 的裸实时条目按缺省字段回填且保留实时 `preferredWireApi`），`/v1/prompt/compile` 启用同源实时发现缓存，`/v1/runs/stream` 在省略 `body.effort` 时回退已持久化 `session.effort` 并持久化显式更新。
- 优化输入框附件读取预算预检、混合批次提示完整性与剪贴板回退：`RemoteEnvelopeBudgetTracker` 新增 `canFitBase64Bytes` 在读取文件前按精确 Base64 字节与 JSON 封装开销预检远端 10 MiB 预算，`readImageFilesAsAttachments` 在本地/远端预算溢出时立即 `break` 短路避免冗余 `arrayBuffer()` 与 Base64 编码；`attachFilesToComposerQuotes` 移除图片被拒后的提前 `return`（保持图片批次全成功/全拒绝语义），确保混合批次中不支持图片格式、不支持二进制文件与已附加文本引用提示均正常呈现；`extractClipboardFiles` 在 `clipboardData.items` 为空或 `getAsFile()` 返回空时回退读取 `clipboardData.files`。
- 修复自托管网关 Nginx SPA `location /` 响应头（`deploy/nginx/osmat-platform-web.conf.template`）的 `Content-Security-Policy` 将 `media-src` 限制为 `'self' blob:` 导致外部 HTTPS 视频壁纸（`.mp4`/`.webm`/`.mov`）被浏览器 CSP 拦截的问题：将 `media-src` 放宽为 `'self' blob: https:` 以与 `img-src` 对齐（仍阻断明文 `http:` 与 `script-src`/`object-src`/`frame-ancestors`/API 路由策略不变），并新增 `apps/web/test/nginx-csp-contract.test.ts` 保护 SPA 与 API 路由的 CSP 指令契约。
- 修复移动端本地聊天在接近底部向上滚动时输入框自动折叠反复弹跳（`154px -> 58px -> 154px -> 58px`）的问题：在 `apps/web/src/utils/chatViewportStage.ts` 抽离带方向感知滞回的纯函数 `resolveMobileComposerFolded` 并由 `App.tsx` 的 `handleChatScroll` 委托调用，要求上滑折叠满足 `distToBottom >= 160`（高于 `48px` 展开阈值与约 `96px` 折叠高度差），且仅在向下滚动（`curTop > prevTop`）进入 `distToBottom <= 48` 或快速下滑（`> 20px`）时展开，同时保留聚焦输入框守卫、短对话不折叠、切换会话复位与手动点击胶囊展开行为。
- 修复本机直连丰富（`apps/server/src/local-runner-direct.ts`、`apps/server/src/local-runner-merge.ts`）在本地 `/api/discover` 返回完整非截断目录时仍合并云端已删除会话候选（复活本地已删会话），以及云端工作区非空时丢弃本机新授权工作区的问题：`mergeDiscoveryCandidates` 新增 `localComplete` 标志，仅在完整本地发现时过滤掉仅存于云端的候选并保留存活 `provider_session_id` 的云端元数据（部分/失败/截断发现继续保留云端候选）；新增 `mergeRunnerWorkspaces` 接入 `/hello` 与 `/sessions`，仅以真实在列的云端工作区 ID 建立 `canonicalWorkspacePathKey` 去重与标签映射（避免孤儿 `workspace_labels` 遮挡本机新授权目录），优先保留云端 `ws-*` ID 与标签并追加本机新授权工作区。
- 修复原生 `<dialog open>` 弹窗按 `Escape` 时被全局浮层回退抢占导致关闭设置页的问题（在 `apps/web/src/utils/globalShortcutGuard.ts` 新增 `handleGlobalEscapePrecheck` 并接入 `apps/web/src/App.tsx`，先检查 `dialog[open]` 再调用 `consumeTopOverlayBack()`）；同步修复网关样式（`apps/web/src/styles/platform-gateway.css`）在 `390x844` 窄屏下的横向溢出，为 `.osmat-auth-sub` 补齐 `max-width: 100%` 与 `overflow-wrap: anywhere`，为 `.platform-audit-row .mono` 补齐 `min-width: 0` 与 `overflow-wrap: anywhere`，并为 `.platform-audit-time` 增加 `flex-shrink: 0` 防止时间戳被裁切。
- 修复远程桌面画布桌面端鼠标拖拽失准与拖出画布释放坐标滞后问题（`RemoteDesktopCanvasSurface.tsx`）：在 `onPointerDown` 映射起点后调用带可选链守卫的 `setPointerCapture(pointerId)` 并在 `onPointerUp`/`onPointerCancel`/`releaseAllInputs`/`window mouseup` 中按 `hasPointerCapture` 守卫释放；为 `onPointerMove` 的 45ms 拖拽与 110ms 悬停节流窗口补充独立尾缘刷新缓冲（`pendingDesktopMoveRef`/`desktopMoveTimerRef`），在释放、失焦、切后台及卸载时清理计时器避免旧坐标回弹；更新 `window` `mouseup` 兜底监听以优先映射实际释放坐标（仅在画布未就绪返回 `null` 时回退 `lastNormPtRef`），新增 `apps/web/test/remote-desktop-pointer-drag.test.ts` 回归测试。
- 修复侧边栏在远端在线工作站 `/hello` 发现尚未完成时提前闪烁空列表/无匹配提示的问题：`agentHubHelloTracker` 追踪各 Runner 在途 `/hello` 水合集合并通过 `useAgentHubStore` 的 `hydratingRunnerIds` 暴露；`conversationList.ts` 新增纯函数 `isSidebarScopeHydrating` 按当前筛选设备、在线状态与页签收敛加载门控，`SidebarAgentHubPanel` 在当前可见列表为空且所选作用域仍在同步时复用既有 `.ah-sb-loading-hint` 提示（不遮挡已加载会话；`/hello` 失败/超时退出同步态，离线设备、归档/置顶页签与无本机水合的 `LOCAL_DEVICE` 视图不误触发）。
- 端到端透传 HTTP 429 `Retry-After` 并在 Web 端按冷却截止时间门控重试：在 `packages/plugins/src/http-resilience.ts` 新增同构 `parseRetryAfterMs`（支持 RFC 9110 delta-seconds 与 HTTP-date，默认上限 300,000 ms）；`AgentHubGatewayClient.proxyJson` 遇 HTTP 429 立即快速返回（消除 3x 重试放大与 20 秒阻塞，保留单次 Tailnet 故障切换与非幂等写零重试）并附带 `retryAfter`/`retryAfterMs`，`proxySseStream` 与 `routes-agenthub-v3.ts` 透传 `Retry-After` 头，本地直连快照增强（`enrichRemoteSessionsResponse`）保留 `gateway_retry_after_ms`；Web 端抽离 `apps/web/src/lib/rateLimitCooldown.ts` 按本机时钟记录每端点 `retryUntilMs`，`createGuardedStreamFetch`、`fetchRemoteJson`、`fetchRemoteSessionsSnapshot`、`agentHubGatewayFeedback` 与 `useAgentHubStore` 在 429 冷却期内暂停 SSE 重连、`/v3/remote/sessions` 轮询、`onWake` 与 `preloader.resync()`，切账号/切网关或登出立即清冷却，冷却到期自动恢复，并在 `formatGatewayFeedbackMessage` 如实展示退避秒数。
- 加固 Android 网关代理（`AgentHubGatewayClient`、`LoopbackControlServer`、`LoopbackV2Routes`）：单飞 GET 合并在自定义 `readTimeoutMs != READ_TIMEOUT_MS` 时跳过合并，防止后台 5 秒 `RemoteWorkMonitor` 轮询与前台 20-30 秒会话读取互相截断；抽离 `AgentHubResponseValidator` 拦截 JSON 路由的 2xx HTML/非 JSON 响应为 HTTP 502 `GATEWAY_HTML_INTERSTITIAL`（保留超 32KB 大 JSON 与显式 `application/json` 零 DOM 快通），并在 `/v3/remote/stream` 写入 SSE 响应头前校验上游 `Content-Type: text/event-stream`（非 SSE 2xx 返回 HTTP 502 `GATEWAY_HTML_INTERSTITIAL` / `INVALID_SSE_CONTENT_TYPE`）；抽离线程安全 `ActiveSseConnectionRegistry` 并在网络切换/断网、登录/登出、账号切换清理与回环服务关闭时立即断开直连 SSE 套接字。
- 修复 Streamable HTTP MCP 客户端（`apps/server/src/mcp-client.ts`）在异常 2xx 响应下静默返回假成功（`ok: true` / `isError: false`）的问题：`postRpc` 改为先校验 `!res.ok`（非 2xx 错误响应继续保留 `res.statusText` 回退与热会话 HTTP 404 重初始化），对 2xx 响应直接 `await res.text()` 不再吞掉体部 TCP 重置/超时/中止异常；移除 `text/event-stream` 的末条通知回退并要求请求匹配 `m.id === payload.id`，仅允许 JSON-RPC 通知（如 `notifications/initialized` HTTP 202）返回空非 SSE 响应体；`finalizeCall` 要求响应对象具备自有 `result` 键（保留合法 `result: null`）或纯 `error` 对象，对非幂等 `tools/call` 保持零盲重试，并新增回归测试 `apps/server/test/mcp-http-response.test.ts`。
- 修复 `FcmPushService.sendNotification`（`apps/server/src/fcm-push.ts`）两项推送可靠性缺陷：将规范化 `cleanDeviceId` 纳入 `dedupKey`（含 `cancel_approval` 与常规推送），使面向不同 `deviceId` 的定向推送各自独立投递而不被误去重或合并至首台设备（保留空 `deviceId` 广播去重与同设备并发合并）；在批量投递遇 FCM HTTP 401 时清缓存、单次刷新 OAuth2 `accessToken` 并重试当前及后续设备，若 OAuth2 刷新失败或重试仍返回 401 则快速中止批次并将剩余设备计入失败，避免重复换票与复用失效令牌。
- 修复 ACP 插件桥接器（`apps/server/src/osmat-acp-plugin-bridge.ts`）未校验终止 `run_done` SSE 事件导致非取消流提前 EOF 误报 `stopReason: "end_turn"` 的问题（非取消流未收到 `run_done` 时立即返回 JSON-RPC `-32000` 错误，保留取消路径的 `stopReason: "cancelled"`），并修复独立 ACP 服务（`apps/server/src/acp-server.ts`）中 `handleRpcLine` 与 `handlePromptRequest` 缺少异常捕获导致未处理错误落入 `attachAcpStdioServer` 并丢失原请求 ID（回传 `id: null`）的问题（未取消时保留原 `reqId` 返回 `-32603`，取消路径继续返回 `stopReason: "cancelled"`，无 `id` 通知不回发错误）。
- 将 `apps/server/src/android-apk-inspector.ts` 的 `inspectAndroidEdgeBuild` 路径重构为异步流式 I/O，消除 `GET /v1/mobile/apk-status` 阻塞主服务事件循环的问题：抽离共享 ZIP EOCD 与 Central Directory 解析辅助函数（保留同步导出的 `inspectApkZipBuffer` 与 `inspectApkZipFile` 向后兼容）；新增 `inspectApkZipFileAsync` 通过 `fs/promises.open` 定位读取 EOCD 尾窗与 Central Directory 并在 `finally` 关闭句柄、经 `createReadStream` 流式计算 SHA-256，复用按 `size` 与 `mtimeMs` 校验的 `APK_INSPECT_CACHE` 及不绑定调用方 `AbortSignal` 的并发在途去重 `Map`；将 APK 目录扫描与 `build.gradle.kts` 版本读取改为异步缓存并在 `inspectAndroidEdgeBuild` 内并发执行，在 `apps/server/test/m3-android-routes.test.ts` 补齐缓存失效、并发去重、损坏候选回退与低事件循环延迟回归测试。
- 优化 `WorktreeSlotManager` 重叠雷达扫描与槽位变更检测性能（`apps/server/src/worktree-git-helpers.ts`、`apps/server/src/worktree-slot-manager.ts`）：新增 `parseNumstatZ` 将 `git diff --name-only --no-renames -z` 合并进 `git diff --numstat --no-renames -z`（单槽位 `git` 子进程数由 4 降至 3，保留二进制、空格、制表符与 Unicode 路径语义）；扫描路径以异步 `fs.promises.access` 替代同步 `existsSync`（保持 `isRunnableSlot` 同步契约不变）；`scanOverlapRadar` 并行执行主仓 `rev-parse` 与脏文件扫描、通过 `mapWithConcurrency` 将槽位并发检测上限收口至 4，并对未变化槽位跳过 SQLite 写入、将有变更或缺失槽位的 `UPDATE` 合并至单次 `BEGIN IMMEDIATE` 事务（仅在受保护 `UPDATE` 影响 0 行时回退 `getSlot` 防止已关闭槽位复活）。
- 修复原生运行（`POST /v1/runs/stream`）在启动预热阶段中止仍需等待慢速上游模型发现、宿主探测与技能加载完成才释放工作区租约并继续发出 `run_start`/`prompt_compiled` 的问题：抽离 `apps/server/src/pre-loop-abort.ts`（`raceWithDetachedAbort` / `PreLoopAbortError`），将预热期各异步等待（`discoverMagpieModelsReadOnly`、`resolveModelDescriptor`、`probeHostCapabilities`、`resolveWorkspaceSkillsAsync` 及 `omo-dag` 二次发现）与 `runCtrl.abortController.signal` 解耦竞速并在 `finally` 中及时移除 `abort` 监听，不中断共享 `cacheState.inFlight`/`hostCapsInFlight` 探测；进入 `runAdaptiveAgentLoop` 前增加 `signal.aborted` 守卫并在预热中止时输出单条 `turn: 0`、`aborted: true` 的 `run_error` 后交由 `finally` 立即释放协作租约与活跃运行注册；同步在 `packages/harness/src/agent-loop.ts` 入口增加 `if (signal?.aborted)` 早退守卫（经 `agent-loop-helpers.ts` `buildEarlyAbortedLoopResult` 返回中止结果），零污染 `promptCache` 与会话条目。
- 加固 Android `OsmatAssistSession` 密码捕获期脱敏（`apps/android-edge`）：在 `walkViewNode` 中联合 `isPasswordInputType` 与新增的 `isHtmlPasswordInput`（大小写与空白无关地识别 WebView `<input type="password">`），命中密码节点时跳过收集 `text`/`contentDescription`，并在 `onHandleAssist` 经 `buildSnapshot` 落盘 `HeraldAssistService.latestSnapshot` 时对 `passwordDetected` 页面清空 `visibleTexts`（保留 `hasPasswordNode` 与包名/页面元信息，维持 `CashierHardFence` `CASHIER_HARD_FENCE_BLOCKED` 阻断）。
- 抽离同构代码大纲提取与点分令牌预过滤模块 `packages/harness/src/code-outline.ts` 并从 `@osmat/harness` 导出，统一 `apps/server/src/code-intel-and-edit.ts` 与 `packages/harness/src/production-tools.ts` 的非 TS 正则符号提取与文件预过滤（移除重复 `ISO_OUTLINE_LINE_RE` / `extractIsomorphicOutline` 与 `REGEX_SYMBOL_PATTERNS`）：`searchWorkspaceSymbols` 与 Harness 回退改用按 `.` 拆分的全令牌预过滤，修复 `ClassName.methodName` 限定方法名零命中问题；拆分 Rust（支持 `pub`/`pub(...)`、`async`/`unsafe` 与 `impl`）、Python（仅顶层非 `_` 符号标为 `exported: true`）、Go（支持值/指针接收者方法、包函数、类型与常量，按首字母大写判定导出）及 Kotlin/Java（支持常见可见性与声明修饰符及 `enum class`，非 `private`/`internal` 标为导出）规则，并补充服务端与 Harness 回归测试。
- 修复 `@osmat/harness` 在技能变更（`skill_manage`）、OMO-DAG 模型切换与读写子 Agent 委派时整会话清空提示词缓存并跨分支泄漏未压缩记忆的问题：将 `prompt-branch-slot.ts` 的 `detachForToolChange` 泛化为 `detachForPromptChange`（经 `advanceBranchKey(..., { keepFrom: true })` 仅分离当前活跃分支槽位），在 `agent-loop.ts` 的 `hostHandlers.onSkillMutated` 与 OMO-DAG 模型切换路径移除整会话 `promptCache.invalidate(sessionId)` 并改为按 `toolsChanged || skillsDirty` 或模型切换分离分支槽位，复用 `computePromptConfigurationHash`（已含 `activeSkillsFingerprint` 与 `model.id`）驱动真实配置变更重编译并保留 `frozenMemorySnapshot`；同时在 `agent-loop-subagents.ts`（`buildIsolatedSubagentHostHandlers` 与 `runIsolatedDelegatedSubagent`）显式置空 `onSkillMutated: undefined`，防止读写子 Agent 触发父会话回调或驱逐父级提示词缓存。
- 新增共享无障碍滚动代码区原语 `ScrollableCodeRegion`（`apps/web/src/components/ScrollableCodeRegion.tsx`，支持 `pre`/`div` 多态渲染、静态 `tabIndex={0}`、`role="region"` 与必填 `aria-label`），并在 `apps/web/src/styles/cds-tokens.css` 统一提供 `.scrollable-code-region:focus-visible` 内缩 2px 焦点框（`outline-offset: -2px`）以防 `overflow: hidden` 父容器裁切；同步迁移 Markdown 代码/差异块、`UnifiedDiffViewer`、`AgentHubApprovalCard`、`ComposerApprovalBanner`、`ContextWorkspaceFilesPanel`、`ContextCollabPanel`、`CheckpointsModal`、`MagpieStage`、`MagpieTelemetrySheet` 与 `ToolCodeSection`，补齐键盘聚焦与滚动可操作性（WCAG 2.2 SC 2.1.1 / 2.4.7 / 4.1.2）。

- 修复 `ProductStore.branchSession` 在省略或空白 `entryId` 时忽略 `source.activeLeafId`、复制全部兄弟分支条目并将 `branchedFromEntryId`/`activeLeafId` 错设为数组末项的问题（显式 `activeLeafId: null` 分支返回空记录且保持 `activeLeafId: null`，失效叶节点平滑回退为空分支）；同时收紧 `branchSession` 的 `resolveBranchTodos` 回退守卫（仅在 `source.activeLeafId !== null` 且分叉目标等价于当前有效叶节点时才透传 `source.todos`，避免空根分支、历史节点或失效叶节点分叉泄漏主干待办），并为 `ProductStore.getSessionPage` 与 `GET /v1/sessions/:id?branch=active&limit=...` 补齐 `activeBranchOnly` 过滤（含冷 SQLite 会话按父指针解析活跃分支与准确 `totalEntries`），消除分页响应中的兄弟分支泄漏。
- 加固 `NodeWorkspaceOperations`（`apps/server/src/workspace-ops.ts`）：抽离共享 `isBinaryBuffer`（检查前 8192 字节 NUL 字节）统一覆盖 `readFile({ forCheckpoint: true })`、常规 `readFile`、`editFile` 与 `deleteFile`，二进制检查点改为返回 `truncated: true` 哨兵以保留 `read-before-write-lock` 存在性语义并避免 U+FFFD 损坏；`editFile` 补齐 `stat` 常规文件与 16 MiB 上限校验；修复 `startAnchor`..`endAnchor` 传入空 `newText` 时多插入空行的问题；`execShell` 在 `finish` 所有退出/超时/中止/异常路径无条件失效 `filePathsCache`，确保紧随其后的 `listFilePaths()` 立即反映文件变更。

- 加固 `DeclarativeMemoryStore` 边界、脱敏与 Kibitzer 守卫：`DeclarativeMemoryStore` 构造初始化按 `MEMORY_CHAR_LIMIT`（2200）与 `USER_CHAR_LIMIT`（1375）保留最新有效条目并对超长单条安全截断；`SECRET_PATTERNS` 补齐 AWS `AKIA`、Slack `xox*` 与 PEM 私钥（含未闭合/截断块）脱敏并移除索引耦合，`patch()` 汇总两轮规范化的 `redactedCount`/去重 `warnings` 并合并重复条目；`evaluateKibitzerMemoryNudge` 新增 `empty_nudge_text` 拒绝空输入、按 `injectedLinesCount + nudgeOwnLines <= 200` 校验合并行数上限，并补齐英文缩写（`you're`/`you've`/`you'll`/`you'd`/`yourself`）与中文第二人称指令（`你应该`/`你可以`/`你不能`/`你别`/`你最好`）的声明式改写。
- 多 Agent 协作 Shell 守卫补齐（`collab-shell-guard.ts`、`collab-shell-windows.ts`、`collab-guards.ts`、`repo-arbiter.ts`、`arbiter-workspace-ops.ts`）：移除 `detectDestructiveGitCommand` 对非 `git` 命令的提前放行并新增可选 `writeScope`/`cwd` 参数与准确冲突码（`READONLY_MODE` / `OUT_OF_SCOPE` / `HOTSPOT_PROTECTED` / `DESTRUCTIVE_GIT_BLOCKED`）；`readonly` 与 `scoped_shared` 模式同步覆盖 POSIX 工具与 Windows `powershell`/`pwsh`/`cmd` 嵌套解析、PowerShell 写/删 cmdlet（`Set-Content`/`Out-File`/`Add-Content`/`Clear-Content`/`Remove-Item`/`Copy-Item`/`Move-Item`/`Rename-Item`/`New-Item` 等）及 `[IO.File]::*` 静态写盘拦截（无法解析目标路径时 fail-closed），并由 `RepoArbiter.checkShellCommand` 与各执行入口（`exec_shell`、`bg_process`、`termux_exec`、`/v1/arbiter/shell`）透传相对仓根规范化的 `cwd`。
### 2026-12-23 · 桌面单实例即时 IPC 受理与旧版 Runner 接管加固

- 抽离 `apps/desktop-win/src-tauri/src/single_instance.rs`，在 `:4392` `TcpListener::bind` 成功后立即以同目录临时文件 + `rename` 原子写入 `instance.token` 并启动接收线程，在 `.setup()` 完成前即刻回复 `OSMAT_ACK` 并缓存 `SHOW`/`QUIT` 指令待回调挂载后重放（`QUIT` 优先于 `SHOW`）；`AddrInUse` 时按有界退避重试（`150/200/250ms`）并在持续失败时 fail-closed 退出，非静默托盘启动（`!opts.headless_tray`）同步弹出原生 `MessageBoxW` 提示端口冲突或旧实例无响应/令牌损坏，防止启动期双击产生重复宿主与 `:4390` 本地 Hub 会话令牌冲突（保留自测模式豁免）。
- 调整 `takeover_legacy_runner` 顺序：先执行 `start_osmat_runner_locked(None, false)`，仅在 `osmat-runner` 成功启动后才通过 `disable_legacy_startup_after_start` 备份并禁用旧版 Startup 启动项；备份失败时返回 `LEGACY_STARTUP_BACKUP_FAILED` 错误态与提示，不再静默丢弃错误。

- 修复上下文压缩在用户轮次边界切分未能降低 Token 时（`overflow-recovery` / `threshold` 且非 `foldOnly`）跳过压缩或中止溢出错恢复的问题：在 `packages/harness/src/agent-loop-helpers.ts` 新增纯函数 `findAssistantCutEntryId`（保持 `findFirstKeptEntryId` 签名与默认返回值向后兼容），并在 `prepareCheckpoint`（`packages/harness/src/agent-context.ts`）于用户边界切分出现 `tokensAfter >= tokensBefore` 时单次重排至最新完整 `assistant` 批次边界，完整保留工具调用/结果配对与签名思考块（Gemini `thoughtSignature`、Anthropic `thinkingBlocks`），同时维持 `manual` / `model-self-checkpoint`、`tokensAfter < tokensBefore` 提交门禁及常规多轮压缩行为不变。
- 修复旧版网关 `POST /v3/remote/archives` 返回 HTTP `404`/`405`/`501` 时 `archivedSessionsStore` 无限后台重试与错误提示的问题：新增 `isUnsupportedArchiveGatewayError`（显式排除 `session_not_found`/`device_not_found`/`runner_not_found` 等业务 `404`）、按网关源与账号作用域追踪 `ArchiveSyncCapability` 并通过 `useSyncExternalStore` 响应式暴露 `localOnly`；首次确认网关不支持后清空该作用域待发送队列、保留本机归档并停止后续轮询重试，`useAgentHubStore` 改为一次性提示当前网关仅本机归档，切换账号/网关或断连重连后自动重置探测。
- 对齐 Node（`runner-status-probe.ts` / `agenthub-runner-sidecar.ts`）与 Rust（`osmat-runner/src/process_probe.rs`）本机 Runner 端口探测契约：将 `osmat-runner` 冷启动期返回的 HTTP 200 `{"type":"error","result":{"code":"daemon_starting"}}` 识别为启动中而非端口冲突（`AgentHubRunnerSidecarManager.start()` 在 `startupTimeoutMs` 内等待就绪并复用，不重复拉起子进程且超时以 `502 RUNNER_START_FAILED` 干净退出）；Rust 侧在 TCP 建连后区分写/读超时（`TimedOut`/`WouldBlock` 且无非 HTTP 数据时归类为探测超时/启动中，与 Node 侧一致）与明确的非 Runner 占用（立即断连/重置、短非 HTTP 横幅或非 Runner 响应标记 `port_occupied_by_other: true`），并保留既有 `running_pid`/`managed_pid` 抑制与非 Runner 响应拦截。
- 修复 `@osmat/harness` 延迟工具激活顺序、兜底 `extraToolExecutor` 回退与分级工具模式一致性：抽离 `packages/harness/src/agent-loop-tool-surface.ts` 收拢延迟工具激活、门控与分级工具面逻辑；`gateAndActivateToolCall` 经 `resolveToolSchemaForCall` 联合 `toolSchemaMap` 与 `deferredToolPool` 完成权限与参数校验，仅在重复调用、JSON 解析、参数校验与审批门控全部通过后再调用 `maybeAutoActivateDeferredTool`，避免畸形或被拒调用污染 `activeTools` 与 `system_delta`；`executeExtraToolSafely` 新增 `allowFallthrough` 与 `'fallthrough'` 返回态，使兜底 `extraToolExecutor` 对内置工具返回 `null` 时正常回退至 `dispatchWorkspaceOrCodemodeTool` 并保留只读/读写缓存（显式 `extraTools` 或实际处理/异常仍按 `#152` 清空缓存并按无处理器失败）；`initializeLoopToolSurface` 在保留 `#322` 统一宿主工具过滤的基础上统一使用 `tiered` 标志替代硬编码 `pi-sovereign`，使 `omo-guarded`/`omo-dag` 分级会话首轮延迟加载 `extraTools` 并在恢复时仅重放有效发现（跳过 `blocked`/`failed` 条目）。
- 私密记忆召回排除与 Android SSE/会话持久化脱敏：`packages/harness` 的 `recallSession` 与 Android `OnDeviceContextTools` 的 `recall` 均跳过 `memory_manage`（含 `extra__memory_manage` 与 `memory_manage__*` 变体）工具历史；Android `OnDeviceAgentRunner` 在 `tool_start`、`tool_end`（`output` 与 `outputPreview`）及会话持久化（`StoredToolCall.argumentsJson` 与 `tool` 输出）中统一输出与桌面端一致的 `RedactedMemoryEnvelope`（`redacted` / `name` / `summary` / `view`），同时保持当前回合内模型上下文 `cleanedForModel` 完整可读。
### 2026-12-23 · Android 悬浮窗生命周期与 WebView 恢复连续性加固

- 修复 Android WebView 渲染进程崩溃或后台恢复重建时丢弃当前本地/远端会话且在后台空转计时器的问题：`WebViewRecoveryHelper` 新增 `resolveRecoverySessionKey`（按 `pendingDeepLinkSessionKey` > `floatingSessionKey` > `activeSessionKey` 保留会话键）与 `shouldPauseRecoveredWebView`，`MainActivity.recoverWebViewSurface` 在重建重载前写入待恢复会话键，并在 Activity 处于非 `STARTED` 且无悬浮会话展示时立即暂停新 WebView 与计时器。
- 修复锁屏后已展开悬浮窗滞留后台并抑制任务提醒的问题：`OsmatWorkOverlayManager` 新增 `shouldCloseSessionWindowOnScreenChange` 并接入 `onScreenInteractiveChanged` / `ACTION_SCREEN_OFF` 主线程处理，关闭 `sessionWindow`、归还并暂停 WebView、复位 `showingSession` 以恢复任务完成与审批通知。
- `AndroidManifest.xml` 为 `MainActivity` 补齐 `smallestScreenSize` 配置变更声明，避免折叠屏展开/折叠或分屏缩放触发 Activity 重建导致当前对话与听写中断。
### 2026-12-23 · 截屏 MIME 嗅探、Android Gemini 函数响应轮次隔离与纯图实时引导保留

- 修复 `phone_screen_observe`（`packages/harness/src/production-tools.ts`）硬编码 `image/png` 与 `phone-screen.png` 导致 Android JPEG 截屏触发 Anthropic HTTP 400 的问题：新增同构 Base64 魔数嗅探（`PNG`/`JPEG`/`WebP`/`GIF`）并回退校验 `screenshotMime`，保留无魔数旧调用方默认 `image/png` 语义。
- 对齐 Android `PhoneWireGeminiAndPayloads.buildGeminiPayload` 与 TS `wire-gemini.ts`：为 `GeminiContentTurn` 增加 `isFunctionResponse` 判别位，按 `role + isFunctionResponse` 合并相邻轮次，并将工具附带图片与后续 `User` 引导隔离出纯 `functionResponse` 轮次，避免触发 Gemini HTTP 400。
- 修复 `packages/harness/src/agent-loop.ts` 的 `drainCleanSteers` 仅按非空文本过滤导致丢弃纯图实时引导（live steer）的问题：在模型支持视觉输入（`allowImages` 为真）时保留含图片的纯图引导，不支持视觉输入时继续丢弃以免注入空用户轮次。

- 修复空闲 Codex 会话接管在存在 `execution_state="unknown"` 兄弟预览/已释放绑定时误拒，以及接管命中兄弟 `ownerId` 时闪烁"正在连接远端会话…"与空白历史帧的问题：`takeOverIdleCodex` 改为经 `enrichTakeoverSessions` 统一丰富全部匹配绑定（仅对显式桌面非活跃的 `unknown` 预览绑定结算为空闲，严守 `running`/`awaiting_permission`/`awaiting_input`/`releasing_control`/`desktopActive`/`hostGeneration` 失配的单写入阻断）；`applyConfirmedControlToSessions` 在 `ownerId` 尚未进入本地 `sessions` 时即时 upsert 确认绑定，并在 `changeSessionControl` 切换目标前经 `migrateCachedRemoteSessionEvents` 将 `sessionEventCache` 事件与指令不可变重写内嵌 `hub_session_id` 并以复位游标安全迁移至 `ownerId`。
- Android 跨设备委派工作区解析与 Harness 整数校验对齐：在 `apps/android-edge` 抽离 `AndroidCrossDeviceWorkspaceResolver.kt`，对齐桌面端 `isEphemeralRemoteWorkspace`、`normalizePathSlashes` 与 `canonicalWorkspacePathKey` 规则，`executeDispatchSession` 默认工作区跳过临时目录并支持 Windows 路径归一化匹配与顶层 `targetRunner` 回退；`pc_list_devices` 改用 `json.parseObjectOrNull` 防止畸形 2xx JSON 抛出 `SerializationException`（返回 `INVALID_SESSIONS_SNAPSHOT`，同时保留 `AgentHubGatewayClient.wrapJsonOrError` 零 DOM 快通路径），并补齐顶层 `id`/`device_name`/`workspaces`/`workspace_labels`/`available_agents` 回退；`@osmat/harness` 的 `validateToolCallArguments` 新增 `spec.type === "integer"` 校验，拦截非整数数值与字符串游标。
- 远端待发队列写入串行化与重连同步：在 `useRemotePromptQueue` 中为同一 `RemoteQueueScope` 新增按作用域 FIFO 串行写队列（`enqueue` / `remove` / `steer` 顺序执行并沿用最新 `scope.revision`，不再因 `scope.writing` 静默丢弃），切换会话或网关（`!isCurrentScope()`）时自动取消尚未派发的排队写操作防止跨会话串台；`enqueueRemoteQueueDraft` 将 `retryMap` 读写延迟至实际派发当刻，避免并发中止覆盖既有失败草稿的幂等 `clientCmdId`；监听 `active?.online` 变化与 `window` `online` 事件触发即时 `list` 刷新，避免重连后 `queue_conflict` 冗余往返；`AgentHubComposerDock` 向 `AgentHubComposer` 透传独立的 `queueMutating` 标志，经 `ComposerToolbar` 的独立 `sendDisabled` 属性仅在队列写操作进行中禁用发送按钮与键盘提交（运行中入队保持禁用态发送按钮，不原地切换为停止按钮误触中断），且不再因工作站正在排空前序排队消息而阻塞新消息入队。
- 远端提示词队列错误透出、一键重试与编辑解阻：`AgentHubComposerDock` 透传 `bufferedPayload?.error` 与队首暂停态（`queued[0]?.state === 'failed'`），`formatRemoteQueueError` 扩展可选 `isEn` 参数支持双语错误码映射且不泄露原始堆栈，新增 `isIndeterminateRemoteQueueError` 识别不确定回执；抽离 `AgentHubQueuedBanner`（含 `role="status"` 与 `aria-live="polite"`）展示失败原因、翻页后保留队首暂停提示与一键 `重试`/`Retry` 按钮（按发起时的 `capturedScopeKey` 隔离异步失败回退防止跨会话串写草稿与附件，不可直发且队尾仍有排队项时禁用重入队以保持 FIFO 顺序，对 `indeterminate`/`command_outcome_unknown` 隐藏免确认一键重试仅保留编辑恢复确认）；解除有草稿时 `编辑`/`Edit` 按钮禁用并同步更新 `draftRef.current`，同时为 `AgentHubComposer` 补齐 macOS `Cmd+Enter` 提交对齐。
- 修复 `AgentHubGatewayClient` 在 Tailnet 路由响应头返回后立即清空 `retryAt` 冷却并将 `response.text()` 留在路由循环外读取导致的体部重置放大与卡顿问题：新增路由内体部缓冲（`sendRemoteText`）与有界体部超时（`TAILNET_BODY_TIMEOUT_MS`，按调用方 `timeoutMs` 折半夹紧），仅在 `response.text()` 完整读完后清除 `retryAt`；`GET` 遇体部 TCP 重置/提前 EOF/体部超时时取消残余流、标记 60 秒冷却并单次切换至公网网关，`401`/`403`（含体部断连）与 `3xx` 绝不绕过回落，非幂等写请求（`POST`/`PUT`/`PATCH`/`DELETE`）仅标记后续冷却并抛出错误（零重复写），调用方主动取消立即返回 `499 CLIENT_ABORTED` 且不误拉黑路由；`proxySseStream` 保持原有流式路径不变。
- 修复插件停用后主舞台滞留及 Magpie/Dovet 配置表单状态缺陷：`App.tsx` 经 `pluginStageGuard.ts` 派生 `effectivePrimaryStage`，在 `useMagpiePluginStore` / `useDovetPluginStore` 确认插件停用（含 `true -> false` 切换与初始配置加载确认停用，保留已启用插件刷新还原）时重置 `primaryStage` 至 `'local'` 并清理 `stageTrail`，同步在 `OsmatRemoteHeader` 校验插件启用态以恢复本地会话顶栏、`document.title` 与 `Ctrl+F`；`MagpiePluginSheet` 在编辑连接字段时中止在途探测并清空过期结果、取消复用主网关时隐藏主模型 Key 掩码并新增 `clearApiKey` 清除控制（透传至 `saveConfig` 与 `MagpieProbeDraft`）；`DovetPluginSheet` 补齐 `<form noValidate>`、`dirtyRef`/`wasOpenRef` 防后台重载覆盖、经 `probeDovetPlugin`/`useDovetPluginStore` 透传 `AbortSignal` 的探测取消与序号守卫，以及失败探测 `role="alert"` 播报。
- 修复 Chat Completions 推理模型在非 OpenAI 供应商下的三处兼容缺陷：`packages/plugins/src/wire-sse-parsers.ts` 与 Android `PhoneDirectWireClient` 在 `delta.reasoning_content` 为空字符串 `""` 时回退读取 `delta.reasoning`（按 `length > 0`/`isNotEmpty()` 判定以保留合法空白分片）；`buildOpenAiCompletionsBody` 在 `msg.thinking` 为空时从 `msg.thinkingBlocks` 拼接非空 `thinking` 块回放为 `reasoning_content`（跳过 `redacted_thinking` 并继续对 OpenAI/Azure/Google 端点省略）；`isOpenAiReasoningModel` 改为仅按剥离末段 `/` 后的裸模型 ID 匹配 `o1`/`o3`/`o4`/`gpt-5`，使 DeepSeek/Qwen/Fireworks 等非 OpenAI 推理模型发送 `max_tokens` 而非 `max_completion_tokens`（同时保留 `reasoning_effort`）。
- 修复 `@file` 工作区文件补全缓存竞态与离线缓存毒化问题：`createWorkspaceFilesCacheController` 拆分 `workspaceEpoch`、`rootReqSeq`、`inFlightRootKey` 与按子目录隔离的 `subDirSeqs` 并在根扫描完成时按 `path` 合并去重，防止首扫期间快速输入 `@dir/` 丢弃根目录文件树或重复发起根扫描；`fetchProductWorkspaceFiles` 与 `listWorkspaceTree` 新增可选 `throwOnError` 选项（默认 `false` 保持既有调用方兼容），`useComposerAutocompleteController` 将 `store.connectionMode` 纳入 `cacheKey`，使离线/超时不锁定空缓存且重连后自动重新加载。

- 修复草稿持久化 `useDraftPersistence`（`apps/web/src/utils/experienceContinuity.ts`）每次按键重复拆装 `pagehide`/`visibilitychange`/释放前刷新监听及挂载即无条件写盘的问题，并在 `writeSessionDraft` / `migrateSessionDraft` 中先删后写提升最近编辑草稿至 LRU 队尾（命中队尾且文本未变时跳过写盘），避免 36 条上限误淘汰正在编辑的旧会话草稿。

- 修复 Web 端语音听写（`apps/web/src/utils/dictation.ts` 与 `apps/web/src/components/ComposerToolbar.tsx`）两项缺陷：自然停顿触发 `onspeechend -> onend` 或 `onerror('no-speech')` 时若已捕获非空预览文本则直接提交而非丢弃为 `no-speech`，`processing` 阶段存在非空预览时保持"完成"按钮可用，并为 `dictationLanguage` 增加 `parseLocaleTag` 与空值守卫以跳过畸形 `navigator.languages` 标签并回退至默认区域语言（本机与 AgentHub 远端双轨输入框共用，不影响 Android/Windows 原生听写）。

- 流式代码块跳过语法高亮与缓存写入：修复 `FencedCodeBlock`（`apps/web/src/components/MarkdownCodeAndBlocks.tsx`）在 `isStreaming` 期间每次增量更新均触发 `getCachedHighlightedTokens` / `highlightCodeTokens` 正则扫描并挤占全局 128 槽 `highlightTokensCache` 的问题；流式阶段直接以纯文本渲染（保留复制、换行切换、`findQuery` 检索高亮与 `diff` 行渲染），在闭合围栏到达或流结束时仅执行一次缓存高亮，补充回归测试（`apps/web/test/perf-rendering-isolation.test.ts`）。

### 2026-12-23 · Magpie 脱敏凭据保护、主端点切换、强刷缓存驱逐与双端一致性修复

- 修复 `PATCH /v1/plugins/magpie/config`、`POST /v1/plugins/magpie/probe` 与 `MagpiePluginStore.updateConfig` 未忽略含 `••••` 的脱敏占位符导致覆盖真实 `apiKey`/`cfClientSecret` 并触发 Undici `ByteString` 异常（HTTP 502）的问题，统一复用 `isMaskedApiKeyPlaceholder`。
- 修复 Node（`MagpiePluginStore.resolveTargetBaseUrl`）与 Android（`SecureConfigStore.resolveEffectiveMagpieUrl`、`MagpieCloudGatewayClient.resolveEffectiveConnection`）在 `reusePrimaryEndpoint: true` 时仍优先回退到残留自定义 `baseUrl` 的问题，确保复用主网关时严格解析至主地址、关闭时严格使用自定义地址。
- 修复 Node `GET /v1/plugins/magpie/dashboard?refresh=1` 在上游故障时未删除 `state.cache` 对应条目导致后续普通读取误命中旧 `ok: true` 缓存的问题；统一 `readJsonBody` 在 JSON 语法错误或非对象载荷时抛出 `HttpPayloadError(400, 'invalid_json', ...)`，避免 `sendMagpieError` 误报 HTTP 502；同步补齐 Android `LoopbackMagpieRoutes` 的 `POST /mcp/call` 参数对象校验（`.objOrNull()`）与 `GET /mcp` 路径空格 `%20` 编码。

- 修复网关模式切换工作区遇 `/v1/auth/me` 瞬态错误仍误报"已切换工作区"并残留 `bootError` 劫持后续退出登录的问题：在 `PlatformGatewayShell` 中分离内部启动加载与上下文 `refreshAccount()`（刷新失败直接抛出而不污染 `bootError`），在 `signOut()`、`notifyAuthExpired()` 与 `onAuthenticated()` 中显式清理 `bootError`，并在网关错误卡片挂载期间监听 `window` `online` 事件自动重试启动加载；`PlatformAccountPanel` 切工作区时统一以 `busyKey.startsWith('ws:')` 锁住全部工作区切换按钮，校验 `refreshAccount()` 返回值与异常并通过 `PlatformInlineErrorBanner` 提供就地重试。

- 修复折叠展开项或切换工具/思考显示偏好触发浏览器收缩钳位（`maxTop < scrollTop`）时阅读锚点漂移与底边自动跟随静默失效的问题：在 `chatViewportStage.ts` 抽离共享 `isBrowserShrinkClamp` 并在 `useChatViewportStage.ts` 收缩钳位帧执行消息锚点恢复；当恢复位置触底或原锚点卡片被偏好隐藏且时间线仍有其他条目时释放陈旧 `readingTop` 以恢复实时跟随，同时保留部分历史重载恢复保护（原生 `OsmatRemoteTimeline`、远端 `AgentHubMainStage` 与 `DovetStage` 共享生效）。

- 修复本地新会话 `GET /v3/remote/events?after=0` 返回空事件列表时丢弃本地结果并无条件回退云端导致未配置返回 503、云端 502 三次重试放大或慢云端阻塞的问题：未配置云端时直接返回本地空事件（HTTP 200），已配置云端时对云端探查限时 `2500ms` 且禁重试（`maxRetries: 0`），保留云端正常历史与 `401`/`403` 鉴权错误，其余超时或 5xx/传输故障优雅回退本地空事件；同步为 `GET /v1/agenthub/overview` 云端会话拉取补齐请求级 `AbortController` 与 `2500ms`/`maxRetries: 0` 上限，避免突破 Web 4000ms 超时丢失本地工作区与 Runner 状态。

- Magpie 控制台手动强制刷新、空快照配额回填、诚实模型目录与 MCP 探测并发防护：`fetchMagpieDashboard` 与 `refreshDashboard` 支持可选 `forceRefresh`（仅在 `MagpieStage` / `MagpieTelemetrySheet` 手动刷新点击时附加 `&refresh=1` 绕过服务端 8s 缓存，自动加载与窗口切换保持默认缓存读取）；`refreshQuotas` 在 `dashboard` 为 `null` 时按返回配额卡水合最小诚实快照并在写入状态后弹出提示；新增结构化 `fetchMagpieModelsResultRemote`（保留 `fetchMagpieModelsRemote` 向后兼容），`MagpieStage` 模型页仅在 `ok: true` 时写入 `loadedModelsKeyRef`、移除 `store.models` 伪造回退并以 `role="alert"` 展示可重试错误或诚实空目录；`listMcpTools` 透传 `AbortSignal`，`handleTestMcp` 与 `handleQuickMcpPing` 补齐 `AbortController` 与单调序号守卫并在切换端点/禁用/卸载时中止并清理陈旧输出。

- 加固远端历史合并守卫（`mergeHistoryWithLiveEvents`）：检查 `merged` 中最后一个 `history/snapshot`（排除其后已保留在 `merged` 尾部的实时游标事件），防止迟到旧快照后紧跟 `turn/completed`/`error` 尾帧时误覆盖实时回复；同时拒绝非 `truncatedReset` 且 `live` 已有正文时的空快速恢复页，保留 `truncatedReset === true` 与 `replay_epoch` 变更重置语义（`apps/web/test/history-merge-guards.test.ts`）。

- 修复云网关 Web Push 通知点击在认证子路由与未登录/启动态丢失远端会话深链的问题：`apps/web/public/sw.js` 优先将通知投递至已打开的工作台标签页，仅存在 `/verify-email` 或 `/reset-password` 标签页时改用 `client.navigate(targetUrl)` 并聚焦（不可用或失败时回退 `clients.openWindow(targetUrl)`）；`PlatformGatewayShell` 在未登录、启动骨架与网关错误态下监听并校验同源 `osmat:open-remote-session` 消息，经 `syncRemoteDeepLinkTargetToWindow` 写入 `window.location.search` 保留至登录完成由 `useWebPushDeepLink` 消费，并在登录挂载后自动卸载预认证监听。

- 修复 `@osmat/plugins` Magpie 遥测聚合、重试分类、模型分级与 MCP 边界守卫：`summarizeUsageWindowFromSeries` 补齐分桶 `inputTokens`/`outputTokens`/`cacheReadTokens`/`errors` 与 `byAccount` 聚合（并在全序列无合法时间戳时返回 `null` 以回退 `totals`/`summary`），`MagpieCloudClient.getUsage` 返回真实 `windowed.byAccount`；`describeFetchError` 遍历完整 `cause`/`AggregateError.errors` 链识别嵌套 `TimeoutError`/`AbortError` 使超时重试封顶 2 次，同时 `fetchWithIdempotentRetry` 与 `MagpieCloudClient` 对非有限 `maxRetries`/`retryBaseDelayMs` 做有限值守卫；`resolveWireProtocol` 统一小写匹配 `provider` 且 `classifyMagpieModel` 仅基于 `raw.id` 判定 `FAST_WEAK_TOKENS`；新增 `clampQueryLimit` 与 `extractMcpRpcError` 修复 `getUsageRequests`/`getTrace` 整数 `limit` 裁剪及 `listMcpTools`/`callMcpTool` 字符串或空消息 JSON-RPC 错误透出。

- 修复 `AgentHubRunnerSidecarManager.autoBindToGateway` 并发绑定盲复用导致切号误绑与污染 `gateway-sync.json` 的问题：在 `runner-status-probe.ts` 抽离按归一化 `gatewayUrl`/`authFingerprint`/`forceRebind` 分键的 `KeyedSerialQueue` 与 `doesBindOutcomeMatchTarget`，同键并发合并一次（不共享单调用方 `AbortSignal`）、异键按 FIFO 串行执行并在结果严格匹配目标网关与指纹后才落盘 `gateway-sync.json`；同步在 `AgentHubRunnerSidecarCard` 补齐 `external_running` 远程离线告警徽章、同网关离线态一键 `forceRebind` 重新绑定按钮及 `agentHubAuthFingerprint`/`agentHubBaseUrl` 变更自动刷新，并在 `signInAgentHubGateway` 透出登录响应中的 `runnerBinding` 绑定失败原因。

- 修复 Android 切换 AgentHub 账号、替换凭据或登出后旧账号仍绑定设备 FCM Token 导致跨账号推送串台的问题：`LoopbackV2Routes` 在 `/v1/config`、`/v1/agenthub/login`（仅新登录成功后）与 `/v1/agenthub/logout` 变更前捕获旧凭据，由 `OsmatPushManager` 以有界超时（1.5s）尽力发送 `POST /v3/remote/push/fcm/unregister`（保留 `agentHubFcmSyncEnabled` 开关，离线不阻塞）并调用 `resetAgentHubSyncState()` 递增同步代次；`OsmatPushManager.syncTokenToAgentHubAsync` 增加单飞与代次守卫防止旧线程覆盖指纹；`apps/web/src/state/androidPushSync.ts` 的 `syncAndroidFcmToHub` 新增 `hubSyncInFlightKey` 与 `hubSyncSeq` 围栏，避免强制同步或中途切换 `hubOrigin` 丢注册。

- 修复快速切换工作站时旧绑定更新与快照提交覆盖远端会话实时态的问题：`applyBindingUpdatesToSessions` 接入 `resolveEffectiveBindingStateAtMs` 单调时间戳围栏，对同 `hostGeneration` 且同 `providerSessionId` 的过期绑定更新直接跳过并保持 `bindingStateAtMs` 单调递增（允许新 `hostGeneration` 或新 `providerSessionId` 正常更新）；`useAgentHubStore.refreshSnapshot` 改为函数式 `setSessions((prev) => ...)` 提交快照对账并同步 `sessionsRef.current` 与缓存写入，避免覆盖排队中的乐观/SSE 状态更新；`applyAcceptedTurnStartToSessions` 在无 `turnId` 接管控制权或设置 `turnId` 时同步推进单调 `bindingStateAtMs`。

- 远端提问卡片草稿持久化、幂等重试与状态反馈对齐：新增 `apps/web/src/state/questionDraftStore.ts` 按 `questionAttemptKey` 持久化提问选项与自定义输入草稿，在切换会话、卡片卸载与 `host_lost` 断线重连期间保留用户输入，仅在确认送达、`already_resolved`、`question_resolved`、`turn/completed`、`hostGeneration` 变更以及 `resetConnection`/`resetActionState` 时清理；`answerQuestion` 返回结构化状态（`confirmed` / `pending` / `already_resolved` / `failed`）并在 `command_outcome_unknown`、`question_unconfirmed` 与 `indeterminate` 重试时沿用稳定 `client_cmd_id`（仅明确失败后修改回答才生成新 ID）；`AgentHubQuestionCard` 补齐离线状态（`role="status"`）、3 秒/15 秒有界对账轮询与行内失败提示（`role="alert"` / `.ah-opt-failed`）。

- 修复本机直连（local-direct）在云端滞后时的三处 Codex 对账缺陷：`mergeDedupedRemoteSessions` 在权威本机绑定已接管（`control_connected: true`）或显式回报 `desktop_active: false` 时同步清理顶层与 `binding` 上陈旧的云端 `desktop_active: true`（杜绝 `control_connected: true` 与 `desktop_active: true` 并存）；在 `local-runner-merge.ts` 抽离共享能力投影辅助函数（`projectLocalRunnerCapabilities` / `mergeLocalRunnerHelloCapabilities`）并复用于 `enrichRemoteSessionsResponse` 的既有与新增 Runner 分支（同时保留云端 `workspace_labels` 与 `gateway_history`），避免既有 Runner 丢失 `codex_session_control`、`session_release`、`universal_preview`、`connect_initial_prompt`、`attach_running` 与 `codex_turn_steer`；`fetchLocalConversationSnapshotFallback` 将 `agent`/`unknown`/`remote` 等泛型占位提示视为空提示以继续执行绑定与候选推断，并对未命中候选的 Codex UUID 回退推断为 `codex`（不影响 Antigravity/ClaudeCode/ACP/Osmat）。

### 2026-12-23 · 修复 Codex 交接折叠作用域分隔符、释放后本机直连轮询与无 ID JSONL 尾部守卫

- 修复 `foldRemoteEvents`（`apps/web/src/lib/agenthubRemoteFold.ts`）构造 `scope` 缺少末尾 `::` 分隔符导致历史条目 ID 拼成 `pc::hub-1user:turn-1`、无法命中核心 `::` 别名去重而在快照切实时流时重复渲染用户消息的问题。
- 抽离纯函数 `shouldPreferLocalBackgroundPoll`（`apps/web/src/state/agentHubHistory.ts`）并接入 `useAgentHubStore.ts`，使本机直连（`localDirect`）Runner 上已释放或预览态的 Codex 会话在桌面端运行中及已有历史 `final_answer` 后均启用 `preferLocal=true` 后台轮询，持续同步桌面端新轮次。
- 修复 `shouldRejectRegressiveBackgroundSnapshot`（`apps/web/src/state/agentHubSnapshotGuard.ts`）校验 `afterLatestMessageId` 时跳过无 ID JSONL 尾部消息而误匹配旧 ID 的问题：改为检查实际末尾消息条目，放行包含新无 ID JSONL 尾部的递增快照，同时保留对真正回退前缀与末尾旧 ID 快照的拦截。

- 修复 Android 息屏场景下悬浮工作窗残留导致活动会话横幅通知被降级与 WebView 定时器未暂停的问题：`OsmatWorkOverlayManager.shouldOpenSessionWindow` 与 `openSessionWindow` 新增屏幕交互态（`PowerManager.isInteractive`）门控，收到 `Intent.ACTION_SCREEN_OFF` 时关闭已展开浮窗并暂停已停止 `MainActivity` 的 WebView 定时器；`OsmatNotificationHelper.taskInForeground` 同步按屏幕交互态门控，确保息屏期间 `osmat_alerts_v3` 正常弹出高优先级横幅提醒。

- 修复 `AgentHubApprovalCard` 本地 `pending` 反馈遮蔽服务端确认失败长达 15 秒及只读预览会话误点"取消本轮"的问题：提交时记录基准 `approval.decision` 引用，并通过纯函数优先感知新的 `decision.status === 'failed'` 立即展示失败提示与重试按钮、停止 3 秒轮询并清理过期本地反馈（保留对同失败对象重试进入 `pending` 轮询与 15 秒兜底语义）；当 `approval.canDecline === false` 且会话未接管或处于 `releasing_control` 时禁用"取消本轮"按钮、阻止无效 `interrupt` 派发并展示中英文控制权提示（点击中途失控返回 `false` 时诚实显示失败提示而非卡死在加载态）。

- 加固 Shizuku 控屏武装就绪门控与剪贴板 IPC 故障熔断：`ShizukuBinderManager.setClipboardText` 遇 `DeadObjectException`/`RemoteException` 立即触发 `disarmOnPrivilegeLoss(..., unbind = true)` 且不重试；新增 `ShizukuBinderManager.armWithSignature` 在武装前校验 `binderAlive`、`permissionGranted` 与锁屏状态，`POST /v1/android/shizuku/arm` 未就绪返回 HTTP `409` 且与 `shizuku.armed` 一致，`OsmatAndroidBridge.requestBiometricApproval` 与 Web 端权限面板同步对齐真实武装状态。

### 2026-12-23 · 路由宿主面严格门控与统一工具面过滤

- 修复 `resolveExecutionPlane`（`packages/harness/src/adaptive-router.ts`）在 `hybrid-auto` 下未校验 `profile.targetSurface === 'android'` 导致桌面与 ACP 含常见 UI/媒体词（如"购物车""暂停""播放""deeplink"）的提示误路由至 `phone-direct-api` 的问题；保留显式 `diy.defaultExecutionPlane === 'phone-direct-api'` 与 Android 端路由行为。
- 统一 `buildHarnessToolSchemas`（`packages/harness/src/agent-tools.ts`）宿主能力过滤：显式定义 `PHONE_ONLY_TOOLS` 与 `DESKTOP_ONLY_TOOLS`，在传入宿主上下文选项时跨 `readonlyOnly`、`!tiered`、`pi-sovereign` 与 OMO 分支一致剥离无 ADB 桌面端的 5 个 Android 工具及 Android 端的 2 个桌面工具，并在宿主过滤的非分层 `omo-guarded` 构建中同步省略 `codemode`；将宿主过滤标记纳入 `HARNESS_TOOL_SCHEMA_CACHE` 键避免与零参全量目录调用碰撞，移除 `initializeLoopToolSurface` 中的冗余 Android 桌面过滤。

### 2026-12-23 · SSE 帧解析与 Anthropic 回放跨端对齐

- 对齐 TypeScript 与 Android SSE 帧解析：`consumeSseStream` 新增跨分片 `pendingCr` 状态支持 `\r\n`、`\n` 与纯 `\r` 行分隔符（避免跨分片 `\r\n` 重复冲刷空帧）；抽离同构 `wire-protocol-helpers.ts`，在 Anthropic Messages、OpenAI Responses、OpenAI Chat Completions 与 Gemini SSE 解析器中按"先整体 JSON 解析、失败且含换行时按行恢复"策略兼容无空行粘连 `data:` 帧与 `[DONE]`（同时保留合法多行格式化 JSON）；Android `PhoneDirectWireClient` 补齐首行 UTF-8 BOM（`\uFEFF`）剥离。
- 保持 Anthropic 思考块索引顺序：TypeScript `parseAnthropicMessagesSse` 与 Android `PhoneDirectWireClient`（`WireProtocol.MESSAGES`）均为 `thinking` 与 `redacted_thinking` 记录 `(index, seq)` 并在收尾按索引排序，修复省略 `content_block_stop` 时块序反转问题，且不改变 Gemini `thoughtSignature` 处理。
- 跨端 Anthropic 工具 ID 规范化与空文本缓存守卫：TypeScript `formatAnthropicMessages` 与 Android `PhoneWireGeminiAndPayloads.buildAnthropicPayload` 统一按请求确定性映射非法跨供应商工具 ID（如 `functions.read_file:0`、`a.b`/`a:b`）至无碰撞 `^[a-zA-Z0-9_-]+$`（合法 ID 原样保留），并同步修复 Android 空用户 `tail.textOnly` 误附 `cache_control` 的问题。

- 修复 Markdown 流式渲染对独立 `\r` 换行的折叠与未闭合 `\[` 展示公式提前 settle 导致的缓存失效：在 `MarkdownExtras.tsx` 与 `MarkdownView.tsx` 共享 `normalizeMarkdownLineEndings`（统一将 `\r\n` 与独立 `\r` 归约为 `\n`），并在 `splitMarkdownBlocksWithSettleOffset` 中对代码围栏与行内代码跨度之外的未闭合 `\[` 推迟推进 `settledOffset`/`settledCount`，在闭合 `\]` 到达时保持 `stepStreamingMarkdownCache` 零全量重解析与原生/远端 100% 块切分一致（`apps/web/test/markdown-cr-and-bracket-math.test.ts`）。

- 桌面托盘重开本地对话连续性：在 `osmat.v25.stage-state`（`PersistedStageState`）中持久化 `lastLocalSessionId`（兼容缺失或非字符串旧载荷），并在 `useProductStoreAux.ts` 新增纯函数 `resolveBootstrapLocalSession` 按 `?session=` > 活跃未归档/未删除 `lastLocalSessionId` 恢复本地会话；冷启动期间保留待恢复 ID 跨越 `browser-local`/`sessionsUnavailable` 唤醒重试并按需触发 `loadHistory`，在新建对话（`openWelcome`）、归档/删除当前会话及切换网关（`saveGatewayBaseUrl`）时清零，避免回退欢迎页与跨网关串台。

- 修复侧边栏单条本地会话归档与恢复绕过统一 LIFO 撤销栈的问题：抽离 `sidebarArchiveController.ts`，将 `SidebarAgentHubPanel` 传给 `LocalSessionActions` 的单条本地归档/恢复改为经 `store.archiveSession(id, archived, true)` 执行并入栈 `undoStackRef`（与远端单条及批量归档共享作用域校验与幂等撤销），同步补齐单条本地恢复的「撤销」按钮与切号/在途作用域守卫，保留 `useProductStore.archiveSession` 对非侧边栏调用方的向后兼容。

- 补齐本机直连 `/v3/remote/events` 的 `snapshot_required` 契约与缓存失效：`translateLocalEventsResponse` 严格按有限非负整数解析 `snapshot.cursor`（缺失或非法时回退 `afterCursor`）并补充返回 `snapshot_required: true`、`truncated: true`、`has_more: false`；`LocalOsmatRunnerDirectClient.fetchLocalEventsFallback` 收到 `snapshot_required` 时同步失效本机 light/live 快照缓存，确保客户端随后的 `after=0` 快照重置读取最新工作站状态。

### 2026-12-23 · Dovet 历史分页、撤回同步、未读计数与阅读锚点修复

- 抽离纯分页/合并/撤回过滤模型至 `apps/web/src/state/dovetRoomPageModel.ts`，保持 `useDovetPluginStore.ts` 与 `DovetStage.tsx` 远低于 800 行门禁。
- 修复 `loadOlderMessages` 在最旧消息在途被撤回时丢弃整页历史及 `hasMore` 更新的问题，并补齐按频道粒度的 `loadingOlder` 并发防重与按钮禁用态；修复 `refreshRoomPage` 在边界消息消失或新增超过 40 条时误清空更早历史页的问题，仅裁剪确认缺失于刷新窗口内的条目。
- 为 `refreshRoom` 增加按频道单调刷新序号守卫与按频道隔离的已撤回 ID 集合（随 `serviceRevision` 与频道移除清理），阻止乱序刷新或迟到分页响应复活已撤回消息。
- 修复 `unreadByRoom` 对自身发送与重复 SSE 帧误增未读的问题，并在 SSE 撤回未读消息时准确递减未读数；新增按频道 `historyLoaded` 标记，避免后台 SSE `receive` 跳过首次进入频道的 `readMessageAnchor` 历史回填。
- 在 `DovetStage` 接入 `useOsmatChatViewportStage` 的 `keepHistoryPosition`（同步将 `start` 参数改为可选），加载更早记录前锁定当前阅读锚点，消除短列表前插历史跳底问题。

- 统一多模态图片 Token 估算口径：从 `@osmat/harness` 导出共享常量 `ESTIMATED_TOKENS_PER_IMAGE = 1024`，在 `estimateEntryTokens`、折叠 `savedTokens`（`prepareCheckpoint`）、`estimateTranscriptTokens`、`findFirstKeptEntryId`（兼容无 `tokenEstimate` 历史条目）与 Web `ComposerContextRing`（含历史无估算图片条目与待发送 `store.attachedImages`）中一致计入非助手消息图片估算。

- 修复 Windows 混合 DPI 屏幕切换与最大化跨屏移动后主窗口尺寸与坐标失配的问题：`clamp_placement_to_monitors` 按目标与保存缩放比重算物理宽高再约束至工作区（保持 `window-state.json` v1 兼容），`PlacementTracker::update` 在最大化跨屏或缩放变更时按比例缩放并重锚定恢复坐标，`lib.rs` 在 `WindowEvent::ScaleFactorChanged` 中先于指标同步以事件缩放比与新尺寸纯内存记录窗口状态。

- 修复 `@osmat/mobile-bridge` 的 `replaySkillWithBoundedRepair` 仅在 `assert_app_state` 步骤内校验前台包名的问题：在步骤循环前统一执行前台包名 fail-closed 守卫，拦截 `music_switch`、`smart_shopping`、`course_watch` 及空步骤技能在前台包名不匹配时的越界回放，同时保持预置技能步骤索引与无遥测/匹配回放行为不变。

- 加固 QuickJS-WASI codemode 桥接与 `GUEST_PRELUDE`（`quickjs-runner.ts`）：在 `__osmatBridge` 为 `text()` 增加 256 KiB UTF-8 字节与 2,048 条目硬上限、为 `call` 增加即时 `maxToolCalls` 队列上限与 256 KiB `argsJson` 载荷上限（超限即抛出 `RangeError`）；修复 `initialStore` 未序列化导致 `load()` 触发 `SyntaxError` 的问题；在分发宿主工具前校验解析后参数为普通对象，拒绝 `null`、原始值与数组并返回 `TypeError: Tool <name> arguments must be a plain object`。

- 发版归档与桌面 Hub 打包加固（`scripts/release-sync.mjs`、`scripts/bundle-desktop-hub.mjs`）：`archiveDeliverables` 新增内嵌版本新鲜度校验（归档与清理旧包前先验证 `hub/osmat-hub.mjs` 与双 ABI Android APK `AndroidManifest.xml` 匹配 `package.json` 版本），计算字节大小与 64 位小写十六进制 SHA-256，校验后以临时文件重命名方式原子写入并回读验证 `latest.json`，验证通过后再清理旧 `Osmat-v*` 安装包；`--windows-only` 安全保留同版本且磁盘校验一致的 Android 资产条目，并在 `latest.json` 指向已删或失配 APK 时快速失败；`readConfiguredReleaseBase` 支持剥离可选前导 `export ` 前缀与未加引号行内 `#` 注释（保留单/双引号内 `#`）；`bundle-desktop-hub.mjs` 拷贝 `playwright-core` 前先清理双目标目录残留文件，且默认强制要求 `target/release/osmat-win-driver.exe`（仅显式传 `--allow-debug-driver` 或 `OSMAT_ALLOW_DEBUG_DRIVER=1` 允许回退调试驱动）。

### 2026-12-23 · 远端会话推荐后续追问对齐与纯黑底板背景冲突提示

- `AgentHubMainStage` 接入 `chatPrefs.suggestedReplies` 并复用 `buildContextualFollowups` 与 `.timeline-followup-row`/`.timeline-followup-chip`：在最后一轮已完成的最终助手回复下展示上下文后续追问，点击后通过 `dispatchPayload` 发送 `{ prompt: chip }`，在会话运行中、流式输出、展示"继续这一步"或正文为空时自动隐藏，无法立即投递时禁用按钮。
- `SettingsAppearanceSection` 开启"纯黑深色背景"时同时校验当前主题与 `prefs.background.mode !== 'none'`，在不改写用户已选画布背景的前提下，针对非深色、非纯色背景以及两者叠加三种未生效场景通过 `onToast` 给出中英文提示。

- 修复 `OsmatSettingsPage` 移动端下钻与用量副视图切换时因 `.settings-md-detail-inner` 重挂载导致焦点跌落至 `document.body` 的问题（新增 `tabIndex={-1}` 容器焦点接管、`data-settings-cat` 锚点及返回索引/搜索框时的 `requestAnimationFrame` 焦点恢复）；将 `searchOrigin` 严格限定为仅搜索结果行点击写入（桌面左侧导航点击、编辑/清空搜索与 `externalNavTarget` 均重置，避免按 `Escape` 复活旧搜索词）；同步将搜索清除按钮 `aria-label` 本地化为中英双语（`清除搜索` / `Clear search`）。

- 修复 `GET /v1/mobile/apk-status` 暴露原始 USB 硬件序列号与 `AndroidApkAuditCard` 状态误报/刷新清空问题：`probeConnectedAdbDevices` 在完成内部 `-s <rawSerial>` 只读探测后统一将序列号脱敏为确定性短标签（`usb-<8位sha256>`，保留 `listConnectedAdbDevicesFast` 返回原始序列号供内部 ADB 执行器使用），`inspectAndroidEdgeBuild` 与 `AndroidEdgeBuildReport` 补齐 `sampledAt` ISO 时间戳；`AndroidApkAuditCard` 保留上次有效诊断报告并展示 `采样时间`（等宽数字）、`已缓存` 徽章与带重试按钮的行内 `role="alert"` 错误条，按 `dev.state`/`dev.osmatInstalled` 显式区分 `未授权 USB 调试`/`ADB 离线`/`安装状态未知` 及同型号设备标签，并接入 `AbortController`、单调请求序号与 `DevicesAndNodesPage` 折叠态中止清理。

- 加固嵌入式 SQLite 启动与迁移（`product-sqlite.ts`、`product-sqlite-schema.ts`）：`migrateLegacyJsonIfNeeded` 在 `kv_store` 已记录 `legacy_json_migrated` 时直接短路返回并安全清理残留 `product-sessions.json`（删除失败时回退重命名），避免重复导入覆盖现网数据；统一归一化 `writeSessionFullSync`、`scheduleUpdateSessionMeta` 与 `writeCheckpointSync` 的可选绑定字段（空值合并为列默认值或 `null`），消除旧版残缺 JSON 迁移触发 `ERR_INVALID_ARG_TYPE`；将 `PRAGMA busy_timeout = 5000` 调整至 `PRAGMA journal_mode = WAL` 之前，避免短暂并发写锁导致启动在 1ms 内报 `database is locked`。

### 2026-12-23 · 主题启动脚本、偏好水合与 Android 系统栏对比度加固

- 加固 `apps/web/public/theme-boot.js`：将 `localStorage` 读写、`osmat.v24.ui-prefs`/`osmat.v26.ui-prefs` 与 Android 安全区 `getSafeAreaInsetsJson` 的 JSON 解析逐项隔离，受限 WebView 抛出 `SecurityError`/`QuotaExceededError` 或 `v24` 损坏时仍稳定应用 `?theme`、`?lang`、`color-scheme`、`v26` 语言回退与系统栏外观，并阻断 `fontScaleMap` 原型键泄漏及非对象 `background` 污染。
- 加固 `apps/web/src/state/uiPreferences.ts` 与 `apps/web/src/utils/useDocumentMetadata.ts`：新增共享 `isPlainObject` 守卫，`readStoredUiPrefs` 在 `v24` 损坏或为非对象 JSON 时回退 `v26` 语言并重置 `cachedHapticsEnabled`，阻止嵌套字段（`background`/`notifications`/`chat`/`crossDevice`）展开非对象与 `ACCENT_PALETTES`/`TEXT_SCALE_RATIO` 原型键越界；`persistStoredLocale` 隔离旧 JSON 解析以便损坏后安全覆写并清理 `osmat.v26.ui-prefs`。
- 修复 `apps/web/src/components/Primitives.tsx`：`applyOsmatTheme` 优先调用 `OsmatAndroidBridge.setSystemBarAppearance(isDark, darkTopBackdrop)`（依据 `dataset.backdropKind === "default"` 保留深顶壁纸状态栏对比度），仅在缺失时回退 `setSystemBarTheme`；`readStoredOsmatTheme` 隔离 `localStorage.setItem` 异常以保留 URL `?theme` 覆盖。

- 修复 `apps/web/src/App.tsx` 全局键盘快捷键在模态对话框打开时穿透触发的问题：抽离纯函数守卫 `apps/web/src/utils/globalShortcutGuard.ts`，当 `settingsOpen`、`commandPaletteOpen`、`checkpointsModalOpen` 或任意原生 `dialog[open]` 处于打开态时拦截 `Alt+1`/`Alt+2`/`Alt+3`、`Ctrl+B`、`Ctrl+I` 与 `Ctrl+F`；仅在无其他模态框（`dialog[open]:not(.cmdk-dialog)`、`checkpointsModalOpen`、`settingsOpen`）打开时保留 `Ctrl+K`/`Cmd+K` 开关命令面板，避免背景侧边栏在遮罩后被折叠或展开。

- 修复 `AgentHubRemoteCard` 同名远端工作站无区分标识且刷新异常清空已缓存会话的问题：复用 `agenthubRunnerLabels` 构建 `buildRunnerDisplayLabelMap`（同名工作站追加 6 位尾部 ID 后缀，尾部冲突时回退完整 ID，唯一名称保持原样），同步覆盖快捷选目录按钮、活跃会话行、历史恢复候选与 `AgentHubRemoteFolderModal`；将「工作站会话」异常态改为顶部非独占 `role="alert"` 横幅并附带行内「重试」按钮（`loading` 时禁用、无 `agentHub` 时省略），在报错期间继续保留已缓存的在线工作站、活跃会话与可恢复候选，并在空列表报错时隐藏矛盾的已连接空态文案。

- 加固 Android 内置 Termux 引导安装（`EmbeddedTermuxBootstrap`）：新增 `isAndroidOsAvailable()` 与 `Os.chmod`/`Os.symlink` 后置校验，避免 JVM 桩静默返回导致跳过 Java/NIO 回退；将 `usr` 先删后换替换为基于 `usr-backup` 的可回滚交换协议并支持启动期自动恢复遗留备份；交换前强制校验 `stagingDir` 中可执行 `bin/bash`/`bin/sh`，缺失时清理临时目录、保留既有 `usr` 并输出含归档名、ABI 与前缀路径的 `FAILED` 诊断；加固 `repairPackageScripts` 以安全解析 `cache` 目录、支持含空格/中文/Windows 盘符与冒号拼接多段路径的脚本重写（保留已加引号与用户自定义脚本）并捕获 `AtomicMoveNotSupportedException` 回退 `REPLACE_EXISTING`；补齐 `EmbeddedTermuxBootstrapEdgeCasesTest` 隔离临时目录回归单测。

- 隔离浏览器控制加固（`control-browser`）：`probe()` 在复用在线上下文时排除临时探测页注册并在 `finally` 安全关闭，避免污染 `tabs` 与跳过标签页 ID；`tabs` 按标签页隔离已关闭与导航中异常（断连仍抛 `BROWSER_DISCONNECTED`）；`close`、`scroll(deltaY)` 与 `screenshot` 统一归类为结构化 `ControlBrowserError`（`ACTION_TIMEOUT` / `TAB_UNAVAILABLE` / `BROWSER_DISCONNECTED`）。

- 修复移动端轨迹编译器（`packages/mobile-bridge/src/trace-compiler.ts`）支付围栏截断与软键盘识别：命中首个支付标签事件后立即中止后续轨迹编译，确保 `checkout_handoff_fence` 始终为终态步骤且零支付后动作泄漏；收紧软键盘判定（校验显式 IME 标签、`isSoftKeyboard` 标记与输入框聚焦态，支持中英文软键盘提交键复位聚焦，并将键盘区扩展至 `0.60 <= yNorm <= 1.00`），保留低位具名按钮为常规锚点，并将单次、慢速及底行软键盘敲击全部折叠为 `replay_allowed: false` 的 `type_parameter` 步骤。

- 修复 Windows 原生 Runner 诊断探测本机 Osmat Hub 时固定访问 `4390` 端口且未携带鉴权头的问题：`osmat-runner` 改为按 `OSMAT_LOCAL_HUB_URL`、`OSMAT_LOCAL_HUB_TOKEN`、`OSMAT_API_TOKEN` 与 `local-hub-runtime.json` 发现回环端点和令牌（落实同源凭据隔离与显式 `OSMAT_DATA_DIR` 目录隔离，并兼容 `localhost` IPv6 `[::1]` 回退），附带 `X-Osmat-Token` 请求头、校验 HTTP `200` 状态码、复用分块响应解码并将读取上限提升至 1 MiB。

- 2026-12-23 修复工作区回滚快照缓存失效与检查点截断守卫：可写 `delegate_subagent`、`extraToolExecutor`、`termux_exec`、`exec_shell` 与 `codemode` 执行后统一在 `finally` 中清空 `lastKnownContentByPath` 与 `readTokensByPath`（`codemode` 仅保留本次更新的读令牌并按原型/自有属性无损恢复 `Map` 方法）；`WorkspaceReadResult` 新增 `notFound` 标识，仅 `ENOENT` 将 `write_file` 视为新建文件，二进制或不可读文件继续受 `read-before-write-lock` 保护并跳过残缺检查点；`edit_file` 在后读截断或超过 8 MiB 时跳过生成空 `afterContent` 检查点；`read_file` 限制 8 MiB 缓存上限并将并发只读预取中的缓存驱逐传播回主循环。

- 2026-12-23 修复 `@osmat/harness` 自定义 Codemode 沙箱在脚本超时挂起时未释放全局函数原型 `constructor` 锁的问题：在 `executeCustomCodemodeScript` 中通过一次性 `releaseLock` 守卫包裹 `runWithTimeout`（覆盖崩溃回放干跑与主执行路径），超时后立即恢复四类函数原型构造器并防止迟到任务重复递减并发锁深度；同时将 `AbortSignal`/`AbortController` 加入静态禁用列表与全局遮蔽列表封堵超时后定时唤醒逃逸窗口，并在 `runWithTimeout` 中吸收超时落败 `workPromise` 的迟到拒绝。

- 修复 `mergeDedupedRemoteSessions` 合并本机 runner 快照时未对账缺失会话的问题：当 `liveRunnerId` 非空且 Cloud 列表中的本机 runner 会话未出现在 `liveSessions` 中（如 runner 重启或会话释放）时，保留原行及 `gateway_history` 元数据，同时将顶层与嵌套 `binding` 同步收敛为 `execution_state: 'idle'`、`control_connected: false`、`current_turn_id: null` 并更新 `host_generation`，其他 runner、已匹配会话及空 `liveRunnerId` 保持不变。
- 修复 Web 端 `createAgentHubWakeController`（`apps/web/src/state/agentHubWake.ts`）在页面处于后台时丢弃 `online` 事件的问题：新增 `onlineWhileHidden` 锁存标志，后台发生网络恢复后即使在 3 秒内切回前台也立即以 `forceRevive: true`、`staleThresholdMs = 0` 复活远端 SSE 流（含 1 秒冷却尾随唤醒与二次隐藏合并），正常无断网短切后台仍保持 `20_000 ms` 阈值。
- 修复原生运行流 `productRunStreamProcessor` 在 `approval_resolved` 省略 `approvalId`（或 `toolCallId` 为空）时因 `undefined === undefined` 误清除无关 `pendingApproval` 横幅的问题，并补充行为级回归测试。

### 2026-12-23 · 组合框与浮层无障碍 Hook

- 新增共享无障碍工具 `apps/web/src/utils/useAccessibleOverlay.ts`（`useComboboxAria`、`isImeComposingEvent`）并统一复用于 `#253` 的 `useComposerPopoverFocus` 焦点管理（补齐 `ContextUsageButton`、容器 `tabIndex={-1}` 回退及 IME 组合态守卫），补齐 `CommandPaletteModal`、`CheckpointsModal`、`ComposerSlashAndFileMenu`、本机与 AgentHub 远端双轨输入框及 Agent 选择器 `role="listbox"` 的 WCAG 2.2 组合框语义、分组结构与 `aria-pressed` 状态，并补充行为单元测试。

### 2026-12-23 · AgentHub 跨账号隔离加固（代次守卫、长轮询即时中断与指纹校验）

- Android `MobileNodeRelayWorker` 接入 `resetGeneration` 执行前/上报前双重代次守卫，复用 `AgentHubGatewayClient.proxyJson()` 的 `onAbortableConnection` 注册与清理机制在切号/停止时即时断开对应 socket，并新增有界 `command_id` 去重缓存（切号原子清空）。
- Android `PcSessionContextSupport` 统一入口在折叠与 8 会话保留上限前先按 AgentHub `origin` 与 `authFingerprint` 过滤（含旧账号标签与无标签历史、兼容 `reset: true` 重置游标），`OnDeviceAgentRunner` 写入 `pc_control` 账号标签，`OnDeviceContextTools`、`SessionStoreSupport` 与 `OnDeviceAgentHelpers` 全链路透传账号域。
- Desktop `/v1/product/settings` 在 AgentHub 网关地址或凭据变更时同步失效 `localRunnerDirect` 与 `runnerSidecar` 缓存；`index.ts` Tailnet 路由查询与 `routes-agenthub-v3.ts` `/hello` 绑定校验统一传入 `expectedAuthFingerprint`。

### 2026-12-23 · ACP Wire 回显、历史折叠与取消栅栏统一

- 统一 `OsmatAcpServer` 与内置 ACP 插件桥接的 `session/update` 线缆 `sessionId` 回显（原样回显调用方传入的未加前缀 ID，同时保持内部规范化查找与 JSON-RPC 响应向后兼容）。
- 对齐 `agenthub/history` 与 `remote-core` 历史折叠协议：统一输出 `thinking` / `message` / `tool` 类型、保留 `label`、规范化 `status`（`completed` / `failed` / `running`）、同时填充 `text` 与 `content`，并为无 `content` 的 `tool_call` 条目序列化经隐私脱敏的 `toolInput`。
- 保留按会话并行调度与 `stdin` EOF/`SIGINT`/`SIGTERM` 清理，并确保排队提示在取消或退出时不会复活；为插件桥接生成客户端归属 `runId` 随 `/v1/runs/stream` 上报，统一复用按 `runId`（`abortedRunIds` 与在途去重）去重的取消路径，覆盖 `session/cancel`、`stdin` 关闭、`SIGTERM`/`SIGINT`、响应头未到与已有待排队请求，确保释放资源且不重复发送 `abort`。
- 补齐插件桥接 EOF 尾部 SSE 行刷新与无 `message` 的非中止 `run_error` 错误透出；补齐 `OsmatAcpServer` 的 `_meta.model`/`_meta.effort` 覆盖、前置工作区/协作租约校验失败不污染历史、以及中段错误前同步部分历史，同时将纯辅助逻辑抽离至 `acp-session-helpers.ts` 保持单文件 `<= 800` 行。

- 跨会话全文检索与安卓回环对齐：新增 `sessionSearchClient.ts` 与 `SidebarSearchHits.tsx`，在 `server-hub`/`android-standalone` 模式下为侧边栏与 `Ctrl+K` 命令面板接入 `GET /v1/sessions/search` 防抖分页检索，支持跳转非活跃分支（自动定位最深叶节点、展开折叠历史并高亮滚入视口）；Android 回环路由补齐 `GET /v1/sessions/search` 大小写不敏感标题/正文检索与分页响应。

- 修复 AgentHub 会话遇 HTTP 401/403 鉴权失效后 `useAgentHubStore` 仍持续后台轮询 `/v3/remote/sessions` 与定时 `preloader.resync()` 的问题，并将鉴权暂停与单次 `osmat:hub-token-ready` 恢复逻辑收拢至 `remoteStreamGuard.ts`（同时通过 `createSnapshotRequestRunner` 的 `AbortSignal` 与连接代次围栏阻止旧网关在途快照写回，429/5xx 保持原有退避重试，手动刷新仍可用）；同步修复同源 Cookie 鉴权模式下重新登录触发 `osmat:hub-token-ready` 时 `remoteStreamGuard` 未先清空 `blockedAuthSig` 导致 SSE 重连卡顿 45 秒的问题。

- 修复远端消息未知回执重试沿用工作站重启前旧 `hostGeneration` 导致首击 409 `host_generation_mismatch` 的问题：`retryOptimisticPrompt` 与 `executeUnknownOutcomeRetry` 改为从同一 Runner 的在线快照解析最新 `hostGeneration`，保留原 `clientCmdId` 幂等去重、对账成功 `onReconciled` 收尾与确认回执后的匹配草稿清理（校验原会话与账号作用域避免跨会话误清），并在 202/再次未知回执/网络异常时刷新持久化 `retryCommand.hostGeneration`。

- Magpie 配置校验与模型发现缓存加固：在 `MagpiePluginStore.updateConfig` 与 `/v1/plugins/magpie/config`（`PATCH`/`PUT`/`POST`）复用 `validateMagpieEndpoint`，拒绝 `:3430` 控制面、非 HTTP(S) 协议、公网明文 HTTP、非 HTTPS 下 Cloudflare Access 头及内嵌 URL 凭据（返回 HTTP `400`），保存归一化地址并在 `load`/`getPublicConfig` 中剥离历史配置内嵌凭据；将模型发现与按 `OsmatHubStore` 隔离的 `WeakMap` 仅正向缓存抽离至 `magpie-model-discovery.ts`（守住 `routes-v2.ts` 800 行门禁），缓存键纳入 `extraHeaders` 确定性摘要并按超时档位隔离在途去重，同时在 Magpie 插件配置保存成功后同步触发 `ctx.onConfigChanged` 以同时失效模型发现缓存与工具预览缓存。

### 2026-12-23 · 欢迎页远端发起清理与未知回执重试围栏修复

- 欢迎页远端发起草稿清理与导航解耦：`LaunchWorkspaceOptions` 新增 `onPromptDispatched` 回调，将 `submitRemoteWorkspaceLaunch` 的草稿、引用与图片清理抽离为单次幂等 helper 并在派发 `send_prompt` 或原子 `connect` 成功后触发（`onOpen` 仅负责会话跳转），复用 `clearQuotes(scope, onlyIds)` 与 `clearImageAttachments(scope, onlyIds)` 按已提交 ID 与作用域精准清理（保留点击发送后、受理前同作用域或切换后新增的引用、图片与草稿），且旧连接回调不清理新会话输入，保持 `connect` 失败时输入不丢失。
- 未知回执重试代次、离线与目标围栏：`executeUnknownOutcomeRetry` 同时保留连接代次检查、离线拦截与对账成功回调 `onReconciled`，新增 `isConnectionCurrent` 与 `canRefreshActiveHistory` 围栏回调，并在 `retryOptimisticPrompt` 中校验 `activeConnectionEpochRef`、`navigationEpochRef` 与 `activeTargetRef`，防止重试期间切换会话误刷目标会话历史或在连接重置后写入过期状态。

### 2026-12-23 · 远端启动偏好按网关/账号作用域隔离与响应式重载

- 按网关/账号作用域隔离远端启动目标（`target`）、预启动模型/推理强度（`remote`）、目录权限（`permission`）与记忆 Agent（`osmat.v26.remote-launch-agent.*`）存储键；仅匿名默认域（`explicitAccount === false`）保留旧无作用域键读取回退，所有写入统一落盘至作用域键。
- `remoteSessionPreferences.ts` 新增 `explicitAccount` 追踪与 `useRemotePreferenceScope`（基于 `useSyncExternalStore`），并与偏好同步能力订阅（`notifyCapabilityListeners`）协同派发；`useRemoteLaunchTarget` 与 `useRemoteComposerPreferences` 在切换账号/网关时立即重载并清空 `pendingPermissionRef`；`platformCacheReset.ts` 同步清理全部 `osmat.v26.remote-launch-agent.*` 动态键。

### 2026-12-23 · 桌面启动开关、ntfy 校验与服务端 FCM 门控修复

- 桌面启动开关与 IPC 回执：`setDesktopRunnerAutoStart` 与 `setDesktopLaunchAtLogin` 返回带 `ok`/`error` 的结构化结果；`SettingsSystemPanel` 为双开关新增独立 pending 禁用锁与单调请求序号，防止迟到状态加载或连续点击覆盖用户选择，IPC 失败时自动回滚状态并弹出错误提示（同步修复 `AgentHubRunnerSidecarCard` 失败误报）。
- ntfy 校验、测试提醒与徽章门控：抽离 `notificationValidation.ts` 与 `SettingsNtfySubPanel.tsx`，在保存与 `dispatchOsmatNotification` 派发前严格校验 `http:`/`https:` 协议；`handleSendTestPush` 尊重 `ntfyEnabled` 且按桌面/Android/浏览器宿主输出准确回退文案；空 Topic 时阻止开启 ntfy 开关，保存提示与真实 `ntfyEnabled` 一致；总通知关闭时 ntfy/FCM 渠道徽章统一显示已暂停静音态。
- 服务端 FCM 开关同步与送达后去重：`ProductSettings`（含 `osmat-home` `config.json` 与 `PATCH /v1/product/settings`）持久化 `fcmEnabled` 与 `notificationsEnabled`（默认 `true`），Web 在 `server-hub` 模式下同步写入；服务端回复、异常与审批推送统一受 `isServerFcmPushEnabled` 门控；`FcmPushService` 保留 `cancel_approval` 按 `approvalId` 稳定去重语义，新增在途发送合并（`inFlightDispatches`）并仅在 `sent > 0` 后写入 `recentDispatches`，避免并发重复推送且失败可立即重试。

### 2026-12-23 · ACP 隔离、私密记忆深层脱敏与生命周期加固

- 加固 ACP 私密记忆脱敏（`acp-memory-redaction.ts` 与 `osmat-acp-plugin-bridge.ts`）：支持有界递归（深度 `<= 4`）扫描嵌套对象、数组与顶层/内层字符串化 JSON 载荷；当有界扫描触及深度上限或 JSON 截断无法确认时回退识别残余记忆标记并脱敏，阻止私密记忆正文外泄。
- 严格隔离 ACP 桥接主目录与凭据（`osmat-acp-plugin-bridge.ts`）：显式指定 `OSMAT_HOME`/`OSMAT_DATA_DIR` 时不再回退 `DEFAULT_DATA_DIR`、`~/.Osmat` 或 `:4390`，未传 `OSMAT_LOCAL_HUB_TOKEN` 时仅同源附加运行时文件 token；在 `stdin` 关闭与 `SIGINT`/`SIGTERM` 时幂等中止所有活跃 hub 运行（保留主线按会话串行与预响应头取消围栏）。
- 补齐独立 ACP 项目级技能与工作区/MCP 生命周期（`context-bootstrap.ts`、`acp-server.ts`、`acp-session-helpers.ts`、`production-executors.ts`、`arbiter-workspace-ops.ts`、`routes-collab.ts`）：按 `builtin < global < project` 分层加载 `<workspaceDir>/.Osmat/skills/`（禁止经全局 `skill_manage` 修改或持久化至全局主目录）；宿主/本地 MCP/后台进程工具统一绑定 `prep.workspace` 与 `prep.effectiveRoot`，新增 `OsmatAcpServer.dispose()` 并接入主线非阻塞 `attachAcpStdioServer` EOF/信号关闭流程释放 MCP 连接池。

- 修复 `resumeCandidate` 乐观打开候选会话时提前自增 `navigationEpochRef` 与未同步 `sessionsRef.current` 导致 `connect` 完成后跳过权威 `hub_session_id` 重绑、`refreshActiveHistory` 刷新及失败回滚的问题；同时基于 `#280` 保留稳定的 `hubSessionId`/`clientCmdId` 与 `reconcileUnknownCandidateConnect` 查单对账，避免未知回执被当成明确失败回滚或在超时切换会话、迟到回执与重试时抢焦点或新建重复会话，并将候选连接相关纯函数与对账逻辑收拢至独立模块 `apps/web/src/lib/remoteCandidateConnect.ts`（`apps/web/test/candidate-resume-epoch.test.ts`）。

### 2026-12-23 · 本机直连回读、AbortSignal 穿透与 Android Socket 即时中止

- Desktop 服务端抽离 `local-runner-readback.ts`，为离线本机 `osmat-runner` 补齐 `pc_control(read_session)`（经 `GET /api/events` + `GET /api/snapshot` 构建、统一经 `translateLocalEventsResponse` 与 `validateAndEnrichReadSessionPage` 校验）与 `pc_control(system_status)`（经 `GET /api/status`，缺遥测诚实返回 `501 UNSUPPORTED_GATEWAY_FEATURE`）；新增有界本地指令回执环形缓冲用于 `commandId` 对账及 `fetchLocalSessionDetailFallback` `commands` 填充，`translateLocalEventsResponse` 准确尊重显式 `has_more: false` 与 `snapshot_required`；全链路透传 `AbortSignal` 至 `requestLocalApi` 与 `fetchLocalEventsFallback`（发送前快速失败 `499 CLIENT_ABORTED`，POST 在途取消保留 `COMMAND_OUTCOME_UNKNOWN` 与 `commandId`）。
- Android 端抽离 `AgentHubHttpCancelSupport.kt`，将 `onAbortableConnection` 从 `OnDeviceAgentRunner.runGuardedToolCall` 经 `AndroidCrossDeviceBridge` 与 `AndroidCrossDevicePcClient` 透传至 `AgentHubGatewayClient.proxyJson`，在 `openConnection` 后立即注册 `conn.disconnect()` 并在 `finally` 清理，且在携带 `onAbortableConnection` 时跳过 `inFlightGets` 合并以避免误伤共享 GET。

- 多协议 SSE 异常流与 Gemini 预算加固：TS 与 Android SSE 解析器在 `streamError`/意外 EOF 后不再冲刷未完成工具调用，修复 Anthropic 纯 `ping` 空流漏判与 Chat Completions 字符串 `error` 字段，准确透出 `model_context_window_exceeded`/`refusal`/`content_filter` 终止原因与拒答文本，并确保 TS Gemini `maxOutputTokens` 严格高于 `thinkingBudget`。

### 2026-12-23 · 远程桌面画布键盘焦点退出无障碍增强

- 远程桌面画布新增 `Ctrl+Alt+Esc` 焦点退出快捷键（`isCanvasFocusReleaseShortcut`）：在释放活跃拖拽/触控输入后将焦点移回顶栏退出按钮，同时保留 `Tab`、`Shift+Tab`、`Alt+Tab` 与单按 `Escape` 透传至远端桌面；为 `<canvas>` 绑定 `aria-describedby` 与双语 `.rd-focus-hint` 提示，并在 `:focus-visible` 时以高对比度胶囊浮层展示，消除 WCAG 2.2 SC 2.1.2 键盘陷阱。

### 2026-12-23 · 硬件遥测快照保留与离线执行器对账

- 修复 `DeviceDetailSheet` 与 `ContextHostTelemetryCard` 在同设备手动刷新失败/超时或在线转离线时清空已采样 CPU/内存/磁盘与 `sampledAt` 的问题：改为经 `applySnapshot` 按 `deviceKey` 原子保存 `{ deviceKey, snapshot, receivedAtMs }`，保留 `#199` 按本机接收时间计算新鲜度与前后台/重连刷新能力；同设备失败或离线时保留最后有效读数、标记 `已过期` 并展示带手动重试按钮的行内 `role="alert"` 诊断提示条，切换 `targetDeviceKey`、解绑/关闭或旧响应晚到时零跨设备串台。
- 修复 `RemoteDesktopOverlayHost` 的 `resolveLiveDeviceDetailTarget` 在远端 Runner 从已加载列表移除后仍停留在在线态与旧运行任务数的问题，同时在首次同步完成前避免误翻离线。

### 2026-12-23 · 分支谱系 Prompt 缓存与树派生分支待办隔离

- 分支隔离与缓存复用：`@osmat/protocol` 新增纯函数 `resolveBranchTodos` 与 `deriveBranchPromptKey`，`ProductStore`（`getSession`/`getSessionPage`/`updateSession`/`branchSession`/`truncateSessionEntries`）按活动分支投影待办并仅在会话树无 `todo_write` 记录时回退兼容旧 SQLite `todos_json`；`SessionPromptCache` 升级为按 `(sessionId, branchKey)` 隔离的每会话有界 LRU 槽位并与代次记忆快照（`frozenMemorySnapshot`）协同生效，同分支尾层刷新或工具发现均保持代次记忆不漂移，压缩与工具发现不再污染兄弟分支或祖先分叉点，B→A 切回直接命中分支缓存；保留工作区技能与插件变更的预览缓存失效逻辑；Web 端 `createBranchSwitcher` 同步服务端返回的分支 `todos`、立即清空陈旧 `compiledPrompt` 并携带 `activeLeafId` 刷新，使 `ComposerContextRing` 无需打开 Prompts 侧栏即可反映目标分支 Token 用量。

- Web 启动缓存与切网关/租户隔离：为 `osmat.v25.bootstrap-swr` 增加按归一化 `gatewayBaseUrl`、`window.location.origin` 与平台租户作用域派生的 `scopeKey` 校验并拒绝无作用域或失配快照；`saveGatewayBaseUrl` 切换前中止在途历史加载、清空 SWR 与内存会话状态及过期启动 Promise，在作用域与代次校验通过后再更新内存连接态与缓存（含旧请求失败恢复路径的代次守卫），阻断跨网关及 A 登出/B 登录同 `sessionId` 串台；`clearPlatformTenantCaches` 同步清理 `osmat.v25.bootstrap-swr` 与全部 6 项 `LS_PRODUCT_KEYS` 缓存并保留非租户 UI 偏好。

- 修复 Windows Tauri 一键绑定 `osmat-runner` 时被 Node Hub 状态覆盖的问题：停止态自动绑定前先经 Rust `startDesktopOsmatRunner` 拉起并在失败时中止，绑定后统一通过 Tauri IPC `loadStatus()` 刷新权威状态；服务端将端口冲突与宿主托管预检抽离至 `runner-status-probe.ts`，`autoStartIfAvailable`/`start`/`autoBindToGateway` 与 `POST /v1/desktop/osmat-runner/auto-bind` 在端口被占用或宿主托管未启动时于申请绑定码前快速返回 `409 RUNNER_PORT_CONFLICT` / `RUNNER_NOT_RUNNING`（零轮询、零重复拉起、零浪费绑定码）；对齐右侧栏 `ContextHostTelemetryCard` 本机执行器就绪灯（保留卸载取消信号守卫），区分确认在线（`remoteConnected === true` 绿灯"供手机直连"）、已绑定但远端状态未知（`remoteConnected` 为 `null`/`undefined` 琥珀灯）与本地仅运行/未连网关。

- 稳定原生对话时间线工具组与消息操作引用（`OsmatRemoteTimeline`、`TimelineToolGroupCard`、`TimelineMessageActions`、`productSessionTree`）：新增 `buildTimelineBlocks` 与 `buildSiblingBranchIndex` 结构共享、复用未变更的 `visibleBlocks` 工具组与模块级空数组常量、提升 `onSwitchBranch`/`onRetryEntry` 稳定回调，消除追加条目时历史 `ToolGroupCard` 与 `MessageActionRow` 的冗余重渲染；在 `NativeToolRowBody` 与 `MessageActionRow` 中复用现有 `createCopyFeedbackController`（保留 `UnifiedDiffViewer` 既有控制器与隐藏 Diff 延迟挂载），统一连续复制防抖与卸载清理。

### 2026-12-23 · Dovet 跨端多中继隔离与默认房间撤回修复

- 修复 Dovet 空默认房间撤回误删 `osmat` 房间同 ID 消息的问题：`revokeDovetMessageRemote` 始终显式携带 `?room=` 参数。
- 补齐多中继隔离与凭据边界：服务端按 `DovetPluginStore` 追踪活跃 SSE 桥接并在配置切换有效连接或停用插件时立即断开旧中继流；收紧服务端 `resolveEffectiveConnection` 与 Android `saveConfig` 同源凭据解析（清空 `serverUrl` 回默认中继时同步清除旧 `authCode`）；Web 端为 `DovetComposerPicker` 挂载补充 `key={dovetPlugin.serviceRevision}`，并在 `DovetComposerPicker` / `DovetStage` 中以 `serviceRevision:room:id` 复合键隔离拉取/复制态与列表项。

- 远程桌面单窗口生命周期加固：在 `RunnerDesktopRpcResult` 中保留原始 `errorCode` 并为 `focusRunnerDesktopWindow` 透传 `AbortSignal`；单窗口抓帧遇 `window_not_found` 时即时释放按住输入、取消触摸尾帧并清空滚轮合并队列后回退整屏抓取、刷新窗口列表并提示非致命 Toast，避免 6 次退避后断连；为窗口切换与窗口列表刷新补齐单调序号、请求中止及卸载守卫，切换前统一释放旧窗口按键/鼠标并取消待发输入，确保旧输入不泄漏到新窗口。

- Codex 单写入互斥门控：在 `codexControlView.ts` 集中计算 `desktopOccupied`、`canDeliverNow`、`canEnqueuePrompt`、`retryBlocked`、`canContinueStep`、`interventionsBlocked` 与中英文 `writeBlockedReason`，并贯通至 `AgentHubMainStage`、`AgentHubComposerDock`、`AgentHubComposer`、`AgentHubApprovalCard` 与 `AgentHubQuestionCard`；桌面端占用或释放控制权期间统一阻断直发、入队、重试、继续这一步与审批/提问提交，同时保持输入框可编辑并完整保留草稿与附件。

- Web 远端切号快照中止与代次围栏：`useAgentHubEndpoint` 的 `writeCache` 改为绑定闭包捕获的 `{ hub, account: stableAccount }` 端点身份，并在既有 `useLayoutEffect` 切号时同步触发连接代次递增与快照中止；将快照请求中止与连接代次检查收拢至 `agentHubSnapshot.ts` 的 `createSnapshotRequestRunner`，同时在 `resetConnection` 复位 `loading` 避免未配置网关停留在加载态，杜绝账号/工作区切换窗口内的跨账号串台与缓存污染。

### 2026-12-23 · 浮层焦点管理、模型切换关闭与预选权限保持

- 新增共用浮层焦点钩子 `useComposerPopoverFocus`（`ComposerModelPopover.tsx`）并接入本地与远端 6 处 Portal 输入框浮层（`ComposerRemoteLaunchPermissionControl`、`AgentHubComposerPopover`、`ComposerAddMenuPopover`、`ComposerPermissionPopover`、`ComposerModelControl`、`ComposerRemoteAgentPopover`），打开时自动聚焦搜索框/选中项/首个可用按钮（跳过折叠 `<details>` 内隐藏项），支持方向键/Home/End 移动并在 `Escape` 关闭时恢复焦点至触发按钮。
- `RemoteModelList` 接入共用 `useImeCompositionGuard`，修复 WebKit/Safari 组合输入结束后的尾随 `Enter` 误选模型。
- 修复 `ComposerModelControl` 从支持思考强度的模型切换至不支持思考强度的模型后浮层卡在打开状态的问题。
- 修复 `useRemoteComposerPreferences` 在尚未选择工作区目录前切换模型或思考强度时丢失待持久化 `permissionMode`（误回跳为 `bypassPermissions`）的问题。

### 2026-12-23 · Magpie 状态、错误、ARIA 与触控热区加固

- Web Magpie 遥测状态与并发保存加固：`useMagpiePluginStore` 显式追踪 `statuslineError`/`dashboardError` 并在隐藏标签页挂载时按 `document.visibilityState` + `visibilitychange` 延后首轮拉取，新增 `saveSeqRef` 序守卫与 `configRef.current` 读取并配合 `MagpieStage`/`MagpieTelemetrySheet` 在保存期间禁用云端 MCP 开关。
- 诚实可空指标、ARIA 与触控热区：`magpiePluginClient` 对缺失或降级的 `usage`/`concurrency` 字段保留可空语义，界面在未加载或 `quotas`/`usage`/`concurrency`/`accounts` 降级时显示 `--`、刷新失败退出绿色连通态并标注跨窗口旧快照；补齐 `aria-controls`、`tabpanel` `id`、`role="status"` 与 `role="alert"`，并在 `@media (pointer: coarse)` 与 `<= 700px` 下将 `.mp-header-icon-btn`、`.mp-stage-tab`、`.mp-header-pill`、`.mp-tab-btn` 扩展至 `>= 44px`。

- 协作仲裁补齐 `dovet_pull` 写盘守卫：`ArbiterWorkspaceOps` 新增受锁二进制写入守卫，代理工具 `dovet_pull` 下载前先校验只读、写域、受保护热点与 Intent-CAS 冲突，放行写入纳入路径锁并写入 `file_change_ledger`，同时保持手动 UI 拉取路由不受影响。

- 修复本机流式插话（`steerActiveRun`）受理前误清草稿/引用/图片及流结算竞态丢消息问题，并在受理回执时按已提交的引用/图片 ID 精确清理，保留延迟受理期间同会话新增的引用与图片；补齐远端 `AgentHubComposer` 发送前 10 MiB 信封预算预检；按提交作用域与已提交 ID 隔离远端工作区启动 `onOpen` 清理，避免跨会话或同会话延迟受理误清。

- 修复 Web 远端多页历史加载在首页渐进渲染后、后续分页失败（如 HTTP 502）时提前写入已验证游标与缓存新鲜时间戳导致静默截断的问题：`onPage` 写入缓存改为 `preserveHttpCursor: true`，在未中止的后续分页失败时自动调度有界后台重试（最多 5 次，抽离 `planHistoryRetry` / `resolveFailedHistoryRetry` / `resolveLoadedHistoryRetry` / `applyHistoryRetryDecision` 保持 `useAgentHubStore.ts <= 800` 行），重试耗尽后转为 `historyFailed` 保留已渲染首页内容且支持手动重载恢复；切换会话或手动重载时显式取消旧会话待执行的 `pending-hist:` 重试计时器，并保留首次快照加载失败的错误出口。

- 首次启动引导与无模型错误恢复：`server-hub` 首次引导完成后若未发现模型且未配置上游地址/密钥，欢迎页展示 `.welcome-gateway-banner` 并直达「设置 → 连接与模型」；`run_error` 新增可选 `code: "no_model"`，前端缺失模型报错切换为中英双语提示并在 Toast 与时间线消息内提供一键前往模型设置入口。

- 修复隔离 Worktree 槽位顺序合并冲突恢复与冲突意图持久化：`WorktreeSlotManager.commitAndMerge` 在 `<baseBranch>` 已是槽位 `HEAD` 祖先时跳过重复 `git rebase` 直接 `git merge --no-ff` 并清理槽位；冲突意图合并 `workspace_decisions`（按 `matchesCollabGlob` 匹配并去重）并持久化至 `worktree_slots.conflict_intents_json`（附幂等旧库迁移）；`ContextCollabPanel` 保留 HTTP 409 与刷新后的 `conflictIntents` 并在原生 `<details>` 中展示冲突意图及 `git merge <baseBranch>` 恢复提示。

### 2026-12-23 · Windows 桌面端窗口销毁串行化与二次启动前台移交

- Windows 宿主抽离 `apps/desktop-win/src-tauri/src/window_lifecycle.rs`：新增有界 `WindowDestroyGate`（上限 `1500ms`）与 UI 线程守卫（`register_ui_thread` / `is_ui_thread`），确保销毁等待仅在后台工作线程执行而不阻塞 Win32 UI 事件循环，在 `release_main_webview` 持有 `window_create_lock()` 期间等待 `WindowEvent::Destroyed` 完成，消除关闭到托盘后立即点击托盘图标重开时的窗口销毁/重建竞态。
- 扩展已鉴权单实例 IPC 回执为 `OSMAT_ACK <host_pid>`（向下兼容无 PID 的旧版 `OSMAT_ACK`），二次非静默启动先经 `PING` 验权获取运行中宿主 PID，调用 `AllowSetForegroundWindow(host_pid)`（旧版回执回退 `ASFW_ANY`）后再发送 `SHOW`，解决 Windows 11 二次启动仅闪烁任务栏而非置前的问题。

- 修复 Osmat ACP 插件桥与独立 ACP stdio 服务的三项并发/生命周期故障：在保持 `capabilities.approvals: false` 与不放宽审批护栏的前提下，桥接流收到 `approval_needed` 时通过 `POST /v1/approvals/:approvalId` 自动拒绝（容忍良性 404/409）以避免 `auto`/`strict` 策略死锁；将全局串行 `chain` 替换为按会话串行 `session/prompt` 与并发派发探活/跨会话请求；补充 `rl.on('close')`（含 `OsmatAcpServer.abortAllActiveRuns()`）在 stdin 关闭时中止全部活跃运行并清理待审批，避免孤儿运行残留。

- 修复远端共享草稿在活跃输入（CJK IME 组合、语音听写、非空选区）期间被拉取覆盖的问题，改为延后至输入结束后再对账；修复发送途中切会话卸载 `AgentHubComposerDock` 后 `sharedDraft.clear()` 漏写 `dirty: true` 导致已发提示复活，以及匿名/本机作用域清空草稿时遗留旧键（`ah:<runnerId>::<hubSessionId>`）的问题。

- Web 远端洞察面板稳健性与标签区分：抽离 `agenthubRemoteFetch.ts` 将网络错误与 30s 超时归一为结构化结果（区分 `GET`/`HEAD` 超时返回 `408` 与已发出 `POST` 命令超时返回 `status: 0`，保留调用方 `AbortSignal` 取消语义与 `dispatchRemoteCommand` 的 `command_outcome_unknown`/`indeterminate` 及原 `clientCmdId` 契约）；为 `AgentHubInsightsPanel` 补齐 `loadData` 与插件操作 `catch` 保护、60s 实时过期计时与 `visibilitychange`/`online` 重检，并抽离 `agenthubRunnerLabels.ts` 在范围选择器、默认能力目标与各工作站贡献行中为重名工作站追加 6 位短 ID 后缀。

### 2026-12-23 · Android 轮询审批提醒、FCM 驱逐门控与 SupervisorJob 作用域

- Android 后台远端审批提醒与稳定性加固：`RemoteWorkMonitor` 新增带投递/去重结果返回值的 `onApproval` 回调，仅在成功提醒或确认已被有效去重/取消后才将 `approval.id` 记入 `notifiedApprovalIds`（切账号或 `bind(null)` 清空），通知关闭期间或投递失败的待审批项在重新启用/后续轮询时自动重试；`OsmatWorkOverlayManager.handlePolledApproval` 经 `cancel_approval` 墓碑、审批权限与共享 `duplicateApproval`（投递失败自动回滚去重键）后，通过 `osmat_alerts_v3`（与 FCM 共用确定性 `approvalNotificationId` 及活跃干预追踪，前台同会话仅提示音）发送横幅提醒；`AgentHubFcmPayloadHandler.handleIncoming` 将 `onRemotePushFinished` 移至权限与事件/完成去重门控之后，避免重复或被禁推送误驱逐监控项；`RemoteWorkMonitor.sync()` 改用可复用的 `SupervisorJob` + `CoroutineExceptionHandler` 作用域并仅取消子轮询协程。

- 修复远端消息队列 `remove`/`steer` 写入遇网络超时等不确定错误后的对账逻辑：`remove` 在列表刷新确认条目已消失且 `revision` 推进（或初始未知）时返回成功，避免阻断"编辑已排队消息"草稿与附件恢复；`steer` 改为通过会话详情中可归属的 `send_prompt`（`expected_turn_id` 匹配）受理凭据确认插话成功，无法核实（如并发删除、队列正常消费或查询失败）时保留未知状态并提示。

### 2026-12-23 · 编排器无障碍悬浮提示原语（WCAG 2.2 SC 1.4.13）

- 抽离共用 `HoverTooltip` / `useHoverTooltip` 原语（`apps/web/src/components/HoverTooltip.tsx`），复用 `useHoverIntent` 与 `registerOverlayBackHandler`，提供捕获阶段 `Escape` 独立关闭（含 IME 守卫且不关闭父级浮层）、200ms 移出宽限期、透明悬停桥接与触屏指针忽略；同步接入 `ContextUsageButton`（覆盖原生与 AgentHub 远端上下文用量环）与 `ComposerEffortOptions` 持续档按钮，并移除 `.ah-effort-infinity::after` 伪元素提示规则。

- 修复 Web/Android 独立端对话流式中断与后台唤醒陈旧缓存：`streamProductRun` 接入单调 `id: <seq>` 游标与 `GET /v1/runs/:runId/events?after=<seq>` + `Last-Event-ID` 无缝续传（显式 `AbortSignal` 中止不重试）；`mergeBootstrapSessionsPreservingEntries` 按服务端 `updatedAt`/`activeLeafId` 校验失效陈旧消息，唤醒时在 `server-hub` 与 `android-standalone` 双模式同步刷新摘要并自动重拉已完成回复的历史记录。

- 修复远端审批 `resolve_approval` 不确定回执（`indeterminate`）对账与幂等重放：在统一 `classifyRemoteCommandResult` 中校验 `resolve_approval` 的 `hub_session_id` 及 `accepted` 回执的 `receipt.result.approval_id`（不匹配丢弃回执数据并返回 `approval_unconfirmed`，`client_cmd_id` 不匹配走统一 `command_outcome_unknown`/`indeterminate` 归类，保留 HTTP 202 与受理未完成响应进入轮询）；`resolveApproval` 复用 `isUnknownOutcomeError` 使 `indeterminate` 与 `command_outcome_unknown` 统一进入 `pending` 3s/15s 轮询对账，并按审批决策键复用稳定 `client_cmd_id`（与候选连接 `candidateCmdIdsRef` 各自独立并在 `resetActionState` 切号时统一清理）；`mergeGlobalPendingApprovals` 将 `indeterminate` 回执保持为 `pending` 态避免快照水合误翻为失败。

- 修复旧版 `~/.agenthub/` Runner 配置迁移与自定义 `OSMAT_RUNNER_DIR` 传播：Node 与 Rust 双端迁移前校验 JSON 对象与 `identity.json` 的非空 `device_id`、禁止覆盖已有合法 `identity.json` 并改用临时文件原子落盘（含 `local-web.token` 非空校验）；新增直接目录级迁移/网关提示辅助函数，修复 `OSMAT_RUNNER_DIR` 被 `dataDir/runner` 覆盖或分裂写入兄弟 `runner/` 目录的问题，并在 Windows Tauri 宿主初始化身份失败时快速返回 `RUNNER_IDENTITY_INIT_FAILED`。

- 远程操控输入生命周期加固：`RemoteDesktopMobileDock` 在关闭键盘面板、输入框失焦或卸载时重置 `composingRef`/`lastCompEndRef`，避免组合态中断后卡住后续 Enter/发送；`RemoteDesktopCanvasSurface` 暴露 `cancelPendingInputs` 清理 `trailingFlushTimerRef` 与待发触控缓冲，`RemoteDesktopStage` 切回整屏或成功切窗前主动取消待发输入，防止旧窗口触控滚轮泄漏到新目标。

- 网关 Web Push 统一经 `platformFetch` 发送 `/v1/push/*` 请求以补齐 12 秒超时与 401 鉴权过期派发；`POST /v1/push/subscriptions` 失败时自动回滚新建的本地浏览器订阅，`inspectPlatformWebPush` 异常返回 `error` 并在通知面板提示点击重试；登出前尽最大努力退订服务端与本地推送，会话过期确认后仅清理本地浏览器订阅以防跨账号残留。

### 2026-12-23 · 交互终端取消穿透、工作区 CWD 清理与滚动锚定

- 服务端 `POST /v1/terminal/exec` 绑定响应关闭（`!res.writableEnded`）`AbortController` 穿透至 `executeInteractiveTerminal`，客户端取消或断连时即时清理子进程与孙进程树，消除残留孤儿进程。
- Web 终端接入 `AbortSignal` 取消控制与运行态停止按钮（`IconStop`），中断后直接记录退出码 `130` 而不回退离线/回环路径；切换或清空工作区时取消在途终端命令并重置 `terminalCwd`，历史达 100 条裁剪时保持上翻阅读锚点不跳动。

- Windows 遥测与远控端点安全加固：在 `osmat-win-driver`、`osmat-runner` 与 `@osmat/server` 统一复用 OpenUU URL 清洗逻辑（拦截内嵌凭据、8 个公共中继/STUN 域名及其子域、非 HTTP/WS 协议与超长输入，剥离 query/fragment），并在原生驱动与服务端桥接中统一隐藏本机 `binaryPath` 路径（保持 `installed` 布尔语义兼容）。

- 无障碍侧栏宽度单指针控制：`SidebarResizer` 新增 4px 拖拽阈值识别与点击展开的同级步进浮层（收窄 `-32px` / 恢复默认 / 加宽 `+32px`，按钮 `28×28px`，支持右侧栏窄视口限宽、Esc/外部点击/双击复位关闭），满足 WCAG 2.2 SC 2.5.7 与 SC 2.5.8 并保留拖拽、双击复位与方向键微调。

- 跨设备委派重置游标与 Android 裁剪折叠：Desktop（`validateAndEnrichReadSessionPage`）与 Android（`AndroidCrossDevicePcClient`）在网关返回严格布尔 `reset: true` 时接受 `cursor < after` 并保留 `reset: true`，非重置回退仍返回 `CURSOR_REGRESSION`；双端上下文检查点（`pcSessionNotes` / `sessionContext`）按 `reset: true` 重置游标并将并发会话保留上限由 3 扩至 8（优先保留未决 `commandId` 与 `running` 会话）；Android 160 条裁剪将丢弃的 `pc_control` 游标折叠进 `checkpointContext.pcSessions`（抽离 `PcSessionContextSupport.kt`），16 KiB 持久化压缩保留 `reset` 并在首条回复超限时截断预览附加 `replyTruncated: true`。

- 修复 `@osmat/plugins` Magpie 归一化与云端客户端缺陷，并在 `@osmat/web` 复用共享 `normalizeQuotaWindow`：修正同时含 `amount` 与 `limit` 时的配额比例计算、卡片级 `used_pct` 对应 `remainingPct` 优先级与空字符串回退链、多行 MCP SSE `data:` 分块拼接与 `expectedId` 校验、部分接口降级时将 `accounts`/`concurrency`/`trace` 纳入 `fetchDashboardSnapshot` 可达性判定，以及结构化 `getStatusline` JSON 不再泄漏原始 JSON 字符串。

### 2026-12-23 · 云端网关冷启动资源与预加载瘦身

- 合并 `index.html`、`BrandLogo` 与 `agenthubSessionTree` 品牌图标为单一 `icons/osma-icon-128.png`，消除冷启动重复拉取 `osma-icon-192.png`/`osma-icon-64.png`/`favicon.ico`；网关构建默认改用系统字体栈（`VITE_OSMAT_REMOTE_FONTS=true` 可显式开启远程字体）；`scheduleIdlePreloads` 在网关模式下延后至首次用户交互后启动（保留悬停/聚焦 `intentPreloadHandlers`）；将 `context-sidebar.css`、`magpie-plugin.css`、`magpie-stage.css` 与 `settings-page.css` 拆分至对应懒加载组件，显著缩减首屏传输体积。

- Android Edge Magpie 插件隔离、校验与统计对齐：模型探测对禁用插件 URL/Key 及空主网关同源判定加门禁；`SecureConfigStore` 持久化 `credentialOrigin`、切主网关源时清空旧 Magpie 凭据并取消 `reusePrimaryEndpoint = false` 回退主地址，`/v1/config` 保存后失效看板缓存；`/v1/plugins/magpie/probe` 透传 `reusePrimaryEndpoint` 并让 `clearApiKey`/`clearCfSecret` 优先覆盖（同时清 `cfClientId`）；`dashboard(forceRefresh = true)` 递增代次清理在途并回写新快照；拒绝 HTML/非 JSON 200 与空/畸形 MCP JSON-RPC 包络（返 502 `MAGPIE_INVALID_RESPONSE`）；空 `24h`/`7d` 用量窗口诚实归零并按 `resolveUsageTotalTokens` 避免重复计入缓存输入 token。

### 2026-12-23 · Android 会话按文件原子持久化与无锁读

- Android 会话持久化拆分单会话原子文件存储（`SessionDiskStore.kt`，`sessions/<sha256>.json`）并实现一次性幂等迁移、置顶/活跃/归档分层保留淘汰同步清理旧文件、`createSessionIfAbsent`、`memoryFileLock`/`sessionStateLock`/`sessionIoLock` 锁解耦与 `@Volatile sessionsSnapshot` 无锁读，消除 50 会话全量重写写放大与 `fsync` 阻塞并发读取；落盘 `fsync` 与删除失败均显式上抛并保留可恢复状态，且 `upsertSession` 拒绝旧时间戳快照覆盖新值。

### 2026-12-23 · 跨设备桥接取消穿透、404/501 拆分与 HTTP 499 翻译加固

- 服务端 `cross-device-bridge.ts` 为 `LocalPhoneExecutorAdapter.invoke` 补齐可选 `AbortSignal` 透传、预取消短路与中途取消穿透（避免取消后再次下发），并在 `/v3/remote/mobile-nodes/:id/invoke` 与 `cross-device-pc-actions.ts` 的 `system_status` 中严格拆分 HTTP 404 与 501（仅 501 返回 `UNSUPPORTED_GATEWAY_FEATURE`，404 保留业务错误码与 `status: 404`）；`local-runner-protocol.ts` 补齐 `translateLocalExecuteResponse` 对 HTTP 499 `CLIENT_ABORTED` 的显式翻译。

- Web 远端会话补齐与切会话防丢帧：`onResync`、`onWake` 与 `preloader.resync()` 统一透传 `reconcileGap: true` 绕过同游标快路径以补齐断线/唤醒期间遗漏事件；抽离 `flushTaggedRemoteFrames`，在 `requestAnimationFrame` 前切换会话时将已入队帧按 `targetKey` 落盘至对应会话缓存并保持 `preserveHttpCursor: true`。

- 修复侧栏 Agent 筛选计数跨 Active/Pinned/Archived 标签混算、批量归档/恢复作用于 `PAGE_SIZE = 24` 之外隐藏行以及候选会话晋升为绑定会话后批量勾选丢失的问题（新增 `conversationSelectionKey`、`partitionConversationsByTab` 与 `pickVisibleBatchItems` 统一键与可见范围）。

- 本机直连事件与代次恢复：新增 `translateLocalEventsResponse` 与 `detectBindingHostGenerationMismatch`，将 `EventsAfter::SnapshotRequired` 映射为 `truncated: true` 并在 `/v3/remote/events` 短路返回、准确透传 `has_more` 防止分页丢事件，同时在 `fetchLocalSnapshotLight` 中检测到会话绑定代次不一致时强制刷新侧车状态并以最新已验证的 `hostGeneration` 为准，避免旧绑定回退在线工作站代次。

- Windows 隔离浏览器发现异步化与缓存：`apps/server/src/control-browser.ts` 将 `registeredBrowsers` 改为异步 `execFile`、`executable` 改为 `fs/promises.stat`，`findControlBrowser` 优先扫描标准安装目录再回退 PowerShell 并缓存有效路径（文件缺失时自动失效、`OSMAT_CONTROL_BROWSER` 显式覆盖隔离、未找到不缓存），消除 `control_status` 并发检测时的事件循环阻塞。

- 磁盘技能异步同步与 TTL/签名缓存：在 `osmat-home.ts` 新增基于 `node:fs/promises` 的异步签名与加载器，修复 `DiskSkillSynchronizer.reconcileIfStale()` 未变更签名超过 2s 仍全量重载的缺陷，新增 TTL 优先、并发单飞去重与变更代次防脏写的 `reconcileIfStaleAsync()` 及 32 项有界项目技能缓存 `resolveWorkspaceSkillsAsync()`，并将 `/v1/product/bootstrap`、`/v1/skills`、`/v1/prompt/compile` 与 `/v1/runs/stream` 热路径切换为异步无阻塞读取。

- 设置页技能与工具预览同步：新增 `productSkillsApi.ts` 按工作区实时加载 `/v1/skills?workspacePath=...` 并在技能列表/详情页展示作用域徽章（项目/全局/内置）与项目级只读保护；`POST /v1/prompt/compile` 统一复用 `composeExtraToolRuntimes` 与 `/v1/runs/stream` 去重一致，Magpie/Dovet 插件配置变更即时失效服务端 `promptCache` 并刷新前端工具预览；修复 `skill_manage` 创建技能丢弃 `autoLoad`/`enabled`/`requiresTools` 的问题；技能表单改用 `ModernSwitch`、接入 `registerOverlayBackHandler` 逐层返回，并在删除失败时保留当前详情视图。

- 服务端 FCM 推送与 Android 解析契约对齐：非测试推送统一补充确定性 `event_id` 与 `turn_id`（源自 `runId`），审批推送同时下发规范 `approval_id` 与兼容 `approvalId`；新增绕过桌面活跃静默的 `cancel_approval` 推送，并在 `POST /v1/approvals/:id` 处理完成或审批等待被中止时自动派发，同时在 Android `AgentHubFcmPayloadHandler` 中补充 `approvalId`/`runId` 兼容回退。

### 2026-12-23 · Harness 结构化确定性检查点提取与行边界结转

- 抽离 `packages/harness/src/checkpoint-extractor.ts` 并在 `prepareCheckpoint` 中确定性提取陈旧 `delegate_subagent`（含 `filesModified` 合并）、`mode_handoff` 升级决策及 `exec_shell`/`bash`/`termux_exec`/失败 `tool_result` 摘要，保持同步、零模型调用且同构无 `node:*`/DOM 依赖。
- 填充 `CompactionPayload.inProgress`（来自 `status === "in_progress"` 待办）与 `keyDecisions`（来自 `mode_handoff`、手动 `/compact` focus、`context_checkpoint` 可选 `keyDecisions` 与前序结转）；将 `done` 升级为离散去重行条目并按字符/条数预算整条结转（优先保留子代理、验证、报错等固定条目，兼容旧版单字符串换行拆分），同步增强 `buildStructuredCompactionSummary` 结构化分区渲染。

- Web 远端输入框附件稳健性：`AgentHubComposer` 改为通过 `WeakMap` 分配稳定客户端 ID 并同步更新 `attachmentsRef.current`，修复连点移除附件误删相邻项及移除后立即重传触发误报 10 MiB 超限的问题；共用 `composerAttachmentIntake.ts` 的 `inferImageMediaType`，使 Android SAF 与桌面拖入的空 MIME 光栅图片（`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`）正常识别并渲染缩略图预览。

### 2026-12-23 · 启动本地存储形状守卫与引导错误恢复

- 加固 `readLocalJson()` 运行时类型校验（按 `fallback` 区分数组、非空纯对象、原始类型与允许 `null` 的调用方），遇损坏 JSON 或类型不匹配时打印带键名的 `console.warn` 并回退默认值，读取期间不删除或覆盖原始 `localStorage` 条目。
- 加固 `normalizeProductSettings()` 非对象输入与逐字段叶级校验（含 `sidebarPages`、`startInstruction`、`defaultExecutionPlane`、`defaultModelId` 及掩码凭据字段），单个字段损坏时仅回退该字段默认值并保留其余有效同级配置。
- 将 `sortSessionsList()` 下沉至 `productAndroidBridge.ts` 并从 `productApiClient.ts` 重导出（保持 `productApiClient.ts` 远低于 800 行门禁），补充 `Array.isArray` 与合法 `sessionId` 元素过滤；为 `useProductStore.ts` 中 `refreshBootstrap()` 增加 `try/catch` 兜底，失败时回退 `browser-local`、更新连接文案并通过 `pushToast()` 提示用户，避免启动停留在连接中状态。

### 2026-12-23 · 工具 Diff 缓存与折叠 DOM 按需挂载优化

- 为 `extractAllToolDiffs` 增加按不可变 `DiffableToolItem` 引用的 `WeakMap` 缓存，消除长工具轮次中 `ToolActivityPanel`、`ToolGroupCard` 与 `AgentHubToolCard` 的 `O(N^2)` 重复 diff 解析。
- `ToolActivityPanel` 在默认「执行步骤」页签下保持「文件变更」计数与 `+N / -M` 徽标可见，同时延后挂载 `.ah-diff-file-list` 面板及折叠态 `<details class="ah-diff-file-item">` 内的 `UnifiedDiffViewer`。
- 原生 `ToolGroupCard` 抽离记忆化 `NativeToolRow`，对齐 `AgentHubToolCard` 的 `open || hasOpened` 懒展开与收起过渡卸载模式，折叠态不再提前执行 `JSON.stringify` 或挂载 `.ah-tool-body`、`ToolCodeSection` 与 `UnifiedDiffViewer`。

### 2026-12-23 · 远端异步启动快速中断修复

- 远端提示异步启动中断修复：在 `remoteCommandRetry.ts` 新增 `canInterruptAfterStart` 与 `hasPendingAsyncStart`，修复 HTTP 202 与 SSE `turn/started`/`bindingStateAtMs` 竞态或失败启动已存在 `currentTurnId` 时丢弃 `interrupt` 的问题；空闲会话在 HTTP 202 后及 `+` 浮层在 `starting` 且 `cmdBusy` 期间保持停止按钮可见可用。

### 2026-12-23 · Web 远端在线态、hostGeneration 与等待态收敛守卫

- 修复 Web 端四类远端状态收敛缺口：`mergeDiscovery`/`mergeSlimRunnersWithoutFlash` 改为要求 `online` 才保留同代发现与待办，离线时清空 `hasFullDiscovery`、待办与候选活跃标记；`hydrateRunnerHello`/`mergeHelloRunners` 按 `hostGeneration` 围栏拦截迟到旧代次 `/hello` 响应；`reconcileSessionSnapshot` 在入站快照缺少 `providerSessionId` 时同样执行 `bindingStateAtMs > snapshotStartedAt` 围栏；`retainMissingSessions`/`sanitizeColdCachedSessions` 与 `deriveAgentHubSessionStatus` 同步清理离线及冷缓存的 `awaiting_*`/`waiting_*` 等待态徽章。

- 遥测取消穿透与强制采样隔离：为 `routes-agenthub-v3.ts` 非合并远端 GET 代理接入客户端断连 `AbortSignal` 与 `!res.writableEnded` 守卫（保留 `/v3/remote/sessions`、`/hello` 单飞去重与 `DELETE` 行为），分离 `DesktopSystemTelemetryService` 的 `forcedInFlight`/`inFlight` 并按单调序号防旧样本覆盖新缓存，为 `ContextHostTelemetryCard` 的 `probeRunner` 补齐卸载中止与 10s 超时。

- 修复设备硬件遥测新鲜度跨时钟比较与切后台卡死过期态：`fetchLocalDesktopSystemStatus` / `fetchRemoteRunnerSystemStatus` 在本机记录客户端接收时间戳 `receivedAtMs`，`getTelemetryFreshness` 仅按客户端单时钟计算过期并保守处理缺失接收时间；`DeviceDetailSheet` 与 `ContextHostTelemetryCard` 新增 `visibilitychange` / `online` 恢复监听并在过期时按需单次刷新、关闭或卸载即彻底清理。

- 修复 125% CSS 缩放下移动端 `--vvh` 与远程桌面 `.rd-overlay` 纵向溢出：`syncDesktopWindowZoom` 同步写入/清理 `--osmat-css-zoom` 并派发 `osmat-window-zoom-changed`，`useMobileGesturesAndViewport` 按 `getActiveCssZoom()` 缩放 `--vvh` 并监听缩放与窗口尺寸变化，`.rd-overlay` 改用 `var(--vvh, calc(100dvh / var(--osmat-css-zoom, 1)))`。

- 云端平台网关鉴权恢复与邮箱验证重试：`AccountGateView` 在 `/v1/auth/status` 请求失败时不再静默回退至普通登录页，改为展示可访问错误提示（`role="alert"`）与带防连点守卫的重试按钮，支持首次管理员重试后进入初始化流程；`VerifyEmailView` 拆分至 `PlatformVerifyEmailView.tsx` 以守住 800 行门禁，挂载时继续清理 URL Hash 令牌并在组件状态内保留令牌，按 `isPermanentVerificationTokenError` 区分永久拒绝（`400`/`404`/`410`）与瞬时故障（5xx/网络/超时），仅为瞬时故障提供重试按钮。

- Codex 远端控制权交接加固：将大小写无关的 `providerSessionId` 匹配、确认回执乐观更新、取消释放后控制相位恢复（保留 `releasing_control` 对应的 `releasing` 相位）以及控制条会话切换/工作站重启过渡判定下沉至纯模块 `codexControlView.ts`（同步压降 `useAgentHubActions.ts` 行数至 800 行门禁以内）；当等待接管或释放期间工作站重启导致 `hostGeneration` 变更时，立即中止过期等待并在既有 `role="alert"` 槽位给出中英文重启提示，同时确保跨会话切换不串台。

- 远端偏好同步与草稿同步能力响应化：为 `remoteSessionPreferences` 与 `useSharedDraft` 补齐 `useSyncExternalStore` 订阅，并在旧网关不支持对应端点时于远端输入区与设置页"跨设备同步远程草稿"行内展示双语状态提示（业务 404 仍不拉黑网关）。

- Web 侧栏切换性能：`agentHubPreload.ts` 新增单调 `promptTitleVersion` 订阅修订号（仅在新发现/变更 `promptTitle` 或清缓存时递增），`useAgentHubStore.ts` 通过 `usePromptTitleVersion()`（`useSyncExternalStore`）替代 `activePromptTitle` 依赖，消除已缓存远端会话 `A -> B -> A` 切换时的全量 `hydratedSessions` 重建与侧栏行全量重渲染。

### 2026-12-23 · 远程桌面滚轮合并与直触拖拽尾帧补发

- 远程桌面输入优化：在 `remoteDesktopInput.ts` 新增 `deltaMode`（像素/行/页）Windows `WHEEL_DELTA` 缩放归一化（`DOM_DELTA_LINE` 按 40 单位/行换算，3 行映射标准 `-120` 刻度）与纯滚轮合并辅助函数；在 `RemoteDesktopCanvasSurface.tsx` 按 55ms 尾帧合并桌面滚轮并在点击/按键前即时冲刷、失焦/切后台/卸载时清理；在 `RemoteDesktopStage.tsx` 输入队列新增在途滚轮合并防点击队头阻塞；将 `direct` 触控拖拽 `mouse_client` 移动纳入统一尾帧冲刷路径，消除松手或停顿前的末端丢帧偏移。

- 修复 `WindowsLiveDriverCard` 与 `desktopDriverClient` 桌面协同回执状态门控：保留 HTTP 400/403/500/503、非 JSON、超时与网络错误的结构化失败回执，严格以 `ok === true` 门控窗口元素读取、后台截图与 `FloorJob` 自检的成功徽标，失败时展示 `pill-danger` 状态与 `role="alert"` 明确错误详情，并在刷新窗口时自动清理已消失窗口或驱动断连后的陈旧回执。

### 2026-12-23 · 外观与背景工作室无障碍及韧性加固

- 外观强调色单选组（`SettingsAppearanceSection`）补齐 roving `tabIndex`（仅选中项为 `0`，其余为 `-1`）与 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘切选及焦点跟随。
- 背景遮罩滑块（`SettingsBackgroundSheet`）新增 `disabled` 透传，在纯色（`none`）模式下真实禁用 `<input type="range">` 防止键盘误改。
- 自定义图片/视频背景（`SettingsBackgroundSheet`、`DynamicBackdrop`）补齐 `onError` 失败态恢复（预览区展示双语 `role="alert"` 告警与一键移除按钮，主画布隐藏损坏媒体回退底色）及 `prefers-reduced-motion: reduce` 视频播放门控（关闭 `autoPlay`/`loop`、暂停视频并阻止 `visibilitychange` 自动恢复播放）。

- 修复 Web 经 `OsmatAndroidBridge.postAlertNotification` 触发 Android 通知时丢弃 `meta.sessionId` 的问题：新增向后兼容的三参 `@JavascriptInterface` 重载与前端两参回退，使本地与 AgentHub 提醒按会话隔离 `PendingIntent`、命中当前前台会话改播提示音，并在通知 `extras` 写入 `osmat_session_id`；进入会话（`setFloatingSessionKey`）或恢复前台（`MainActivity.onResume`）时自动按会话清理活跃通知栏提醒（保护其他会话与常驻保活通知）。

### 2026-12-23 · 工作区隔离、错误透出与目录浏览加固

- 隔离空工作区与本机文件错误透出：修复 `useProductStoreAux` 清空工作区后将空路径强转为 `undefined` 导致回落 `defaultWorkspaceRoot` 的泄漏；`OsmatContextSidebar` 与 `ContextWorkspaceFilesPanel` 不再回落显示 `hostCapabilities.workspaceRoot` 并提供明确未选择态；抽离 `productWorkspaceApi.ts` 与 `ContextWorkspaceFilesPanel.tsx`（满足 800 行门禁），使 `/v1/workspaces/files` 真实透出非 2xx/超时/断网错误且保持 `@` 补全与文件选择菜单容错。
- 远端超时、预览取消与目录导航恢复：为远端 `fetchSessionFiles` 补齐 `remoteRequestSignal(signal)` 30s 超时组合；文件预览支持加载占位与关闭/切目录即时中止本机及远端请求；`AgentHubRemoteFolderModal` 进入受限子目录失败时保留父目录可交互列表并接入 `useImeCompositionGuard` 防 CJK IME Enter 误提交；`browseProductDirectory` 遇 `permission_denied` 保留服务端 `parentPath`；抽离 `composerWorkspaceSelection.ts`，仅在 `selectWorkspacePath` 返回 `ok: true` 后清理 `remoteLaunchTarget` 并关闭菜单。

- Windows `win-driver` 拖拽执行（`drag_window_point`）补齐全路径 fail-closed 守卫：在 `MOUSEEVENTF_LEFTDOWN` 前预检全部中间路点，8 步拖拽循环内逐步复检窗口安全门禁/会话就绪状态与 `SetCursorPos` 错误，中途失败即中止并补发补偿 `MOUSEEVENTF_LEFTUP`（若释放受阻则透出错误），并校验最终 `SendInput(LEFTUP)` 派发计数；抽离纯逻辑至 `drag.rs` 并补齐单元测试。

- 修复 Windows 桌面宿主 `osmat-runner` 看门狗在冷启动瞬态失败后未启用、拒绝停止外部 Runner（`EXTERNAL_RUNNER_PROTECTED`）时误清看门狗与停止标记的问题；将 `runner_runtime.rs` 看门狗接入既有 `power_wake::global_wake()` 唤醒信号，并在托盘恢复与单实例 `SHOW` 时异步复查 `osmat-runner` 在线状态（无窗口/托盘模式下的系统电源恢复广播依赖上游任务 `06cff9d6`）。

- Windows 宿主改用进程级 `PowerRegisterSuspendResumeNotification`（`DEVICE_NOTIFY_CALLBACK`）监听系统休眠恢复，替代依赖主窗口子类的 `WM_POWERBROADCAST`，确保托盘模式（零 WebView2 进程）与 `--headless-tray` 模式休眠唤醒后立即唤醒 `osmat-hub-watchdog`（退出时幂等注销句柄）。

- Windows 宿主窗口恢复与主线程显窗加固：`window_state.rs` 新增 `APPLYING_SAVED_PLACEMENT` 与 `should_skip_window_event_update` 守卫，防止初始 `set_position`/`set_size` 及待恢复期间的未最大化事件覆盖已持久化的 `maximized: true`（并在未显窗前释放时保留最大化状态）；`uncloak_and_reveal_main` 改为在单一 `run_on_main_thread` 闭包内按序执行 `unminimize -> maximize -> show -> uncloak -> focus`，非聚焦显窗同样保留最大化恢复。

- 本机 Agent 运行注册表与 SSE 重放加固：为 `ProductRunRegistry` 的 `pushRunEvent`、`setPendingApproval` 与 `drainSteer` 及 `ProductStore`/`createDetachedRunEventSink`/`routes-product-runtime.ts` 补齐 `expectedCtrl` 控制器身份围栏，阻止被替代旧运行在清理期污染同名 `runId` 新运行；移除重放缓冲区内对 `tool_output_delta` 的原地 `seq` 改写并改为增量优先淘汰（保留 `run_start`/`tool_start`/`approval_needed` 等生命周期帧），修复断线按 `after`/`Last-Event-ID` 续传时的壳输出重复问题。

- 修复 SQLite 会话检索在 FTS5 分页越界返回空页时回退全表 `LIKE` 扫描并混用结果集的问题；同时将 `initProductSqliteSchema` 升级至 `user_version = 8`，在事务内为已有 `v1..v7` 数据库（含曾用旧版升至 v7 后已有新索引但漏建旧会话记录的库）提供一次性 `session_fts` 与 `session_title_fts_map` 清理回填修复路径。

- 修复工作树槽位校验与租约守卫：新增 `WorktreeSlotManager.getActiveSlot` 校验可运行状态（`active`/`conflict`）及磁盘 `.git` 存在性（保持 `getSlot` 查询语义不变）；`CollabRuntime` 与 `/v1/runs/stream`、ACP `session/prompt` 在工作区初始化前快速拒绝失效/未知 `slotId` 及无活跃槽位支撑的 `isolated_worktree` 请求（返回 `INVALID_WORKTREE_SLOT` / JSON-RPC `-32602`），杜绝已删目录复活与主仓 `LEASE_SCOPE_OVERLAP`/`HOTSPOT_PROTECTED` 绕过；`RepoArbiter.acquireLease` 同步增加缺 `slotId` 拒绝兜底。

- 服务端桌面窗口截图（`desktopInspect` `capture_window`）：将临时目录创建、BMP 读取、PNG 写入与 `pruneCapturesDir` 清理改为 `node:fs/promises` 异步 I/O，将 PNG 压缩由 `deflateSync` 改为 `promisify(deflate)` 并直接写入 `pngBuffer`（消除冗余 base64 解码），降低高分辨率截屏对 Node.js 事件循环的阻塞。

- 修复 `AgentHubRunnerSidecarManager` 关闭与启动竞态导致孤儿 `osmat-runner` 子进程泄漏（新增 `shuttingDown`/`lifecycleGen` 取消守卫并在 `shutdown()`/`stop()` 中等待 `startInFlight` 收尾，`shuttingDown` 后拒绝新启动返回 `503 RUNNER_SHUTTING_DOWN`）；`stop()` 改为强制实时探测 `getStatus(true)` 避免 3 秒缓存误报 `409 EXTERNAL_RUNNER_PROTECTED`；`createOsmatServer().shutdown()` 改为单飞幂等且在 `finally` 中收尾，容错 `ERR_SERVER_NOT_RUNNING`。

- 工作树同步与槽位状态加固：`copyWorktreeIncludes` 复用 `workspace-jail.ts` 规范化主仓库与工作树根路径，阻断 `.worktreeinclude` 及源/目标中间符号链接目录逃逸与悬空目标符号链接覆写；`inspectSlotChanges` 改用受控 `UPDATE` 仅更新变更指标避免旧快照覆写 `merged`/`removed` 状态；`removeSlot` 接入每仓库串行队列 `runQueuedPerRepo`（`mergeSlotSerialized` 内直调私有串行清理防重入死锁）并保留已合并槽位的 `merged` 状态。

- 修复旧版数据目录升级时的技能迁移与记忆回退问题：`ProductStore` 首次启动迁移旧版自定义技能后同步落盘至 `skills/` 再初始化磁盘同步器，防止二次启动或对账误删；`ProductStore` 与 `bootstrapScopedAgentContext` 改为按规范路径 `memory/MEMORY.md`、`memory/USER.md` 是否存在决定是否回退旧根目录文件，避免清空后的 0 字节记忆文件被旧文件复活。

- 修复本地 MCP 连接池跨项目串台与清理残留：项目级 `.Osmat/mcp.json` stdio 服务默认按 `workspaceRoot` 归一化 `cwd`（相对路径基于工作区解析），配置重载按作用域签名即时淘汰禁用/移除的 stdio 进程与 HTTP 会话（不误伤其他仍引用的作用域），Streamable HTTP 初始化接入连接池单调代次守卫防止 `disposeLocalMcpPool` 竞态回填，stdio 统一独立进程组并复用 `killProcessTreeSafe` 清理子进程树。

- 修复 `SessionPromptCache` 在 `gitDirtyCount` 或活跃护栏变更触发尾层重编译时意外解冻 `<frozen_declarative_memory>` 的问题：在 `CompiledSystemPrompt` 上持久化防篡改拷贝的 `frozenMemorySnapshot`，尾层软刷新与只读预览（`previewSessionPrompt` / `resolvePreviewPrompt`）复用会话代次记忆快照，仅在首轮或显式压缩/失效后重新采样，同时保持 `stable + context` 前缀稳定与 `PromptCachePort` 向后兼容。

- 加固 Durable Park 唤醒与终态票据校验：`POST /v1/parks/:parkId/signal` 强制校验非空且匹配的 `wakeSignalKey`（缺失返 `400 missing_signal_key`、不匹配返 `409 signal_key_mismatch`）；`POST /v1/runs/:runId/park` 按现有票据拦截终态覆盖（`409 park_already_terminal`）与参数冲突（`409 park_conflict`），并对活跃同参重试幂等返回 `idempotentReplay: true`；`@osmat/harness` 新增同构 `DurableParkError` 并映射重复/过期唤醒为 `409 already_resumed` / `410 park_expired`；`store.saveParkedRun` 将 `expired` 票据显式归因为 `run.status = 'failed'` 与 `'run.expired'` 事件。

### 2026-12-23 · Android 离线中文听写中断冲刷与有界 Vosk 模型复用

- 修复 Android 离线中文听写（`MandarinDictation` / `OsmatDictation`）在来电抢占音频（`audio.read <= 0`）、`MainActivity.onPause()` 或 `AudioFocus` 丢失时直接丢弃已识别文本的问题：改为保留有界冲刷窗口并冲刷 `confirmed + recognizer.finalResult`，仅在无任何识别文本时上报 `audio-capture` 或超时 `aborted`，同时确保最终文本至多插入原草稿一次且音频全程仅驻留内存不落盘。
- 引入单槽有界 `VoskModelCache` 与启动前置 `stopped` 检查：取消启动在分配 `Recognizer` 前即早退，连续重试直接复用缓存的 `vosk-model-small-cn-0.22` 模型避免撞上 30 秒超时；空闲超时、`MainActivity.onStop()`、`onDestroy()` 与 `onTrimMemory()` 确定性关闭并释放模型以控制峰值内存。
- Web 端 `useComposerVoice` 在 `visibilitychange` 切后台且已有预览文本或具备 Android 原生冲刷桥接时触发优雅 `finish()` 而非硬取消，`startDictation` 在 `audio-capture` / `aborted` 中断时将非空 `preview` 抢救为单次 `final`。

- 双端 Wire 错误脱敏与 Android 模型探测鉴权门控：`@osmat/plugins`（`http-resilience.ts`、`wire-client.ts`）与 Android `PhoneDirectWireClient` 统一对非 2xx 响应体、非 SSE 200 响应、SSE 错误帧及网络异常中的 API Key（长度 `>= 6`）与 URL 凭据执行脱敏；Android `MagpieCloudGatewayClient.probeModelsWithMetadata` 对齐服务端规则，禁用 Magpie 插件时不复用插件密钥且仅对 `https://` 目标附加 Cloudflare Access 请求头。

- 对齐 Android 端用量归一化、`run_done` 事件与多协议 Wire 解析：`MagpiePayloadNormalizer` 引入 `resolveUsageTotalTokens` 避免重复计入包含式缓存并移除空 `24h`/`7d` 窗口旧数据回退，`OnDeviceAgentRunner` 补齐 `lastTurnUsage` 与 `totalInputTokens`，`PhoneDirectWireClient`/`PhoneWireGeminiAndPayloads` 修复 DeepSeek 仅 miss 缓存计数、Gemini 跨帧 `thoughtsTokenCount` 保持及 Chat Completions 输出上限字段。

- Android 本机直连 Wire 对齐 TypeScript Wave-3.2 SSE 与重试语义：拆离 `PhoneWireSseProcessors.kt` 保持单文件 `<= 800` 行，补齐 HTTP 200 `Content-Type` 校验（含非 SSE/流错误脱敏）、零帧空流/注释流 EOF 报错、`520`/`522`/`524` 重试与 `retry-after-ms` 60s 上限、OpenAI Responses `function_call_arguments.done`/`response.cancelled`/`"{}"` 保护/`callIdByItemId` 去重，以及 Gemini `promptFeedback.blockReason`、异常 `finishReason`、非 thought 文本签名回放与分帧思考用量累计。

- Android 原生保活 SSE 策略抽离与断连收敛：新增 `NativeAgentHubStreamPolicy.kt` 承接查询解析、非 2xx 状态分类与共享 `Retry-After`（数字秒 + RFC-1123，上限 60 秒）解析；`setNetworkAvailable(false)` 及上游 3xx/429/5xx 即时断开回环客户端（3xx 暂停后台重试直至 `refreshConnection()`），并在短暂 EOF/网络抖动时保留单次约 4 秒宽限窗，避免 28 秒假在线状态。

- Android 会话存储与回环摘要对齐：新增 `SessionStoreSupport.retainSessions` 分级保留（置顶会话永不因 50 条上限淘汰，未置顶归档会话先于未置顶活跃会话淘汰），接入全部 5 条写入路径；归档会话保留原 `updatedAt` 不再抢占排序；`GET /v1/sessions` 支持 `includeArchived`、置顶优先排序及摘要模式 `entryCount`/`lastPreview`/`summaryOnly`，并同步更新 Web Android 独立启动请求与桥接映射。

### 2026-12-23 · Android 线协议按模型推断与切源重置

- Android 独立运行协议解析加固：`SecureConfigStore.saveGatewayConfig` 在 `apiBaseUrl` 切换源且未显式传入 `wireProtocol` 时重置 `KEY_WIRE_PROTOCOL` 为默认值；`PhoneDirectWireClient.WireProtocol.resolveEffectiveProtocol` 扩展可选 `modelId` 参数，在保留显式协议覆盖、`/openai` 兼容后缀及直连域名规则的前提下按模型家族（Claude/Anthropic → `MESSAGES`、Gemini/Google → `GEMINI`、GPT-5/o1/o3/o4/codex → `RESPONSES`）选择原生线协议；`OnDeviceAgentRunner.runStreaming` 与 `LoopbackControlServer` `/v1/runs` 统一按 `canReuseStoredKey` 隔离跨源存储协议并传入 `modelId` 解析。

- Android 会话持久化加固：移除 `LoopbackControlServer`/`LoopbackSessionAndRunRoutes` 内存自增 `runCounter`，改用时间戳加随机 UUID 后缀生成默认 `runId`/`sessionId`；新增 `SecureConfigStore.createSessionIfAbsent` 并在 `POST /v1/sessions` 重复创建时返回 `409 SESSION_ALREADY_EXISTS` 保留既有记录；`OnDeviceAgentRunner.flushPersistedMessages` 改为落盘成功后再清理已提交批次，最终落盘失败时显式派发 `run_error`（`SESSION_PERSIST_FAILED`）并返回 `ok: false`。

- 修复 Android 单机模式（`android-standalone`）会话覆盖层同步竞态与陈旧覆盖：`createProductSession`、`updateProductSession`、`deleteProductSession` 与 `truncateProductSessionEntries` 改为仅在服务端确认后更新 `localStorage` 覆盖层，移除 `PATCH` 失败时回退 `fetchProductSession` 的静默兜底以确保失败即回滚并提示；`mapAndroidRecordToSession` 改为以服务端 `title`、`modelId`、`activeLeafId`（区分显式 `null` 与缺省）及 `agentId` 为准，并在 `syncAndroidSessionOverlay` 中持久化 `agentId`。

- Android 构建门禁：将前端产物新鲜度校验从 `syncWebWorkbenchAssets.doFirst` 拆分为独立任务 `verifyWebWorkbenchAssetsFresh`（仅打包构建与显式调用执行，`outputs.upToDateWhen { false }`），并将监听范围扩展至 `apps/web/{src,public,package.json,index.html,vite.config.ts}` 与 `packages/{protocol,harness,mobile-bridge,plugins}/src`，避免增量打包跳过校验或遗漏上游源码改动，报错输出仓库相对路径。

- Android WebView 回退与回环重启恢复：移除 `MainActivity.loadAssetFallback()` 中会触发 `file://` 模块脚本白屏的 `assets/web/index.html` 分支与死常量，统一直接渲染 `WebViewRecoveryHelper.buildFallbackHtml()` 恢复页；为 `OsmatKeepAliveService` 新增幂等线程安全的 `ensureLoopbackServerStarted()`，并在 `retryWorkbenchLoadFromBridge()` 通过来源校验且 `boundPort == 0` 时于非 UI 线程尝试重启回环服务再重载工作台。

- Android 屏幕自动化实时分辨率与显示路由修复：`ShizukuStepExecutor` 每次实时抓取前重新查询 `backend.displaySize(displayId)`，归一化 `tap x y`、`scroll` 与文本回退均使用最新 `currentScreen` 宽高，并在 `tap #id` 过期校验中纳入分辨率变更检测；统一 `observeScreen` 与 `executeActions` 的显示目标路由（默认跟随活跃 `VirtualDisplay`、显式 `main_screen` 强制主屏 Display 0、无会话时显式 `virtual_display` 快速返回 `VIRTUAL_DISPLAY_UNAVAILABLE`），并在 `phone_screen_observe` 与跨设备 `observe` 入口透传可选 `display_mode`/`displayMode`。

- Android 内联审批与 FCM 回执对齐：`OsmatKeepAliveService` 为内联"允许执行"操作启用 `setAuthenticationRequired(true)`（锁屏点击触发系统解锁提示，保留"拒绝"锁屏直达与 `ApprovalActionReceiver` 锁屏兜底阻断）；`RemoteWorkMonitor` 新增 `RemoteWork.matchesSessionKey` 兼容缺 `runner_id` 的 `ah::<hubSessionId>` 取消审批与完成推送，并拒绝跨不同非空 `runner_id` 误匹配。

### 2026-12-23 · OMO DAG 编排状态收敛与退出清理

- 修复 `@osmat/harness` OMO DAG 编排状态收敛与退出清理：`advanceDagFrontier` 改为不动点循环传播多跳传递性 `skipped` 并在收敛后再计算 `depsSatisfied` 与 `maxResident` 配额；新增同构纯函数 `finalizeDagNodes` 与 `unskipDownstreamDagNodes`，修复 Wave 1 混合部分失败恢复遗漏 `dag-mobile-op` 等下游节点，以及 Wave 1 中止、主循环 `finishAborted`、wire 流错误与 `maxTurns` 退出路径的活跃节点泄漏。

### 2026-12-23 · Harness Claim-Receipt 配对与按编辑重触发加固

- 修复 `verifyClaimReceipt` 对非相邻/交错 shell `tool_call`/`tool_result` 的配对逻辑（优先按 `toolCallId`，其次按最近未匹配兼容 `toolName`），要求已完成 `tool_result`（忽略 `running` 且不把未配对 `tool_call` 当作通过证明），并在 `inferExitCode` 中将 `isError === true` 判定为退出码 `1`。
- 将 `agent-loop` 的粘滞 `receiptNudgeSent` 替换为按编辑维度记录的 `lastReceiptNudgeKey`（`receipt.lastEditEntryId ?? 'no-edit'`），二次编辑同一文件后重新触发回执门禁；提示文案改为结合 `receipt.message` 与修改文件列表，避免命令失败时误报"未运行命令"。

- Harness 重复调用熔断修复：`runAdaptiveAgentLoop` 在 `evaluateRepeatCallStep` 后统一记录调用状态，使未授权工具、畸形 JSON（`parseError`）、Schema 校验失败、审批拒绝及失败/无处理器的 `extraToolExecutor` 调用均计入 `repeat-call-circuit-breaker`，同时保留 `outcome.recoverable` 重置逻辑、`pc_control(read_session)` 9 次阈值与并发预取行为；`evaluateRepeatCallStep` 将 `WireToolCall.inputJson` 与 `parseError` 纳入签名计算，避免不同畸形 JSON 或与合法 `{}` 调用碰撞。

### 2026-12-23 · Harness Claim-Receipt 全分支扫描与子代理 diffStat 聚合

- 修复 `claim-receipt-verifier` 三个盲区：`evaluatePostTurnCompletionGuards` 改用 `sessionBranch` 扫描当前活动分支全历史（保留压缩前的编辑与通过的验证回执，且不串扰兄弟分支）；`runIsolatedDelegatedSubagent` 在子代理修改工作区文件时汇总子 `tool_result` 的 `diffStat` 并透传至父 `delegate_subagent` 结果（含写入后中途失败场景，只读子代理不附带 `diffStat`）。

- 远端文件浏览 HTTP 404 报错修正：收窄 `fetchSessionFiles` 的网关升级兜底条件，仅在 HTTP 501、`unsupported_host_rpc_action` 或缺少业务错误码/路由缺失类 404 时提示升级，使 `path_not_found`、`session_not_bound`、`session_not_found`、`device_not_found`、`runner_not_found` 等结构化 404 业务错误准确展示给用户。

- 修复 `apps/web/src/state/agentHubPreload.ts` 中 `createRemotePreloader().accept()` 的 SSE 信封预过滤：改为解析嵌套 `parsed.payload`（兼容 `event`/`receipt`）并按 `runner_id + hub_session_id` 复合键匹配，避免活跃会话或其他 Runner 突发帧反复触发全量后台目标 `parseDirectSseBatch` 重复解析。

- Web 远端提问对账与跨端竞态清理：对齐 `mergeGlobalPendingQuestions` 与 `mergeGlobalPendingApprovals`，`activePendingQuestions` 仅富化 `globalQuestions` 中仍在架的提问，不再复活已答复卡片；`answerQuestion` 遇 `question_not_pending` 时触发轻触感、移除匹配复合键提问、调度 500ms 快照与历史刷新并弹出中性提示，同时保持瞬时失败返回 `false` 保留用户输入草稿。

- 修复 `AgentHubGatewayClient.sendRemote` 在 Tailnet 60 秒冷却期满后的并发重探风暴：按路由新增半开探测闸门（`probing`），冷却到期后仅放行单个 `GET` 探测 Tailnet，并发 `GET` 与写请求直走公网网关，消除 2 秒级 p95 尖刺与并发写 502（零重复写入）。

- 修复 Web 端远端审批与提问对账缺陷：`reconcileSnapshotInterventions` 改从原始 `incomingRunners` 提取待办（保留离线/代次变更清理与全量发现权威替换），避免已处理审批/提问在后续精简 `/v3/remote/sessions` 轮询中复活；同时为 `turn/completed` 审批清理补齐 `turn` 与 `host_generation` 围栏，防止迟到完成帧误删新轮次活跃审批。

- 修复本机直连 Runner 快照失效与完整发现权威性：`LocalOsmatRunnerDirectClient.invalidateSnapshotCaches` 同步清空 `inFlightLiveSnap`/`inFlightLightSnap`，桌面端 `POST /v1/desktop/osmat-runner/start` 与 `/stop` 立即触发 `invalidateRunnerStatusCache()`；抽离 `buildLocalDirectDiscovery`，在本地 `/api/discover` 返回完整目录时明确输出 `has_more: false` 与 `truncated: false`（不被陈旧云端分页标志覆盖），保留部分发现场景的防误剪保护。

- 修复远端快照在 SSE 流式增量推进全局游标时被整包丢弃的问题：移除 `useAgentHubStore.ts` 中 `refreshSnapshot` 的整包早退，并在 `resolveGatewaySnapshotFeedback` 健康分支按 `Math.max` 单调钳制 `nextGlobalCursor`、`nextSnapshotCursor` 与 `cacheCursor`，确保跨工作站 Runner 更新、`/hello` 水合与错误清理不再饥饿，同时保持既有 `stabilizeSessions` 与 `snapshotStale` 围栏不变。

- 修复 `mergeDedupedRemoteSessions`（`apps/server/src/local-runner-merge.ts`）跨 ID 合并优先级与代次同步缺陷：在 `liveSessions` 碰撞时引入 `remoteSessionPriorityScore` 优先级与 `incomingStale` 原子身份守卫（防止空闲预览覆盖运行中受控会话或产出混合 `hub_session_id` 行），并在碰撞与前置分支同步更新嵌套 `binding.host_generation`（空代次不覆盖既有值）。

- 修复聊天视口贴底跟随误暂停：将 `DETAIL_CLICK_SELECTOR` 收窄至展开/折叠控件（`summary`、`button[aria-expanded]`）与工具活动标签（`.ah-activity-unified [role="tab"]`），新增 `shouldPauseFollowForClick` 辅助函数；点击代码块/思考/工具/后台任务卡片内的复制、换行、引用按钮或普通文本不再中断实时贴底跟随，垂直内层滚动暂停行为保持不变。

- 修复 GNU/BSD 统一差异头部的制表符时间戳与引号路径解析（含 `/dev/null` 新增/删除状态判定、中文/空格路径及 `aggregateFileDiffs` 跨时间戳去重），移除 Markdown `diff` 代码块末行多余换行以保持框选与复制逐字节一致，并复用 `createCopyFeedbackController` 清理 `UnifiedDiffViewer` 复制反馈定时器。

- 修复全局命令面板（`Ctrl+K`）分组连续性：`filterPaletteEntries` 按 `PALETTE_GROUP_ORDER`（`remote`/`pages`/`actions`/`sessions`/`skills`）分桶输出并将 `ah-sidebar`（`Alt+1`）归入 `pages`，消除本地存在会话时重复渲染 `会话` / `Sessions` 分组标题的问题，并补充中英文回归测试。

- Android 安全审批加固：调整 `OnDeviceAgentHelpers.evaluateToolApproval` 顺序，在检查 `sessionAllowedTools` 前先匹配 `HIGH_RISK_SHELL_RE`（`full`/`bypass` 策略仍免审），并在 `OnDeviceAgentRunner.runGuardedToolCall` 中禁止 `HIGH_RISK_SHELL_APPROVAL` 的 `allowInSession` 将工具写入会话白名单；补齐 `AndroidApprovalScopingTest` 回归单测。

### 2026-12-23 · 远端会话"连接中"卡死与工作站回执收敛

- 远端指令四态语义与幂等核对：区分"请求未送达"（离线/`503 runner_offline`）、"结果未知"（`408`/`5xx`/网络抖动/`indeterminate` 回执）、"已执行"与"明确失败"；离线拦截盲目 POST 重发，未知回执在恢复或重试前先按原 `client_cmd_id` 查服务端 `commands[]` 与绑定状态，避免重复执行与生成新指令 ID。
- 侧栏连接态、主舞台加载态与迟到回执收敛：收紧待建会话与离线占位态的 `connecting` 派生（失败/离线即时退出"连接中"），收窄首包等待门禁避免空历史长期滞留"正在加载会话…"，迟到 SSE 回执自动回写绑定并触发后台历史刷新，历史加载失败与未知回执展示明确原因与可操作恢复入口（"重新加载"/"核对并重试"），同时保留乐观消息与草稿。

### 2026-12-23 · Android 浮窗选图防遮挡与小窗长输入多图自适应

- Android 浮窗选图生命周期：新增 `FloatingFileChooserCoordinator` 并在 `OsmatWorkOverlayManager` 增加独立的 `fileChooserHidden` 通道，选图期间自动隐藏浮窗让出全部触摸与可视区域并阻止 `onStop()` 误弹浮窗；覆盖选图完成、取消、异常、重入、`onResume` 兜底与 `onDestroy` 路径，保证 `ValueCallback` 恰好回调一次并在退出后恢复先前浮窗状态与 WebView 焦点。
- 小窗长输入与多图自适应布局：将欢迎页居中容器改为 `justify-content: safe center` 防止顶部裁切，并在 `remote-timeline-composer.css` 中为 `:root[data-osmat-floating]` 与矮窄视口约束输入底座最大高度、紧凑化缩略图与输入区滚动上限、锁定发送栏 `flex-shrink: 0`，确保 312×468dp 及软键盘/125% 字号下顶部不裁切、多图横滑与删图按钮/发送栏始终可达。

### 2026-12-23 · Android 悬浮工作窗 Home 初态、双边贴边与触控手势

- 修复 Android 悬浮工作窗 Home 初态、双边贴边与触控手势：仅在已启用且存在活动会话时切后台创建浮窗，首帧即收起隐藏正文仅留与物理屏边缘齐平的可恢复把手（显式配置 `fitInsetsTypes = 0` 与挖孔布局模式消除双重偏移）；展开时恢复 WebView 生命周期确保正文/工具输出/输入框可滚动，限定顶部拖柄与收起把手拖拽区分竖向调位与向内展开，并支持收起/展开动画连续可中断与 `ACTION_CANCEL` 复位。

### 2026-12-23 · 子代理会话树嵌套与主/子会话导航

- 修复手机端切换"全部设备"与"全部 Agent"时 Antigravity 等批量子代理平铺为左栏同级会话的问题：抽离 `apps/web/src/lib/agenthubSubagentTree.ts`，完整解析 Runner `/hello` `DiscoverySubagent` 字段（`id`/`description`/`kind`/`depth`/`execution_state`）与可选 `parentProviderSessionId`，并在同设备（`runnerId`）与账号作用域内严格按可信父子 ID（含 `claude_sub_<parent>__<id>`）将子代理嵌套至父会话下，绝不按标题合并或删数据；父项迟到/缺失、同名独立会话、解绑重连与历史会话均完整可找回。
- 左栏父会话支持按需展开/收起子代理列表、查看运行中进度与待审批聚合、定位当前选中子代理及搜索命中自动展开；`AgentHubSwarmPanel` 接入 `resolveRemoteSubagentFamily`，手机/远端 Runner 查看子代理时可直接展示同族状态并一键"返回主会话"；同步修复 `agentHubDiff.ts` 子代理状态字段深比较与 `local-runner-merge.ts` 合并候选保留非空 `subagents`。

## [2.10.9] - 2026-12-25

- 工作区、桌面端、Hub 和 Android 同步至 2.10.9，Android ARM64 版本码 21090，x86_64 版本码 21091。

## [2.10.8] - 2026-12-23

### 2026-12-23 · Wave-1 Stitch 速赢整合与协作技能

- 新增 `.agents/skills/osmat-stitch-standards/SKILL.md`，沉淀 Osmat 编码减法纪律、800 行门禁、产品不变量、界面偏好与 PR 自查红线。
- 远端流守卫与网关路由（`#40`、`#45`）：修复同源 Cookie 鉴权 401/403 死循环、`token-ready` 携旧头与抖动中止；Tailnet GET 遇 5xx/429 自动取消响应体、设 60 秒冷却并回退公网网关。
- 远程操控三件套（`#118`、`#140`、`#106`）：接入可中止输入代次、单修饰键过滤、卸载防粘键与 IME 守卫；新增单调绘制代次、损坏帧清空哈希、切换中止抓帧与静态渐进退避；合并触控滚轮增量、补发触控板尾帧并按 `object-fit: contain` 映射坐标。
- 双端原生与产品同步（`#142`、`#129`、`#136`、`#108`、`#113`、`#83`、`#88`、`#130`、`#103`）：修复 Android 多协议 SSE 分帧/Gemini 签名与可空用量（兼容紧凑无空行流与混合索引）、拆分 `MagpiePayloadNormalizer` 与路由门控、同步通知权限永久拒绝追踪；持久化 Windows 宿主主题并派发 DPI/缩放/最大化事件；强化归档单键序号与 LIFO 撤销、离散 UI 偏好同步落盘、冷启动 `ah::` 深链与账号域 FCM、以及产品路由实例 ETag nonce。

### 2026-12-23 · Wave-2.1 远程核心 P0 整合

- Web 远端同步、队列、重试与审批提问（`#54`、`#67`、`#64`、`#62`、`#41`、`#86`、`#49`、`#74`、`#73` 拆、`#46`/`#77` Web）：抽离 `codexControlView.ts`、`agentHubSnapshotGuard.ts`、`agentHubHelloTracker.ts`、`agentHubGatewayFeedback.ts`、`remoteCommandRetry.ts` 与 `agentHubInterventions.ts`；泛化全代理终态与单调快照守卫（保持 `sameEventValue` 深比较）；修复远端队列冲突即时刷新与 60 KiB keepalive、未知回执重试前查 `commands[]` 与防双击锁、审批复合键与精简快照待办保留（保留 `2.10.7` 提问复合键与 `response_sent` 严格校验）。
- Runner 生命周期与本机直连桥（`#50`、`#39`、`#47` 拆、`#60`、`#65`、`#46`/`#77` Server）：新增宿主托管防双拉（先判端口冲突 `409 RUNNER_PORT_CONFLICT` 再判宿主托管）与 9s 冷启对齐；严格校验 `/api/status` Runner 专属 JSON 载荷；新增 `watchdog.rs` 可唤醒冷却恢复与远端离线/网关不一致一键重绑 UI；抽离 `local-runner-protocol.ts` 补齐待审批富化、409 刷新侧车缓存、`indeterminate` 明确返回 `ok: false` 与云端 401/403/429 元数据透出（保留 `2.10.7` `process-tree.ts` 与 `catalog` 路径映射）。
- 跨设备委派韧性（`#92` + `#124`）：双端 `read_session` 补齐 `runnerId`/`hubSessionId`、强制单调游标（上游畸形游标返 502）、Android 16 KiB `O(N)` 合法 JSON 压缩；`408/429/499/5xx` 与本地不确定回执统一保留 `commandId` 返 `COMMAND_OUTCOME_UNKNOWN`；新增 `cancel_session`/`interrupt`、`AbortSignal`/Android 取消穿透，并将 `read_session` 重复熔断阈值放宽至 8 次。

### 2026-12-23 · Wave-2.2 多账号鉴权隔离与 Wave-3.1 Dovet 幂等

- 全栈多账号凭据隔离与租户清缓存（`#105` + `#56` + `#84` + `#125` 拆）：三端统一 16 位 SHA-256 `agentHubAuthFingerprint` 非敏感鉴权指纹与单主凭据互斥；平台网关按 `userId`/`workspaceOwnerId` 隔离端点并在切工作区/登出/401 时彻底清理租户缓存；Web 接入连接代次围栏（`connectionEpochRef`）与 `resetActionState`；服务端切号清理本机直连快照与路径缓存；Android 接入 `/v1/config` `authOrOriginChanged` 守卫、切号重置监控/活跃审批通知/FCM 缓存并中断旧账号长轮询。
- Dovet 三端端到端发送幂等（`#134`）：全端透传 `X-Dovet-Idempotency-Key` 与 `clientMessageId`，服务端按 `WeakMap<DovetPluginStore, DovetSendDeduplicator>` 收口去重与收件箱对账（`index.ts` 零增行）、共享上传按等待者引用计数防首请求断连连坐重试请求、`dovet_deliver` 接入同一去重器并保持 128 字符长 ID 的 `:text`/`:file` 确定性派生不截断；Web 端加同步提交锁、失败保留草稿、确认送达后清空，并支持多文件部分失败重试。

### 2026-12-23 · Wave-3.2 Magpie 看板与多协议 Wire/模型切换加固

- Magpie 插件只读门禁与诚实遥测（`#44`、`#66`、`#96`、`#98`、`#121` 拆）：禁止 `:3430` 控制面配置、支持全裁剪回退与外部 `AbortSignal` 区分；凭据绑定 `credentialOrigin` 同源校验、服务端改用 `WeakMap` 代次缓存并在 `/local-integrations/connect` 与设置变更时失效；Web 端补齐代次取消守卫、0% 真实进度条、`--` 缺省态与 `resolveUsageTotalTokens` 防重复计入缓存读取，拆分 `MagpieStageTabs.tsx` 保持 `<= 800` 行。
- 多协议 Wire 重试/用量与模型切换探测（`#131`、`#133`）：保留 `2.10.7` PR `#10` 混合索引工具归并，修复 Responses `callId` 去重、Gemini 思考签名/错误阻断/思考 token 统计、零帧空流 EOF、跨轮 `totalInputTokens` 首轮累加及 Android 空用量 `reported: false` 推断；服务端模型探测错误脱敏并加发现代次防旧响应回填，前端拆分 `SettingsModelConfigSubView.tsx` 与 `useProductStoreAux.ts` 并在切模型/切 Agent/分支 PATCH 确认后清理用量缓存。

### 2026-12-23 · Wave-3.3 通知、审批、欢迎页发送与流合并加固

- 欢迎页发送事务、附件队列与 IME/补全（`#79`、`#75`、`#69`、`#101` 拆）：修复本机 `sendPrompt` 草稿清理与触感反馈时机（会话创建/入队确认当刻同步触发，不等整轮 SSE 结束），删除无用 `prepareRemoteFirstMessage` 并统一 10 MiB 封装预算；新增串行 FIFO 附件入队、跨会话作用域隔离、剪贴板文件名回声过滤与共用 `useImeCompositionGuard`；仅拆取路径补全与缓存清理（保留 `temporarilyUnavailable` 与既有目录记忆）。
- 三端通知、FCM、审批锁、Web Push 深链与工具流合并（`#123`、`#135`、`#143`、`#114` 拆、`#110` 拆、`#147`）：Android 按 `activeSessionKey` 前台抑噪、隔离三路通知 ID 区间、复用 `seenEventIds` 去重取消指令、失效内联审批同步撤卡、`RemoteWorkMonitor` 空 `turnId` 严守 `startedAtMs` 并为息屏/FCM/悬浮窗分级退避（严守 `DEFAULT_PERSISTENT_KEEPALIVE = false` 与 `osmat_alerts_v3`）；服务端抽离 `desktop-activity-tracker.ts` 持久化 `smartPcActiveMute`、FCM 去重含 `runId` 与正文、删除 `index.ts` 被遮蔽的旧审批路由并支持 `tool_output_delta` 16ms/4096B 合并；Web 端补齐审批同步锁、404/409 自动清卡、仅网关模式同步深链与 `ephemeralStores` 实时工具摘要隔离。

### 2026-12-23 · Wave-4 全端深度稳健性、性能与无障碍整合

- 原生宿主与依赖安全（`#58`、`#63`、`#100`、`#144`、`#127`、`#128` 拆、Dependabot `#2`）：Android 修复 WebView 回退页 `historyUrl` 与全量 dist 印记、收窄 `AgentHubGatewayClient` TLS 熔断范围并补 `cfClientSecret` 入 SHA-256 `flightKey`、Shizuku 失权原子撤防（拆 `ShizukuRuntimeProbe.kt`）、`EmbeddedPosixShell` 侧信道 `cwd` 与递归进程树清理（拆 `ProcessTreeReaper.kt`）；Windows 异步持久化窗口状态并延后最大化至 `uncloak_and_reveal_main`、拆取 `WM_POWERBROADCAST` 休眠唤醒看门狗并升级 `cookie 0.18.4`。
- Web 远端同步、偏好/草稿、洞察缓存、硬件遥测与渲染无障碍（`#42`、`#52`、`#53`、`#59`、`#72` 拆、`#80`、`#87`、`#99`、`#90`、`#94`、`#55`、`#76`、`#109`、`#107` 拆、`#48`、`#51`、`#57`、`#102`、`#148` 拆、`#149`、`#150` 拆、`#68` 拆、`#71`、`#91`、`#93` 拆、`#97`、`#112`、`#119`）：修复跨时钟围栏、短切标签误断流、保留 `2.10.6` `turnTransition` 快速中断、修正 `local-runner-merge` 零时间戳守卫与 404 业务码误拉黑整站、统合可空硬件遥测（含 `osmat-runner` 适配）并消除 SSE 遥测风暴；落地远端卡片 `memo`/rAF 批渲染、时间戳与通用复制、侧栏行记忆化、125% 缩放回底容差、听写防折叠、Ctrl+K 先筛后截双语化、Android Chrome UA 缩减兼容、设置页双栏骨架与原位 ARIA 语义修复。
- 服务端存储/仲裁/审查与 Harness/ACP/MCP（`#70` 拆、`#95`、`#104`、`#111`、`#115`、`#137` 拆、`#116`、`#120`、`#117`、`#43`、`#82`、`#89`、`#126`、`#132`、`#138`、`#85` 拆、`#141` 拆、`#61`、`#122` 拆、`#139`、`#145`）：`RepoArbiter` 按路径串行化并修复已删文件重建活锁；加固 Git Diff 解析（拆 `workspaceGitDiffClient.ts`）、版本门禁与浏览器 MCP 不确定回执（修正 Windows 入口判定）；SQLite 事务升级 v7、仅对约束类错误隔离毒丸（不吞 `SQLITE_FULL`）、损坏旧 JSON 改名备份与 `decodeBlob` 显式报错；Harness 补齐并行预取有界回收、事务化溢出压缩、树形截断、分词工具检索、分层技能与无副作用预览缓存（使用 `invalidateAll()` 保持记忆冻结契约）；ACP 归一化会话 ID/取消栅栏、拆离 `/v1/workspaces/register` 会话隔离与 `memory_manage` 精准脱敏；MCP 实现主目录/项目分层隔离与连接池加固（补 `notifications/initialized`、仅 404 重试、解耦单飞取消、探活 `pooled: false`）。

## [2.10.7] - 2026-12-23

### 2026-12-22 · Stitch 改动整合

- 统一普通命令、后台任务、Termux 和 ACP 的协作租约检查。后台任务按真实工作区隔离，仲裁读写复用路径与文件限制。工作树按重命名前后路径检查冲突，清理进程时等待退出结果。
- 子代理并发前校验参数、权限及重复调用，父任务接收审批暂停、护栏与检查点。长任务按完整轮次压缩，Android 裁剪历史时保留检查点。预览与实际运行共用会话日期和工具清单。
- 工作区目录和 Git 预览按限并发异步读取。修正路径选择与远端目录切换的迟到响应，补本机 Runner 离线发现和路径映射。浏览器保留默认本地网页操作与原生跳转，无效命令保留快照。
- 智能编辑支持模糊批量替换和混合缩进。QuickJS 宿主操作增加截止时间、写入取消检查、逐项记录和重放参数校验。
- 更新两套输入框、账号表单和侧栏控件的可访问名称、对比度、焦点和点击范围。侧栏按缩放后的指针位移调整宽度，切换工作站时方向键只移动焦点。
- 会话重连按当前分支恢复消息，保留原有中断处理。远端提问仅在确认送达后清除。启动摘要按需取回技能和检查点正文，切换目标时忽略过期响应。
- 桌面与手机按调用 ID、索引及当前分片归并流式工具参数。分享技能时，诊断记录也会清除原文。手机输入前重新检查实时界面，控件编号失效后要求重新观察。
- 单次运行中的审批依次展示，重复答复返回 409，同名工具调用跨会话时按审批 ID 区分。旧运行结束时取消排队请求。
- SQLite 升级到 v6，逐会话存储活动分支及工具授权。升级在同一事务中回填并更新版本。旧扩展数据损坏时回滚并报告错误，避免以空会话启动。

## 历史版本

- [2.7.6 至 2.10.6 版本](docs/CHANGELOG-2.7.6-to-2.10.6.md)
- [2.7.5 及更早版本](docs/CHANGELOG-through-2.7.5.md)
