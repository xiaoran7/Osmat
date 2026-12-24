# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

### 2026-12-23 · 工作区隔离、错误透出与目录浏览加固

- 隔离空工作区与本机文件错误透出：修复 `useProductStoreAux` 清空工作区后将空路径强转为 `undefined` 导致回落 `defaultWorkspaceRoot` 的泄漏；`OsmatContextSidebar` 与 `ContextWorkspaceFilesPanel` 不再回落显示 `hostCapabilities.workspaceRoot` 并提供明确未选择态；抽离 `productWorkspaceApi.ts` 与 `ContextWorkspaceFilesPanel.tsx`（满足 800 行门禁），使 `/v1/workspaces/files` 真实透出非 2xx/超时/断网错误且保持 `@` 补全与文件选择菜单容错。
- 远端超时、预览取消与目录导航恢复：为远端 `fetchSessionFiles` 补齐 `remoteRequestSignal(signal)` 30s 超时组合；文件预览支持加载占位与关闭/切目录即时中止本机及远端请求；`AgentHubRemoteFolderModal` 进入受限子目录失败时保留父目录可交互列表并接入 `useImeCompositionGuard` 防 CJK IME Enter 误提交；`browseProductDirectory` 遇 `permission_denied` 保留服务端 `parentPath`；抽离 `composerWorkspaceSelection.ts`，仅在 `selectWorkspacePath` 返回 `ok: true` 后清理 `remoteLaunchTarget` 并关闭菜单。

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

## [2.10.6] - 2026-12-22

- Windows 本机试用版支持单独构建和归档，使用 `--windows-only` 只更新 Windows 产物。
- 2026-12-22 Windows 构建及 ZIP 根目录补齐桌面和开始菜单快捷方式引用的 `icon.ico`，主窗口创建及托盘恢复时补设应用大图标。
- 2026-12-22 本地和工作站对话保留 Markdown 中的 Windows 文件链接，支持尖括号、空格、中文和行号。在文件所在电脑的 Windows 客户端可直接打开常见文档，右键或下拉菜单可选择打开方式、另存为、复制路径或文本、在资源管理器中定位。其他设备可查看和复制路径。
- 2026-12-22 修复工作站会话启动后立即停止的竞态。创建回执前可以点停止，按会话和轮次防止重复中断。迟到的启动回执和 Codex 中断记录按对应轮次处理，避免旧提问出现在下一轮回复末尾，或因空历史再次连接预览。停止后，未闭合的 Markdown 代码块保留已有内容并结束"生成中"提示。
- 2026-12-22 隔离浏览器接受 `codePoints` 数组，在本机按 Unicode 码点组装文本，填写后从页面读回并返回 `exactMatch`。浏览器与桌面输入均拒绝空字符，避免错误工具参数破坏已有内容。
- 2026-12-22 Windows 本机执行器增加 Codex CLI 用户级注册、修复和移除。启动时按版本更新已启用的控制组件。Runner 按工作目录读取生效配置，尊重同名 HTTP 服务和禁用设置，支持相同 Codex 主目录的本机共享连接。检测连接时读取选中会话实际加载的工具，分项显示本机桌面和浏览器状态。
- 2026-12-22 Windows 桌面输入拒绝遗漏文本、错误按键模式和无效鼠标按键。隔离浏览器支持长页快照续读、滚动和过期快照检查，按指定路径、Windows App Paths 和常见安装目录查找 Chrome 或 Edge。
- 2026-12-22 补充 Windows 普通 Codex CLI 的用户级控制服务接入方式。工具说明区分隔离浏览器和已有登录会话，提示精确填表时按码点输入并核对结果。浏览器回归测试覆盖连续五个汉字的填写、点击和跨标签页读回。
- 2026-12-22 Windows 内置 Runner 在新建和恢复独立 Codex 会话时加载 Osmat 桌面和浏览器工具。执行器卡片可以分别检测两项连接并重试。锁屏、会话断开和窗口无法激活时返回具体原因。隔离浏览器支持页面读取、截图、填表和多标签页，进程退出后可在原会话重新打开页面。

## [2.10.5] - 2026-12-21

- 新增 Osmat 云端平台网关前端模式（`VITE_OSMAT_PLATFORM_MODE=gateway`）与轻量 Nginx 镜像（`deploy/platform-web.Dockerfile`、`deploy/nginx/osmat-platform-web.conf.template`），以 `@osmat/web` 单一源码重构 `platform.example.com` 云端控制台，保持后端 Remote v3 网关协议、Cookie 白名单、SSE 零缓冲、WebSocket 升级与桌面端/手机端/Runner 零中断兼容。
- 新增 `PlatformGatewayShell`、`PlatformAccountPanel` 与 `PlatformDevicesAndAuditPanels`，提供 Osmat 原生账号登录与管理员初始化门控、找回密码、`/verify-email` 与 `/reset-password` 路由、头像与工作区切换、活跃网页会话撤销、一次性设备绑定码与设备撤销、浏览器 Web Push（`/sw.js` 与 `/v1/push/*`）、安全审计日志与 PWA `manifest.webmanifest`。
- 在 `platform-gateway` 模式下跳过本机 Hub 与本地插件探测，自动选定首个在线工作站作为新建会话目标，按云端远控场景精简侧栏、命令面板与设置项，并将静态资源路径按构建基址归一为根相对路径。

## [2.10.4] - 2026-12-21

- 修复 Codex 接管与释放反馈。工作站排队、桌面占用、等待线程关闭和最终回执分阶段显示，等待时可随时停止。接管成功后原消息保留供手动重试，切到同一线程已有的控制记录时一并保留。
- 修复控制权变更早于指令回执时等待被意外取消，以及完成释放后无法再次接管的问题。释放阶段禁止空闲目录记录提前覆盖工作站状态。
- 修复较早的会话查询迟到时覆盖最新控制权，以及切换控制权期间按回车将草稿误送入队列的问题。本机和工作站对话展开更早的历史时保持当前消息的屏幕位置。

## [2.10.2] - 2026-12-21

- Android 从本机或工作站对话切到后台时，将当前工作台移入 312 × 468 dp 小窗，屏幕空间不足时按可用范围缩小。可在窗内返回首页、切换会话、新建对话和发消息。左右拖到边缘收起，点击把手原地恢复。移除简化进度卡、全屏入口和对话内的悬浮权限提示。
- 修复查看工具和思考时，新调用、输出刷新及会话重新排版把阅读位置拉到底部的问题。展开列表后保留已有行，手动回底或发送消息后恢复跟随。
- 本机和工作站共用工具步骤与文件变更面板。命令、参数和输出分区显示，思考内容复用回复的 Markdown 渲染与代码块操作。

## [2.10.1] - 2026-12-20

- Codex 空闲会话接管入口固定在对话上方。接管前复查工作站代次、桌面活动、同一线程的绑定、审批和待答问题，本机直连跳过列表缓存。复用已有控制权，网关排队后按指令编号等待回执。工作站启动时识别正在监听的本机 Codex 共享服务。独立 Codex 仍持锁时最多等待 90 秒，持锁端退订后自动重试，支持取消。
- Android 悬浮条和展开卡片固定尺寸。会话列表显示本机和远端对话标题及当前进度，遵循工具活动显示偏好。支持滚动选取、就地切换详情、打开完整对话再返回。悬浮条、卡片和对话工具栏跟随应用的明暗模式和强调色，切换主题保留列表位置，手机自动化截图时临时隐藏完整对话。
- Android 任务完成和审批提醒在前台播放通知音，后台使用 `osmat_alerts_v3` 渠道，按任务和推送回执去重。恢复浏览器和 Windows 窗口聚焦时的系统通知抑制。

## [2.10.0] - 2026-12-20

- 修复 Codex 会话续写后只见首条提问的问题。内嵌 Runner 同步 AgentHub `0096b02`，按线程合并新旧文件名的记录，文件监听通知到达时立即检查新分段。各段共享 32 MiB 读取额度，短续写也能保留首段中间的回复。
- 远端提问改为等宽左对齐的单选或多选列表，推荐标记、路径和说明分层显示，提交保留原始选项值。单张提问卡固定回答框和提交按钮，多张卡片或审批同时出现时可从选项区域滑动整列。
- 本机和远端短会话从标题栏下方开始排版，修复首条消息贴在输入框上方的问题。

## [2.9.9] - 2026-12-19

- 代码审查修复（`a95efaf..265b7fd`，收敛 1 P0 / 12 P1 / 29 P2 / 20 P3）：
  - 服务端、网络与安全：`routes-product.ts` 对 `bootstrap` `ETag` 动态字段改用 SHA-256 16 位十六进制哈希并在 `cacheKey` 追加 `fastMode`，修复中文/非 Latin-1 路径或分支触发 `ERR_INVALID_CHAR` 500 及异步压缩回调未捕获崩溃（P0）；为会话 `ETag` 追加进程启动 nonce 与 `encodeURIComponent(sid)`，删除会话时清理 `JsonResponseCache` 槽位；`product-store.ts` `createSession`/`bumpSessionRevision` 改用单调递增全局 `revision`；`http-perf.ts` 为 `writePayload` 补 `res.headersSent` 检查与 `try/catch`、`JsonResponseCache.send` 延后扣减 `totalBytes` 至 `buildPayload()` 成功后、按 token 解析 `Accept-Encoding`、`.wasm` 使用 `BROTLI_MODE_GENERIC`、忽略大小写剥离 `x-osmat-no-compress`；`routes-v2.ts` 移除 `fetchImpl = fetch` 默认值使 `createProxyAwareServerFetch` 生效；`http-security.ts` 为 `readJsonBody` 叠加不可重置总超时上限；`routes-magpie-plugin.ts` 在 `sendMagpieError` 优先处理 `HttpPayloadError`；`outbound-http.ts`/`agenthub-client.ts` 将 Tailnet `keepAlive` 限定 `GET`/`HEAD`、设连接池空闲超时、复用 socket 失败先走 `forceFreshSocket` 重试一次且退避改用可中断 `delayWithAbort`；`local-runner-direct.ts`/`routes-agenthub-v3.ts` 写命令成功后递增 `snapGeneration` 清空缓存、比较 light/live 新旧时间戳、仅 `osmat_snapshot=1` 跳过 `/api/snapshot` 并提前注册 `res.once('close')`（`finally` 解绑）；`ssrf-fetch.ts` 补解压 `maxOutputLength` 与背压；`quickjs-runner.ts` 修复补池 ABA 与 `dispose` 定时器清理；`deploy/hub.Dockerfile` 补 `NO_PROXY=localhost,127.0.0.1,::1` 并将代理/Happy Eyeballs 参数迁至 `CMD`；`http-resilience.ts` 裁剪空白 `Retry-After`；`wire-client.ts` 不再重试响应头超时并为 `headerTimer` 补 `.unref?.()`。
  - Web 状态、预加载与缓存：`remoteStreamGuard.ts` 为 `401/403` 暂停增加 `45 s` 重探上限且无鉴权头不无限挂起，`productAndroidBridge.ts` 令牌轮换派发 `osmat:hub-token-ready`、仅 `entries` 非空时删 overlay 副本、为 `writeBootstrapSwrSnapshot` 补 1 h 刷新并在 `setItem` 后更新去重值；`agentHubPreload.ts`/`useAgentHubStore.ts` 修复 `preserveHttpCursor` 覆写 `fetchedAt`、`waitInFlight` 返回真实提交状态并收紧早退条件、统一 `inFlight` `{ promise, controller, kind }` 取消与 `drain()` 去重、单次 `JSON.parse` 预分类 `accept()` 帧并补全 `estimateEventsBytes` 估算；`SidebarAgentHubPanel.tsx` 改 `onFocus` 防抖、补 `onBlur` 取消并移除 `onTouchStart` 0 延迟预热；`agentHubHistory.ts` 收紧跳过 `/v3/remote/events` 条件避免吞掉 reset；`useSharedDraft.ts` 监听 `storage` 事件并在 `enabled` 切换/`reconcile()` 前重读；`remoteSessionTitles.ts` 跨 `await` 重新 `peek()` 并校验内容；`productSseClient.ts` 严格校验 `/^\d+$/` 事件 ID 并延后至解析后回调，续接流补非终态 EOF 与 `429`/`5xx` 重试（游标前进重置连续失败计数）；`useProductStore.ts`/`useProductStoreAux.ts` 使 `online` 跳过 1 s 节流并拆分纯 `pruneCachedSessionEntries` 跟踪新建/流式/已删会话；`useDovetPluginStore.ts` 删频道同步清理 `pendingPages`；`tauriHostBridge.ts` 打开 overlay 时保留 `.ah-timeline-list` `removedNodes` 扫描；`AgentHubMainStage.tsx`/`useChatViewportStage.ts` 展开更早对话时保留 `scrollTop` 并在 `historyStart` 缩小时退出 follow 态；`MarkdownCodeAndBlocks.tsx` 将高亮缓存上限对齐 `24_000` 且不缓存 `null`；`notificationsBridge.ts`/`uiPreferences.ts` 移除三向循环依赖 re-export。
  - UI、CSS 与构建：将 `.dovet-picker-*` 迁入 `remote-timeline-composer.css`；`.osmat-disclosure-body` 补 `align-self: stretch; width: 100%; min-width: 0`；`OsmatRemoteSidebar.tsx`/`remote-shell.css` 移除钳死宽度的 `minWidth`/`maxWidth` 并改用 `padding-inline` 过渡；`mchose-glass.css`/`acrylic-and-backdrop.css` 将 `::backdrop` 移出 `:is(...)` 并把 `.dovet-msg-card` 纳入 `--mg-message`；`remote-modals.css` 将 `.remote-modal-card` 动画限定 `:not(dialog)`、取消 `.host-telemetry-dialog`/`.ah-image-lightbox` 离散退场避免闪现空壳、无 `:popover-open` 降级分支补 `translate: 0 0`；`agenthub-hub.css` 为 `.ah-diff-viewer-bar` 增补内边距避免裁切焦点框；`OsmatSettingsPage.tsx` 多入口重置 `drillDir`；`RemoteDesktopOverlayHost.tsx` 补全屏内联 `Suspense` fallback；`RemoteDesktopStage.tsx` 仅 `!frame.unchanged` 更新 `emaRttMs` 并使用独立退避定时器；`AgentHubActivityGroup.tsx`/`AgentHubToolCard.tsx`/`AgentHubTurnDiffRollup.tsx` 延迟至收起 `transitionend`（或降动效）重置状态并卸载大 DOM；`ContextHostTelemetryCard.tsx`/`MagpieStage.tsx` 为 `scaleX` 补 `Number.isFinite` 与 `0%` 归零守卫；`vite.config.ts` 将 `pruneRedundantKatexFonts` 迁至 `generateBundle`（`enforce: 'post'`）并按族名+字重匹配。
  - Android 原生与文档：`FloatingSessionWindow.kt` `show()` 补 `resumeTimers()`、`close()` 在宿主非 `STARTED` 时补 `onPause()`/`pauseTimers()`，`MainActivity.kt` 补 `onStart()` 恢复；`EmbeddedPosixShell.kt` 在 `pb.start()` 前增加可取消 `Semaphore(4, true)` 避免 `>= 5` 并发占满 `ioDrainPool`；`RemoteWorkMonitor.kt`/`OsmatWorkOverlayManager.kt`/`OsmatKeepAliveService.kt` 回退 `30 s` 轮询退避至 `5 s`（待原生 SSE 直推状态后再启用）、移除 `lateinit var job` 并在 `bind()` 切换网关时取消旧 `decideJobs`；`NativeAgentHubKeepAliveStream.kt` 将 `HEARTBEAT_INTERVAL_SEC` 降至 `10 s`、重连恢复后立即向 `subscribers` 补发心跳、将 SSE 注释/溢出帧/存活 `>= 10 s` 计为健康并对非 2xx 与断连统一应用 equal jitter；`DynamicBackdrop.tsx`/`SettingsBackgroundSheet.tsx` 在 Android 回环运行时直接使用移动壁纸并补 `onError` 回退；`LoopbackV2Routes.kt` `respond()` 补 `omitBody = req.method == "HEAD"`，`LoopbackHttpCodec.kt`/`LoopbackControlServer.kt` 将 `handled + 1 < MAX_KEEPALIVE_REQUESTS` 纳入 `canKeepAlive`、合并并按逗号拆词解析 `Connection` 并区分 `HTTP/1.0`；`SessionStoreSupport.kt` 删除未使用 `messageToJson`；校准下方 Phase 0–3 4 处细节措辞。

- 全面性能优化与反馈优化（Phase 3 — 转场动效体系、触感反馈与资源体量瘦身）：
  - 动效令牌与 `prefers-reduced-motion` 门控：`cds-tokens.css` 增补 `--dur-fast/base/slow` 与 `--ease-sheet`；`ux-v269.css` 将 `--osmat-btn-transition` 中的 `transform` 迁入 `no-preference` 并复用 `--ease-spring`；`product-motion.css` 将 `.sidebar-new-chat-btn:hover` 上浮限定于 `@media (hover: hover) and (prefers-reduced-motion: no-preference)`；`icon-motion.css` 排除 `:disabled` 图标激活；`remote-modals.css`、`remote-shell.css`、`remote-timeline-composer.css`、`product-v2.css`、`context-sidebar.css`、`shell-settings-v26.css`、`mchose-glass.css` 将位移/弹跳入场统一门控在 `no-preference`（减弱动效下保留短淡入或静态态）。
  - 顶层浮层、折叠展开与视图转场：`remote-modals.css` 为全站 `<dialog>`、`::backdrop` 与 `[popover]` 帮助气泡接入 `@starting-style` + `overlay` + `transition-behavior: allow-discrete` 进出场过渡并移除死规则 `.remote-modal-backdrop`；`cds-tokens.css` 为 `<details>`（`.remote-tool` / `.md-details` / `.ah-diff-file-item` / `.workspace-disclosure` / `.compaction-checkpoint`）补齐 `::details-content` 展开动画，并新增共享 `.osmat-disclosure-body`（`grid-template-rows` + `@starting-style`）接入 `AgentHubToolCard`、`AgentHubActivityGroup` 与 `AgentHubTurnDiffRollup`（采用首次展开 `hasOpened` 懒挂载，保持折叠态零多余 DOM 与 `inert` 键盘隔离，并移除行内 `transition`）；`remote-shell.css` 为桌面侧栏折叠增补平滑过渡（拖拽调整宽度期间 `transition: none`）并为 `.remote-drawer-backdrop.open` 补 `@starting-style`；`CdsSelect.tsx` 补 `data-placement` 修正向下展开方向；`ComposerSlashAndFileMenu.tsx`、`.ah-composer-popover`、`.msg-more-menu`、`.msg-action-row`、`.remote-scroll-bottom-btn` 与 `.timeline-find-bar` 补齐渐进过渡；`ux-craft.css` 为 `.ctx-cached-tab` 接入切换淡入；`OsmatSettingsPage.tsx` 与 `shell-settings-v26.css` 为设置分类切换与移动端/用量下钻返回接入零快照延迟的 `data-dir` 方向滑移/淡入（避免 `startViewTransition` 异步截帧拖慢连点）；`markdown.css` 在支持 `interpolate-size: allow-keywords` 时平滑展开长代码块；`ContextHostTelemetryCard.tsx` 与 `MagpieStage.tsx` 将进度条动画由 `width` 改为合成层 `scaleX`；清理 `product-v2.css` 死规则 `.live-tool-shimmer` 与 `dovet-stage.css` 过期玻璃规则（含 `.dovet-msg-card` 逐行 `backdrop-filter`），并在 `mchose-glass.css` 补全嵌套双层模糊剥离；在 `AGENTS.md` 登记渐进增强兼容基线。
  - 触感、复制与原生冷启动对齐：`interactionPhysics.ts` 透传完整语义触感类型；`notificationsBridge.ts`、`Primitives.tsx`（含 `SettingsSwitchRow`）与 `copyTextUniversal` 统一委托 `triggerTactileFeedback` 严格遵守触感开关；`AgentHubThinkingAccordion`、`AgentHubToolCard` 与 `FencedCodeBlock` 统一经 `copyTextUniversal` 复制、`1500 ms` 重置、卸载清理定时器与 `.is-copied` 状态；Android 返回键触感移至 JS `useMobileGesturesAndViewport.ts` 遵守开关；`MainActivity.kt` 按语义区分 API 30+ `CONFIRM`/`REJECT`、API 27+ `TEXT_HANDLE_MOVE` 与全版本 `LONG_PRESS` 并按系统深浅色初始化容器/WebView 与回退页底色（`#F7F9FC` / `#0E121B`），同步对齐 `win32_shell.rs` `WM_ERASEBKGND` 画刷色值。
  - 包体积、静态资产与运行时热点瘦身：在 `@osmat/harness` 拆分零依赖 `@osmat/harness/prefix-hash` 与 `./unified-diff` 子路径并声明 `"sideEffects": false`，移除 `apps/web/vite.config.ts` 强制全量打包 `osmat-harness` 的规则（同步配置 `vitest.config.ts` 别名），使首页不再预加载整包 harness；`vite.config.ts` 新增 `pruneRedundantKatexFonts` 构建钩子清理已有 `.woff2` 对应的冗余 KaTeX `.ttf`/`.woff`（保留 `KaTeX_Size3-Regular` 回退）并同步剔除 `vendor-katex-*.css` 对应 `url()`；将隔离样式 `dovet-stage.css`、`dovet-overlays.css` 与 `device-remote.css` 移出 `main.tsx` 按需随 `DovetStage`/`DovetPluginSheet`/`DeviceDetailSheet`/`RemoteDesktopStage` 加载（`RemoteDesktopOverlayHost.tsx` 懒加载 `DeviceDetailSheet`）；删除未引用 `apps/web/public/icons/osma-icon-512.png` 与死组件 `SidebarWorkstationSection.tsx`；Android `build.gradle.kts` `syncWebWorkbenchAssets` 排除桌面壁纸 `wallpapers/osma-desktop.webp`；`tauriHostBridge.ts` 跳过非元素节点与聊天正文/时间线子树 `childList` 扫描并消除临时数组分配；`useProductStoreAux.ts` / `useProductStore.ts` 为非 `browser-local` 模式下已加载的会话正文增加最近 10 个 LRU 裁剪（保留活跃/流式会话与元数据）；`useDovetPluginStore.ts` 限制锚点回溯最多 20 页并在删除频道时清理 `roomPages`/`unreadByRoom`；`quickjs-runner.ts` 新增 `120 s` 空闲 `.unref()` 驱逐并导出 `disposeQuickJsWarmPool()` 接入 `apps/server/src/index.ts` `shutdown()`；`product-sqlite-schema.ts` 增加 `wal_autocheckpoint = 1000` 并调优 `cache_size = -12000` / `mmap_size = 33554432`；`scripts/bundle-desktop-hub.mjs` 启用 `minify: true`；Android `RemoteWorkMonitor.kt` 在 `bind()` 切换或清空网关时取消在途审批协程（原 `30 s` 轮询退避因原生 SSE 尚未直推状态已于上述审查修复中回退为 `5 s`）；`MagpieCloudGatewayClient.kt` 与 `EmbeddedPosixShell.kt` 改用启用 `allowCoreThreadTimeOut(true)` 的有界 `ThreadPoolExecutor`（闲置自动回收到 0 线程）。

- 全面性能优化与反馈优化（Phase 2 — 网络压缩与弱网极致稳定性）：
  - 服务端压缩、条件缓存与请求体治理：`http-perf.ts` 补 `.wasm` 静态压缩、RFC 9110 `Accept-Encoding` `q` 权重解析、`If-None-Match` 列表/通配符/弱比较、`>= 64 KiB` 负载异步离线程 `brotliCompress`/`gzip`、`x-osmat-no-compress` 跳过机制（用于 `routes-agenthub-v3.ts` `/desktop` 已压缩 JPEG base64 帧）、`JsonResponseCache` 真 LRU 刷新与 `16 MiB` 字节上限；`http-security.ts` 将 `readJsonBody` 改为分片间空闲超时、支持 `Content-Encoding: gzip/br/deflate` 解压（带 `maxOutputLength` 防压缩炸弹）并在 `isApiTokenAuthorized` 放行 `/v1/plugins/dovet/stream` 查询令牌；`apps/server/src/index.ts` CORS 放行 `Content-Encoding`；`routes-product.ts` 补齐 `bootstrap` ETag 遗漏字段（`fastMode`、分支、ADB/驱动状态、发现端点/错误码与工作区路径签名）。
  - 连接复用、代理与退避抖动：`outbound-http.ts` 为非代理直连新增 `keepAlive` HTTP/HTTPS 连接池并去重大小写 `accept-encoding`；`agenthub-client.ts` 对正常 Tailnet 请求启用连接复用（仅 `forceFreshSocket` 重试走新 socket）；`packages/plugins/src/http-resilience.ts` 增补 `408/429/529` 与 `computeRetryDelayMs`（支持 `Retry-After` 与指数退避 + equal jitter），接入 `fetchWithIdempotentRetry`、`agenthub-client.ts` 与 `wire-client.ts`；`wire-client.ts` 补全瞬态网络错误码并显式设置 `Accept-Encoding: identity`；`routes-v2.ts` 与 `routes-product-runtime.ts` 补接 `createProxyAwareServerFetch`；`deploy/hub.Dockerfile` 增设 `NODE_OPTIONS="--use-env-proxy --network-family-autoselection-attempt-timeout=500"`。
  - Web 弱网与 SSE 韧性：新增 `remoteStreamGuard.ts` 在不修改 `vendor/agenthub` 的前提下为 `followContentStream` 包装 `25 s` 连接头超时（收到响应头即清除）、`401/403` 暂停重连（待 `osmat:hub-token-ready` 或凭据变更恢复）与重连微抖动；`agenthubRemoteClient.ts` 为 `fetchRemoteJson` 补 `30 s` 默认超时并将 `/sessions` 超时从 `12 s` 提至 `22 s`；`dovetPluginClient.ts`（`20 s` / 上传传输 `60 s`）、`magpiePluginClient.ts`（`15 s`）、`remoteDesktopClient.ts`（`15 s`）补全超时；`productSseClient.ts` 为 `/v1/runs/stream` 与续接流补连接头超时、`45 s` 空闲 watchdog、`id:` 游标解析与异常断流最多 2 次抖动续传，并为 `abort`/`active`/`truncate` 补超时；`useProductStore.ts` 增补 `online` 监听与 `1 s` 冷却；`RemoteDesktopStage.tsx` 基于 EMA RTT（`>900 ms` 降档、`<400 ms` 恢复）自动降质并扩展异常退避重连至 6 次；`viewPreloader.ts` 同步门控 `saveData` 与 `slow-2g/2g/3g` 下的 Priority 1 设置页预热。
  - Android 传输韧性：`LoopbackControlServer.kt` 与四个子路由器（Magpie/Dovet/SessionAndRun/V2）恢复非流式 JSON 路由 HTTP/1.1 Keep-Alive；`LoopbackHttpCodec.kt` 放行 `If-None-Match` 并支持 `writeSseEventWithId(..., flush = false)` 配合 `LoopbackSessionAndRunRoutes.kt` 批量单次 `flush()`；`DovetHttpTransport.kt` 正常 2xx 完成时保留连接池；`AgentHubGatewayClient.kt`、`NativeAgentHubKeepAliveStream.kt` 与 `PhoneDirectWireClient.kt` 对 SSE 显式设 `Accept-Encoding: identity`；`NativeAgentHubKeepAliveStream.kt` 改为收到真实帧/注释/存活后重置退避、增补 equal jitter（覆盖非 2xx 与建连后断连），并在上游断连期间停止向 WebView 发送合成 `: keepalive`。

- 全面性能优化与反馈优化（Phase 1 — Session 毫秒级切换、轻量预加载与缓存瘦身）：
  - 远端预加载与去冗余：`agentHubPreload.ts` 增加 `12 MiB` 字节估算上限、`concurrency = 2` 并发池、`saveData` 门控、`warm()` 意图预热、`waitInFlight()` 复用在途请求（点击正在预加载的会话不再 `abort()`）、`cachePreparedTranscript()` 回写折叠结果（A → B → A 零重折）及 `accept()` 轻量帧预筛；`agentHubHistory.ts` 预加载跳过 `preview` 命令与 `500 ms` 休眠、支持 `priority: 'low'`、当全局游标与 `resume.transcript` 与本地流帧均未前进时跳过 `/v3/remote/events`、热缓存命中时跳过导致二次 `reconcile` 的本机反弹；`remoteSessionTitles.ts` 限制单端点最多探测 12 个候选、本机直连走 `snapshotOnly: true` 并将结果回写缓存；`agenthubRemoteClient.ts` 对 `extractReadyRunnerIds`/`extractSnapshotBindingUpdates` 补快速子串门控避免无谓全量 `JSON.parse`；`useAgentHubStore.ts` 接入在途预加载复用、`1 s` 唤醒防抖冷却、记忆化 `activePendingApprovals` 并移除冗余 `runners` 依赖。
  - 侧栏与渲染解耦：`SidebarAgentHubPanel.tsx` 为远端会话行挂载悬停（`70 ms`）/聚焦/触摸意图预热（`preloadAgentHubMain` + `warmRemoteSession`）并对搜索词使用 `useDeferredValue`；新增 `AgentHubComposerDock.tsx` 隔离 `promptDraft`/`useSharedDraft`/`useDraftPersistence`，消除远端打字时整个 `AgentHubMainStage` 与消息卡片重渲染；`AgentHubMainStage.tsx` 为 `codexDisplayItem` 加 `WeakMap` 缓存、按轮次缓存 `buildTurnRenderBlocks`、稳定乐观重试/关闭回调，并复用 `readHistoryStart` 增加 `24` 轮尾部窗口切片；`MarkdownView.tsx` 与 `MarkdownCodeAndBlocks.tsx` 补有界模块级 LRU（256 / 128）；`useSharedDraft.ts` 消除逐键同步 `localStorage` 读写并记忆化返回值。
  - 服务端、本机与 Android 读路径：`product-store.ts` 将 `MAX_HOT_SESSIONS` 从 `128` 降至 `32`、引入每会话独立 `sessionRevisions` 并在 `deleteSession` 清理 `sessionEpochs`/`sessionRevisions`；`routes-product.ts` `GET /v1/sessions/:id` 改为先验每会话 revision 与 ETag/304 再惰性加载正文（同步覆盖 `branch=active`）；`local-runner-direct.ts` 为 `fetchLocalSnapshotLight` 增加 `2 s` TTL 与单飞去重并在携带 `(provider, providerSessionId)` hint 时跳过阻塞 `/api/snapshot`；`routes-agenthub-v3.ts` 对 `/sessions` 与 `/hello` 并行预取本机状态，并联合 `agenthub-client.ts` 将客户端断连信号透传至非合并上游 GET；`local-runner-merge.ts` 将 `mergeDedupedRemoteSessions` 从 O(N²) `unshift + reindex` 改为 O(N)；`productApiClient.ts` / `useProductStore.ts` 将 `fetchProductSession` 超时提至 `12 s` 并支持切换中断前序请求；Android `SessionStoreSupport.kt` / `LoopbackSessionAndRunRoutes.kt` / `productAndroidBridge.ts` 支持 `/v1/sessions?summary=1`、移除 `sessionRecordToJson` 重复的 `messages` 副本、单次解析 `argumentsJson`、`syncAndroidSessionOverlay` 不再向 `localStorage` 重复写入全量 `entries`（同步更新 `android-agent-parity.test.ts`）并对 `writeBootstrapSwrSnapshot` 去重写入。

- 全面性能优化与反馈优化（Phase 0 — P0 止血与低风险修复）：
  - `packages/plugins/src/wire-client.ts`：将 `WIRE_HEADER_TIMEOUT_MS`（90 s）改为响应头到达后在 `finally` 中清除，避免总耗时超过 90 s 的正常流式模型回合被误杀（流式体继续由 `WIRE_SSE_IDLE_TIMEOUT_MS` 守护）。
  - Web 渲染与记忆化：`useRemotePromptQueue.ts` 与 `useDovetPluginStore.ts` 补齐 `useMemo`/`useCallback` 与稳定空数组常量（解除 `useAgentHubStore` 根部记忆化击穿）；`App.tsx` 将 `readPersistedStageState()` 改为惰性 `useState` 初始化，避免每次重渲染同步读盘解析。
  - 动效与无障碍修复：修正 `DovetStage.tsx` 与 `DovetPluginSheet.tsx` 无效的 `.spin` 类名为 `.is-spinning`；`TimelineToolGroupCard.tsx` 原生 `ThinkingBlock` 折叠时保持正文节点挂载并补 `aria-hidden`（与远端 `AgentHubThinkingAccordion.tsx` 对齐）；`remote-modals.css` 为 `.helptip-popover` 改用独立 `translate` 关键帧与 `backwards` 避免覆盖内联居中/夹紧 `transform`；`useBottomSheetPhysics.ts` 修复弹回重播入场动画与滑出关闭 1 帧闪回；`acrylic-and-backdrop.css` 为打开设置页时的主控台隐藏补齐 0.18 s 交叉淡出；`ProductToastViewport.tsx` 保持 `aria-live="polite"` 容器常驻。
  - 网络与同步边界修复：`agenthubRemoteClient.ts` 生效 `requestRemoteV3Json` 的 `timeoutMs`、改用 UTF-8 字节计数判定 `keepalive` 60 KiB 阈值（避免长中文越界 64 KiB）、对齐 `fetchSessionEventsSince` 的 `pageLimit: 1000`；`productApiClient.ts` 用 `AbortSignal.any` 合并外部信号与超时；`useProductStore.ts` 消除跨会话切换时重复调用 `reattachActiveSessionRun`；`ssrf-fetch.ts` 恢复默认 `Accept-Encoding: gzip, deflate, br`；`apps/server/src/index.ts` CORS 放行 `If-None-Match`；`http-security.ts` 请求体超限统一抛出 `HttpPayloadError(413, 'payload_too_large')`。
  - 原生待机能耗：`MainActivity.kt` 在 `onStop()` 且非浮窗/配置变更时条件调用 `webView.onPause()` / `pauseTimers()`；桌面端 `hub_auth.rs` 与 `runner_runtime.rs` 看门狗在稳定空闲/健康时将轮询间隔阶梯退避至 `5 s -> 15 s -> 30 s`（`external_running` 状态保持 `5 s`）。

- 清理未使用的远控资产、死代码与非测试源码硬编码：
  - 移除未被引用的 `apps/web/public/vendor/openuu/`（约 2.78 MiB）与 `deploy/openuu-relay/`；精简 `useRemoteDesktopStore.ts`（仅保留详情与远控浮层开关状态）、移除 `packages/protocol/src/device-telemetry.ts` 中 6 个未使用的客户端路由配置类型、移除 `RemoteDesktopStage` 未使用 `remoteDesktop` prop 与 `context-sidebar.css` 未使用 `.ctx-host-openuu-line` 规则。
  - 修复 `apps/server/src/routes-product.ts` 未配置 FCM 时硬编码返回 `osmat_alerts_v2` 的回退（改为复用 `OSMAT_FCM_CHANNEL_ID`）；`scripts/bundle-desktop-hub.mjs` 缺少 `apps/server/package.json` 版本号时改为直接报错而非静默回退 `2.6.2`；修正 `quickjs-runner.ts`、`RemoteDesktopOverlayHost.tsx` 与 `device-remote.css` 过期注释。
  - 清理硬编码模拟盐值与私有域名/路径：`packages/mobile-bridge/src/closed-loop-pipeline.ts` 改用进程内随机 `sessionSalt`；`apps/web/src/lib/clientRelease.ts` 改为读取 HTTPS 环境变量 `VITE_OSMAT_RELEASE_BASE`（默认 `/releases/osmat/`，同步更新 `client-release.test.ts` 并移除 `MarkdownMath.tsx` 因启用 `vite/client` 类型而冗余的 `@ts-expect-error`）；清空 `DOVET_DEFAULT_SERVER_URL`、`DovetGatewayClient.DEFAULT_SERVER_URL` 与 `DEFAULT_DOVET_PUBLIC_CONFIG.effectiveServerUrl` 的硬编码域名，并移除 `dovet-plugin-store.ts` 的硬编码本机路径（改由 `OSMAT_DOVET_CONFIG_PATH` / `DOVET_CONFIG_PATH` / `~/.config/dovet/config.json` 或设置页提供）；移除 UI、服务端与脚本中的 `platform.example.com` / `clip.example.com` / `demo-host*` / 私有工作区路径硬编码（设置页摘要与用量来源改为展示实际配置的网关主机名，缺省回退 `AgentHub`）。
  - 补齐配置守卫与边界修复：`scripts/release-sync.mjs --build-all` 启动前校验 `VITE_OSMAT_RELEASE_BASE`（支持环境变量与 `apps/web/.env*`，可传 `--allow-relative-release-base` 显式保留相对路径）；`deploy/hub.Dockerfile` 增加 `ARG VITE_OSMAT_RELEASE_BASE` 支持 `--build-arg` 注入；`apps/server/src/routes-dovet-plugin.ts` 修复未配置 `effectiveServerUrl` 时 `/v1/plugins/dovet/probe` 携带覆盖 `serverUrl` 仍复用已有 `authCode` 的隐患（与 Android `DovetGatewayClient` 对齐，补充回归测试）。
- 按源码实证全面清理与校准项目文档（`AGENTS.md`、`README.md`、`TODO.md`、`docs/00`–`12`）：
  - 修正远程操控描述：当前 `RemoteDesktopStage` 实际经已鉴权 `osmat-runner` 隧道（`POST /v3/remote/runners/:id/desktop`）传输 JPEG 增量帧；移除源码中不存在的 `moonlight://`/`rdp://`/`rustdesk://` 外部 URI 逃生舱与 `1.8s` 探测超时描述。
  - 修正多项与源码不符的技术细节：`sealSkillShareBundle` 为 Base64 可读载荷 + 键控 MAC 的模拟封装（非真实端到端加密）；`quickjs-runner.ts` 为零 Atomics 中断回调（非 `SharedArrayBuffer`），工具配额默认 24 / 上限 64；`hermes-cloud` 当前仅注册清单（无 `herald-push/v1` 运行时客户端）；`WorktreeSlotManager` 仅分配持久化 `portOffset`（不自动注入 `OSMAT_PORT_OFFSET` / `CARGO_TARGET_DIR` / `GRADLE_USER_HOME`），并补齐 `GET /v1/collab/slots`、`GET /v1/collab/leases` 与 `POST /v1/arbiter/shell` 文档；修正 `OSMAT_DATA_DIR` 默认值（`OSMAT_HOME` 或 `~/.Osmat`）、默认外观（纯色不透明 `solid`）、`OsmatKeepAliveService` 默认关闭常驻通知（`DEFAULT_PERSISTENT_KEEPALIVE = false`）、Dovet 代理上传上限（Node `64 MiB` / Android `32 MiB`）、`clientRunId` 幂等键（`(clientId, clientRunId)`）及 `check:lines` 对 CRLF 的警告行为。
  - 更新 `docs/00-INDEX.md` 基线至 `v2.9.8`、`README.md` 分册范围至 `01–12`、补齐 `docs/06` `v2.6–v2.9` 演进、重写去矛盾的 `docs/11` 并去除硬编码私有域名、清理 `TODO.md` `P1` 中两项 `v2.6.7` 已完成条目；在 `AGENTS.md` 补充 `vendor/agenthub` 工作区锁、`release-sync.mjs` 的 `patch <= 9` / 串行构建约束及 Osmat "发包" 经 Dovet `"Osmat"` 会话交付 ARM64 正式 APK 的约定。

## [2.9.8] - 2026-12-18

- 修复长会话在工具调用时停止跟随输出的问题。贴底时由应用负责滚动，上翻后保留浏览器的阅读锚点。
- 设备互传支持按消息和屏内偏移恢复阅读位置，按服务隔离频道、草稿和在途请求。修复翻页期间撤回的消息重新出现、特殊频道名触发报错的问题。默认跟随时保留最近 40 条，主动展开历史后按展开范围更新。
- Android 已安装的 Termux 在后台检查和修复包管理脚本，启动时可继续使用现有 shell。
- 修复聊天草稿快速重载丢字、清空后同步又填回旧内容、手机上翻折叠正在输入的编辑框。长对话展开后同步和重载保留已展开的历史。查找、导出当前对话仅操作可见的本地会话。
- 设备互传按频道保留输入和阅读位置。加载更早记录时保留并发收到的消息，刷新时合并已加载的历史。终端输出完成后尊重上翻位置。
- 修复手机和桌面上翻后被 Runner 同步、流式输出或重载拉回底部的问题。历史分批到达时保留阅读位置，本地会话补入用户消息时也能继续阅读。手动滚到底部、点击"回到底部"或主动发送时恢复跟随。

## [2.9.7] - 2026-12-18

- 将 2.9.6 真机联调通过的归档同步、Gemini 多级路由和内置 Termux 修复纳入 Windows、Android 与云端 Hub 统一发布。配套 AgentHub 2.8.80 提供跨端归档和委派答复续读。
- Android ARM64 和 x86_64 的版本码分别为 20970、20971。

## [2.9.6] - 2026-12-18

- 桌面先显示本机缓存，读到本机会话列表后再同步工作站归档。修复启动时旧缓存把手机已恢复的会话重新归档的问题。
- Android 首次解压和覆盖升级时修正内置 Termux 的 `pkg`、`termux-change-repo` 脚本路径，保留已有软件包、用户目录和脚本中的其他内容。
- 桌面与 Android 调用 Gemini 协议时保留网关的完整模型 ID，修复多级路由丢失首段后返回 404 的问题。真机与模型用量记录见 [TODO.md](TODO.md)。
- vivo ARM64 真机和 Windows 隔离网关联调通过归档、委派、断线续读和记忆恢复。配套 AgentHub `cb419df` 解决重新接入时重复返回上一条答复的问题。
- AgentHub `2.8.80-712016c` 已上线。手机 2.9.6 与桌面 2.9.5 在正式网关验证了归档标记双向同步和委派答复续读，详见 [验收记录](TODO.md)。

## [2.9.5] - 2026-12-18

- 修复启动配置晚到、旧历史覆盖实时回复和无 ID 记录裁剪引起的正文闪动。工作站与本机会话按实际消息高度恢复阅读位置，保留展开的工具详情。
- Runner 标记受条数和体积限制的目录。侧栏将部分结果合入现有列表，保持 Agent 筛选，等本机目录确认后再展示缺少标题和时间的空闲绑定，避免已归档会话短暂出现。
- Windows 先读本机工作站，后台合并云端会话。Hub 优先使用同一绑定中已确认的内网 HTTPS 地址，读取遇到网络故障时切回公网。断线时保留正文和离线工作站，即使游标为零也能恢复。

- 解决归档回执晚到时覆盖手机恢复结果、切换账号时上传互相阻塞及旧修改重复补发的问题。
- 桌面按当前分支恢复已发现的可用工具，Android 在检查点记录工具顺序。两端压缩时保留首条任务摘要与最近 3 个工作站会话的续读信息。项目指令变化后，桌面提示词预览与运行共用缓存判断。
- 工作站委派区分网关排队和实际接单。网关支持按命令 ID 查询建会话前的拒绝、失败和结果未明。提交超时后保留查单信息。真机、实网和模型缓存验收步骤见 [TODO.md](TODO.md)。

- 桌面与手机按账号同步工作站会话和本机镜像的归档标记，支持批量操作、离线补发和撤销。连接同一 Hub 的客户端回到前台时刷新会话摘要。
- Osmat Agent 默认由模型决定步骤、委派和结束时机。桌面、ACP 与 Android 按需加载工具，记忆支持关键词读取。子任务单独维护上下文和记忆。
- 增加"设置 → 对话与交互 → Osmat 上下文"，可选自动压缩阈值和保留轮数。`context_checkpoint` 可检查用量、查找原文、折叠输出或写入阶段摘要。`/compact` 在本地执行。溢出时仅在压缩有效后重试一次。
- Anthropic、OpenAI Responses、Chat Completions 和 Gemini 分别处理签名、工具结果与缓存计数。上下文用量环显示服务商上报的上次运行命中率。
- 跨设备委派可指定目标工作区或续接已有会话，使用派发回执中的游标读取工作站回复。内置 ACP 插件按当前分支读取原生历史，保留工具调用 ID 和执行结果。归档同步与回复读取依赖配套的 AgentHub 网关接口。

## [2.9.4] - 2026-12-18

- 修复打开已完成的 Codex 会话后最终回复被旧记录覆盖、正文重新排版和侧栏会话短暂消失的问题。本机优先读取最新记录，后台接续网关游标，断线时保留其他工作站的离线条目。
- 修正本机与工作站输入框的图片移除图标，叉号居中，点击范围为 40 × 40 像素。
- Windows 版从仓内源码构建工作站 Runner 和共享核心，随包提供 Hub、Node.js、QuickJS 和驱动。托盘模式会启动本机 Hub，Runner 按启动偏好运行。连续工具输出合并发送，本机日志逐条保留。

## [2.9.3] - 2026-12-17

- 修复工作站首次探测超时后一直显示离线、旧发现记录覆盖 Codex 当前轮次的问题。侧栏用独立转圈标识运行中的会话，重连、待审批和完成时停止转圈。
- Ultra 保留为滑块档位，支持持续模式的模型另有独立的 ∞ 按钮。加入滑块周围的粒子散开和轨道内的漂浮效果，跟随系统减少动态效果设置。
- 本机、新建工作站会话和已有会话共用模型与思考强度入口。拖动预览，松手应用，点标题在原位展开模型列表。Ultra 和持续模式只对声明支持的模型开放。
- 桌面端打开本机 Osmat 镜像时直接使用本机会话。同机外部 CLI 优先读取本机历史，再按网关游标后台校准。工作区被拒绝后不再转发到其他目录或经云端二次执行。
- 共享核心和工作站按字节处理历史与实时图片，取消 6 张预览截断。兼容清单锁定 AgentHub 2.8.79 源仓构建的 npm 包及内置 Runner。
- Hub 镜像在安装依赖前复制锁文件引用的共享核心归档，支持从干净检出构建。

## [2.9.2] - 2026-12-17

- 图片按字节校验，移除选图、粘贴、拖放、草稿和本机运行中的 6 张截断。工作站网关和随包 Runner 也按大小接收。超限时保留已有草稿，避免只发出部分图片。
- 手动结束听写时，如果系统返回空文本或没有及时结束，会保留已显示的识别文字。取消和切换会话会丢弃未确认内容。
- Android 简体中文听写随包内置离线普通话识别，其他语言优先使用设备端语音服务。授权后等待界面恢复再录音。悬浮窗点击麦克风会回到同一会话全屏听写。
- 模型自动重试时只显示重连进度，暂停工作计时，收到同一轮的新输出后继续。实时进度、最终用时和 Android 悬浮窗扣除已记录的重试等待，连接恢复后仍可查看真正的失败原因。
- 桌面和手机统一从第一条有效提问提炼会话标题，保留手动命名。仅剩附件头的历史记录按需补读首问，侧栏和顶栏不再显示文件路径。
- 已同步的桌面会话与手机读取同一份网关历史。本机直连快照与网关实时事件分开记进度，防止漏掉新回复或短快照覆盖已显示内容。最近三个预加载会话采用相同规则。
- Android 悬浮卡可直接打开对话，查看历史、工具详情、图片并输入消息。支持拖动、切换会话、返回任务卡和转回全屏，复用主界面的草稿与连接。

## [2.9.1] - 2026-12-17

- 聊天区按实际内容排版，取消发送后强制留出的大片空白。桌面宽屏增加消息和输入框可用宽度，实时输出贴近输入区，上滑阅读时保留位置。
- 后台命令不再同时显示截断标题和同一条命令。展开后可横向查看完整命令，中文进度显示"正在执行命令"。
- 修复带图提问在工作站回声和原始消息中显示两次的问题。发送端按会话、指令和轮次限量保留已发送图片与已收到的预览，后续快照省略图片时复用。没有预览时展示文件名，附件头不再占用会话标题。
- 工作中持续显示进度，区分思考、工具、回复和等待确认。中间反馈不显示复制、更多及最终用时，结束后只在最终回复下显示一次。
- 本机和工作站统一使用一个发送或停止按钮，麦克风常驻。有草稿时从加号菜单停止任务。默认排队，保留已有发送偏好，可用时从队列"立即发送"。恢复悬浮"回到底部"，思考强度改为 SVG 和支持拖动、键盘及减弱动画的面板。
- 单条消息支持 6 张图片，缩略图可触摸横滑或滚轮浏览，附件行右侧显示上下文占用。本机图片总量超过 20 MiB 时保留草稿并提示，Android 工作站队列与直接发送的请求体上限统一为 10 MiB。
- 本机队列的"立即发送"支持带图，桌面服务和 Android 引擎将图片交给当前任务。自动发送会等待插话请求返回，离线预览不再误报插话成功。
- 修复 Codex 轮次结束后，晚到的线程状态让会话列表和标题重新显示"正在工作"的问题。新轮次正常显示进度，Android 后台悬浮窗遇到没有轮次的运行状态时向工作站核实。
- 修复工作站长会话缺少历史快照时，手机逐页加载超过 20 秒就失败的问题。可安全预览时先向工作站只读补取快照，仍需回放时逐页计时并先显示已读内容。Codex 已明确空闲且没有当前轮次时，清除过期的"正在工作"提示。
- 预加载当前会话以外的 3 个近期在线工作站会话，优先处理正在工作或等待操作的会话。命中缓存时直接显示消息，工作中的会话通过共享连接继续收取输出，重连后补齐历史。

## [2.9.0] - 2026-12-17

- 远程队列由网关按工作站和会话保存，关闭客户端后由在线工作站依次执行。断线、等待审批和问答时暂停，发送失败保留内容，可逐条查看、编辑、取消或向当前轮次补充。停止本机任务不再清空后续消息。
- "对话与发送"提供可选的远程文字草稿同步，默认关闭。有冲突时可选择保留哪一端的内容，未发送的附件留在本机。
- Android 工作悬浮窗可切换进行中的对话，拖动右下角调整尺寸，点按恢复默认大小。展开、收起、贴边和切换会话提供动画反馈，并遵循系统动画设置。
- 设置中可手动检查客户端更新，按实际安装平台选择官网下载包。设置子页、文件预览、工作区选择和插件页面按层返回，保留原会话和输入。
- 会话里的本地网页按运行设备打开。跨设备时先显示电脑名称和网址，确认后在工作站打开并查看桌面。旧版工作站可改用复制到电脑，离线时可复制到本机。
- 本机会话保存模型、思考强度和权限，排队消息沿用所属会话的设置。工作站会话按设备和会话分别保存，在支持的 AgentHub 网关上按字段同步，未联网时保留本机修改。
- Android 工作悬浮窗修复竖拖误吸边、展开收起后位置偏移、本机任务返回会话和审批被流式文字打断的问题。避让横屏安全区和输入法，短屏输入菜单保留可滚动空间。Esc 和返回键按层关闭输入菜单、对话框与底部面板。
- 桌面和手机的思考强度面板对准触发按钮，靠近屏幕边缘时自动避让。档位和模型并排显示，滑轨收细并去掉循环星点，保留 44 像素高的拖动区域。
- 本机与工作站会话的上下文圆环统一放在输入行右侧，与下方发送或停止按钮对齐。附件单独占行，回到底部按钮不再改变输入宽度。修复手机带草稿上滑后无法打开菜单、桌面缩放时消息菜单偏移，以及工作站工具详情复制遗漏。
- 切回纯色并重新打开应用后，仍可再次选用已保存的自定义壁纸。移除壁纸或恢复默认外观时才清除选择。
- 桌面和手机的本机会话、工作站会话统一阅读排版。正文、提问、标题、代码与表格跟随字号设置，收紧同一轮问答间距，增加轮间留白。窄屏短代码自动换行，文件路径优先按目录断行。
- 用时移至回复末尾，回到底部按钮移入输入区。工具摘要显示调用次数，展开后优先显示文件名，保留输出、异常与差异详情。
- 新安装和恢复默认外观均使用纯色背景和不透明面板。旧版标准 Osma 壁纸加亚克力组合迁移到纯色，已调整的材质和自定义背景保留。可在"外观与背景"的"材质与背景"中重新选择 Osma 壁纸。

## [2.8.9] - 2026-12-15

- 新建对话切换回来后保留原工作站、Agent 和目录。工作站离线或 Agent 暂不可用时保留草稿并提示，不会把内容发到其他设备。
- 工作站明确支持即时补充时才启用该操作。同一轮里重复发送的相同文字各自保留，重复回显按消息编号合并，带图补充保留预览。
- 工作站无法确认执行结果时显示核对、重发和移除入口。未确认的指令不会自动重发，明确拒绝的指令不再阻塞后续队列。
- Android 关闭一条悬浮审批后立即展示下一条待处理任务，已关闭任务仍继续监控。配套网关在任务结束时撤销尚未发出的审批提醒。
- 本机与工作站共用对话列表、搜索、设备和 Agent 筛选及批量归档。合并本机重复记录，待处理和运行中的对话优先显示，执行中的标题有流光提示。
- 新对话可先选择 Agent，再选择项目目录。本机直连同步实际可启动的 Agent，Antigravity 等未就绪时保留入口并说明原因。
- 修复含 Windows 路径的未闭合 Markdown 导致界面卡住、长会话重复构建分支索引、旧版 Android 消息断链和历史加载被定时刷新打断的问题。加载失败后可以重试。
- 输入框附件按会话保存在当前应用内，切换会话时保留图片和文件。异步读取的附件回到原对话，提交或移除后清空对应草稿。
- 新对话默认跳过审批，保留工作区手动选定的自动模式。实时待办决定审批卡是否显示，历史回放不再恢复已处理请求。后台自动跟进回执，取消成功提示和手动复核，合并快速解决的请求与通知。
- Android 悬浮窗优先提示待审批任务。展开可查看来源、风险、操作目标，直接拒绝、允许一次或返回对应对话。锁屏、离线、轮次变化和重复点击均受限制。
- Windows 通知改用 Osmat 的系统通知标识和应用图标，移除 PowerShell 临时托盘与重复弹窗。桌面和 Android 外部链接支持默认应用打开，右键或长按可调出系统选择器。
- 任务中默认 Enter 立即补充、Ctrl+Enter 排队，设置可互换。工作站按会话逐条保留消息和附件，受控 Codex 补充校验原轮次，其他不支持补充的会话显示排队。远端补充与推送合并需配套 AgentHub 网关和 Runner。
- 工作站输入框新增上下文用量入口，缺少工作站数据时不推算占比。思考强度面板靠输入框右侧，新增流动渐变、滑块反馈和减少动态效果适配。
- 修复手机收起键盘后，思考强度、模型、权限和附件菜单偶尔悬在对话中间的问题。本机和工作站输入栏都会跟随键盘、底部安全区和草稿高度变化重新定位菜单。

## [2.8.8] - 2026-12-15

- Android 悬浮条和展开卡片都可以单独关闭，任务继续运行，完成后仍按设置提醒。拖到左边或右边只留一个小把手，轻点或拖回屏内即可展开，横竖屏切换后仍贴边。
- 简洁悬浮条显示当前动作和用时，轻点展开查看会话、设备、助手、计划进度或最近操作。同一任务记住展开状态，新任务默认简洁显示，不沿用上一轮计划。隐藏工具活动时，悬浮窗也会隐藏工具详情。
- 修复工作站任务结束后悬浮窗仍计时、没有通知的问题。切到后台后继续核对任务，手机断网、工作站离线、查询超时或等待确认时，悬浮条显示对应状态并隐藏计时。恢复连接后重新核对，确认结束再提醒。预览电脑端任务时也会核对对应会话，点击通知可回到原会话。
- 统一会话、侧栏、设备统计和悬浮窗的运行状态判断。本机多任务并行时，停止只影响当前任务，取消不会发成功提醒，迟到的进度不会重新弹窗。

## [2.8.7] - 2026-12-15

- 修复 Android 听写时快速返回桌面再切回，录音仍在继续的问题。离开前台即取消已启动的听写，申请录音权限时仍可正常授权，已有草稿保持不变。
- 修复 Android 启动较慢时对话列表被误清空的问题。读取失败会保留已有列表和缓存，可从侧栏重试。
- Android 创建对话时保留选中的项目路径，发出首条消息和重开会话后继续展示项目名。
- Android 调整字号和显示大小后保留当前对话，并重新测量输入栏。手机横屏时侧栏按需展开，宽度足够时输入区与操作按钮并排显示，给消息留出更多空间。
- 听写按界面语种匹配设备的地区偏好。Windows 优先使用对应地区的语音引擎，缺少时查找已安装的同语种引擎，并按识别结果处理句间空格。切换本机智能体或界面语言会取消当前听写。
- 项目栏和输入栏按可用宽度与字号调整，窄屏优先保留分支名和操作按钮，Git 详情仍可通过分支菜单查看。新对话配置与会话数据共用模式校验，权限按钮和菜单按同一份选项显示。
- 本机、工作站新对话和续聊都可点麦克风听写，预览文字后填入光标位置，仍需手动发送。支持取消听写，切换会话或进入后台会丢弃未确认的识别结果。Windows 使用本机语音包，Android 和网页调用设备或浏览器的语音服务，部分服务需要联网。
- 输入栏统一模型、思考强度、权限和发送操作的顺序、字号与间距。项目和工作站引擎各显示一次，窄屏优先保留操作按钮和模型名。听写时仍可独立停止正在执行的任务。
- 思考强度滑条随拖动从蓝色过渡到靛蓝，模型支持"持续"时才会出现紫色星点。输入栏用文字显示当前选择，菜单用勾号标记选中项，取消常亮底色。
- 新对话在当前设备上记住最近选择的本机或工作站、项目目录和 Agent，分开保存模型与思考强度。恢复时核对目录和模型能力，权限按工作站、项目与 Agent 分开记忆。续聊保留当前会话的选择。

## [2.8.6] - 2026-12-14

- 本机、工作站新会话和续聊共用思考强度滑条。拖动预览，松手选定，也可点按或用方向键调整。点模型名可切换模型。"默认"沿用会话或模型设置，"关闭"跳过额外思考，"持续"仅在模型提供 `persistent` 时显示。
- 思考档位跟随模型目录更新，保留工作站上报的 `xhigh`、`max`、`ultra` 等原值。仅在本机工作站与模型服务均匹配时，用 Claude Code 的模型配置补充缺少的档位。切换模型和合并待发消息后，发送时重新核对可用档位。未声明时不指定强度。
- 修复首次启动固定选择"深入"的问题。Osmat 的 ACP 插件从 Runner 的 `_meta` 读取模型和强度，避免转发时丢失用户选择。

## [2.8.5] - 2026-12-14

- Codex 工作时直接展示提问、过程说明和可展开的工具步骤，正文保留一处用时。审批卡与输入框共用左右边界，长命令在卡内滚动。
- 工作站会话按正文游标自动补齐，保留迟到的消息和长回复的开头。打开运行中的只读 Codex 会话时自动请求缺失的历史，重进时可先显示当前轮已确认的提问。
- 停止只走中断命令，过滤历史和实时流中的 Codex 中断上下文。按回合、命令和发送前的消息标识合并回显，避免历史缩短、回执迟到或工具步骤穿插时重复显示提问，保留不同轮次的同文请求。

## [2.8.4] - 2026-12-13

- 内置 Windows Runner 升级至 AgentHub 2.8.75，支持按轮停止命令、切换审批策略及保留 Codex 消息阶段。Web 与 Server 精确锁定共享核心 2.8.69，构建内容与 AgentHub 2.8.75 一致。同步时校验实际安装版本，指定的 Runner 缺失或复制失败会中止同步。
- 后台进程启停测试等待日志中的就绪信号与真实输入回显，避免把命令文本当成输出或因 Windows 启动较慢而误报。
- 工作站续聊沿用界面所示的 Codex 模型。64 KiB 以内的 UTF-8 文本附件随指令发送，历史气泡只保留文件名和提问。二进制与大文件保留原始字节。
- 主动停止时区分用户取消与推理失败，未收到停止确认时明确提示。审批预览显示命令用途，隐藏工作站本地路径。工作站命令终止与历史阶段透传需配套更新 AgentHub 网关及 Runner。
- 本机和工作站会话的权限菜单统一为"自动模式"与"跳过审批"。远端自动模式使用 Remote v3 的 `acceptEdits`，新建会话默认工作区内写入、按需确认。手机加号拆分"照片"和"上传文件"，Android 图片请求使用系统照片选择器。
- 发送后按命令和回合编号合并本地气泡与工作站记录，保留主动重复发送和失败重试。Codex 区分过程说明与最终回复，隐藏图片临时路径，缺图时显示数量。
- 切换会话时隔离旧消息和命令。历史为空且仍在重试时持续显示流光，加载失败可重新加载。审批按实际选择显示提交状态，未确认时保留反馈，命令和修改详情可滚动查看。

## [2.8.3] - 2026-12-12

- 修复远程新建文件夹请求格式。项目文件按当前绑定会话列目录、预览文本和刷新，工作站不支持时明确提示，避免误读手机目录。
- 修复本机增量事件的会话过滤，保留真实工作用时，回复结束后收起滚动占位。审批支持拒绝或取消当前轮次。
- Android 远程操控避开系统栏和刘海，系统键盘弹出时收起快捷键。按顺序发送键鼠输入，未确认焦点或发送失败时在画面内提示并保留待发文字。
- 内置 Windows Runner 升级至 AgentHub 2.8.73。先更新 AgentHub 网关，以接收用时字段和按会话读取项目文件的请求。

## [2.8.2] - 2026-12-12

- 远端新会话在首发时即可查看，切走后不会被迟到的回执拉回。本机 Runner 已接收请求但未返回有效回执时停止跨通道重发，重试沿用原命令和会话编号。按原生线程归档状态过滤已绑定的历史记录，保留同名的独立会话。
- 远控进入 Android 横屏，支持切回系统方向，退出后恢复。手机工具栏提供文字输入、组合键、方向键、虚拟鼠标与滚轮，触点按实际画面计算。退出、画质和连接状态分别占位。
- 本机和远端聊天统一正文与输入框宽度，消息菜单按可用空间展开。远端保留自动同步，移除手动同步按钮和流式光标，工作时仍可查看已完成步骤。发送失败时操作另起一行，空闲时可释放 Runner 控制权，外部 Codex 占用时手机可打开远控处理。
- Windows 内置 Runner 同步至 `dc556f0`，包含 `11b2472` 的图片预览与交接摘要修复。两条真实 Codex 会话中的 10 张图片均可按原顺序预览，4 段与压缩记录匹配的交接摘要不再出现在回复中。
- Codex 最终回复显示原始回合耗时，本机对话按提问与最终回复时间计算，缺少时间记录时不显示。
- 首次预览尚未绑定的 Codex 原生会话时，用同一工作站发现的线程恢复标题和提供方，避免正文已载入仍显示连接占位、附件模板和记忆引用。
- Codex 图片提问隐藏自动生成的路径清单和图片标签，缺图时注明未载入张数。历史折叠提示与回复分开显示，过滤紧贴正文的记忆引用尾注。壁纸模式给对话正文增加底色。
- 同文不同图的相邻提问分别保留，同步替换等量图片时刷新缩略图。

## [2.8.1] - 2026-12-12

- 实时事件先于旧快照抵达时保留新增会话和事件游标。两端的历史工具摘要展示动作和失败数，进行中的工具由回合进度显示。
- 设置问号改用组件自身的浮层事件和一个延迟计时器。发版脚本只更新应用和工作区的锁定版本，Android 两个发行包的版本码为 `20810` 和 `20811`。
- Android 直连 o 系列时将 `xhigh` 限为 `high`，选择 `none` 时省略思考参数。GPT-5.4 Pro 可继续发送 `xhigh`。
- 内置 Runner 从 Codex 原生回合的开始、完成和中断事件同步桌面状态。长工具输出、重复的目录记录或 Windows 延迟更新文件修改时间时均按日志判定。侧栏和会话预览共用这一状态，重复查询同一绑定也不会覆盖更新的桌面活动。
- 本机与 AgentHub 对话均用一行可展开的动作摘要呈现工具，展开后可查看具体步骤、错误和文件差异。设置行说明收进对齐的问号，用量详情接管顶栏标题及逐级返回。界面采用 Lucide SVG，并响应系统减弱动效偏好。
- **修复会话状态、斜杠与远端首发**：以最新绑定状态收敛侧边栏和会话运行态，避免旧发现记录恢复已结束会话。Codex `/goal` 使用原生线程目标接口，ACP 菜单使用会话实际公布的命令。输入框共用可放大、可移除的无文件名缩略图，远端建会话可直接发送图片，命令路由对齐上游请求体限额。权限从严到宽排列，思考强度统一五档，按模型能力选择。

## [2.8.0] - 2026-12-11

- **修复新建会话及全站横向工具栏无法滑动（`versionCode 20800/20801`，`apps/web/src/styles/{shell-settings-v26,remote-timeline-composer,ux-v264,product-v2,magpie-plugin,magpie-stage,remote-modals,dovet-stage,agenthub-hub,context-sidebar,markdown}.css`, `apps/web/src/components/{ComposerRemoteTargetPicker,ComposerWorkspaceMenu}.tsx`, `apps/web/src/utils/useMobileGesturesAndViewport.ts`, `apps/web/test/v279-polish-and-magpie.test.ts`, `scripts/smoke-viewport.mjs`）**：
  - **根治 `.remote-composer-left` 级联覆盖锁死**：`shell-settings-v26.css`（在 `main.tsx` 中晚于 `remote-timeline-composer.css` 引入）曾以 `overflow-x: clip; overflow-y: visible;` 覆盖 `.remote-composer-left`，导致新建对话、活跃对话与远端启动底部工具栏在窄屏被裁切且完全无法横滑；已恢复为 `overflow-x: auto; overflow-y: hidden; overscroll-behavior-x: contain; touch-action: pan-x pan-y;`，并基于 `@property` + `animation-timeline: scroll(self inline)` 为 `.remote-composer-left` / `.ah-composer-tools-left` 增加边缘渐隐可滑提示与 `scroll-padding-inline`。
  - **全站横向滚动容器与弹窗 Portal 一致性排查**：补齐 `.composer-workspace-pill` 与 `.ah-composer-menu-wrap` 的 `flex-shrink: 0`、为 `.ah-effort-strip` 补齐窄屏横滑与子项最小宽度、统一 `.product-tablist` / `.mp-stage-tablist` / `.mp-tablist` / `.ht-seg-track` / `.dovet-channel-list` / `.ah-runner-ribbon` / Markdown 表格代码块公式的 `overscroll-behavior-x: contain; touch-action: pan-x pan-y;`；将 `ComposerRemoteTargetPicker` 与 `ComposerWorkspaceMenu` 改为在浏览器端首帧即无条件 `createPortal(..., document.body)` 杜绝 `overflow-y: hidden` 裁切弹层；升级 `useMobileGesturesAndViewport.ts` 的 `isInsideHorizontalScroller`（覆盖全部横滑栏并动态检测祖先 `scrollWidth > clientWidth` + `overflow-x: auto|scroll`）彻底防侧边栏边缘手势劫持。
  - **双层回归防线**：在 `v279-polish-and-magpie.test.ts` 新增按 `main.tsx` 真实引入顺序解析全部样式表的 CSS 级联守卫单测，并在 `scripts/smoke-viewport.mjs` 增加移动端欢迎/新建会话 `.remote-composer-left` 真实 `overflowX` 与横滑推进验证（4 套桌面/移动端明暗真视口冒烟全绿）。
- **工程规范补充（`AGENTS.md`）**：补充 Karpathy 四原则、奥卡姆剃刀与"先做通再对 `git diff` 做一轮减法审查"两步法约束，明确防过度防御、Fail Fast 与同步清理死代码/守卫脚本红线。

## [2.7.9] - 2026-12-11

- **侧边栏去重与实况标题流光、单层输入框、上游硬件遥测 + Runner 公网零配置远控与 Magpie 喜鹊界面重塑（`versionCode 20790/20791`，`agenthub-compat.json`, `apps/server/src/{local-runner-direct,local-runner-merge}.ts`, `apps/web/src/{lib/{agenthubSessionTree,magpiePluginClient,magpieStageHelpers,remoteDesktopClient,remoteDesktopInput}.ts,state/{agentHubDiff,useAgentHubActions}.ts,components/{AgentHubComposer,AgentHubMainStage,ContextHostTelemetryCard,DeviceDetailSheet,MagpieStage,MagpieTelemetrySheet,RemoteDesktopCanvasSurface,RemoteDesktopStage,RemoteDesktopStageChrome,SettingsCrossDevicePanel,SidebarAgentHubPanel}.tsx,styles/{acrylic-and-backdrop,agenthub-stage,agenthub-v263,magpie-stage,mchose-glass,remote-timeline-composer,ux-v264}.css}`, `packages/plugins/src/{index,magpie-cloud-client,magpie-cloud-normalizers}.ts`, `apps/server/test/v279-session-dedup.test.ts`, `apps/web/test/{agenthub-ui-and-timeline,agenthub-ux-and-stability,device-detail-and-remote-desktop,v279-polish-and-magpie}.test.ts`，删除 `RemoteDesktopRouteForm.tsx`，配套上游 `agenthub` `8d727d7` `services/api/src/remote-host-rpc.ts` 与 `crates/runner/src/remote_network/{host_rpc,host_desktop_win}.rs`）**：
  - **修复重复会话与 Codex 实况运行态丢失**：`local-runner-merge.ts` (`mergeDedupedRemoteSessions`) 与 `agenthubSessionTree.ts` (`buildAgentHubSidebarModel`) 同时按 `(runnerId, hubSessionId)` 与 `(runnerId, providerSessionId)` 双键去重（保留活跃/受控/最新项），根治云端与本地双绑定导致的同名重复会话；修复 `enrichSessionsWithRunners` 中 `candExplicitlySettled` 将缺少 `desktopActive` 的通用 `idle` 发现态误覆写活跃 Codex `running` 状态的问题（仅在 `desktopActive === false` 或终态时收敛）。
  - **运行态极简收口与无「正在打开」瞬切加载**：侧边栏移除「活跃会话 (N)」/「最近会话」分组头、头像角标圆点（`.remote-session-state-dot`）、第二行「桌面端运行中/正在工作」副文案与「正在打开…」提示，改为直接对活跃会话标题施加 `.ah-tree-title.is-running-shimmer` 流动光效（`@media (prefers-reduced-motion: no-preference)` 渐进增强）；点击未绑定候选会话时 `useAgentHubActions.resumeCandidate` 立即写入乐观会话并切至右侧主舞台进入骨架屏加载。
  - **单层输入框与隐藏独立 `/` 按钮**：折叠 `.remote-composer-shell` / `.ah-composer-shell` 外壳双层边框，全套主题与毛玻璃模式统一收口为单层 `.remote-composer-card` / `.ah-composer-card` 描边与聚焦光环；移除 `AgentHubComposer` 工具栏独立 `/` 按钮，仅在用户输入 `/` 时呼出原生命令菜单。
  - **上游硬件遥测 + 零配置 Runner 公网隧道远控（移除 Tailnet/OpenUU 表单）**：上游 `agenthub` (`8d727d7`) 新增 WS `host_rpc` 通道、`GET /v3/remote/runners/:runner/system`（纯 `windows-sys` CPU/内存/磁盘/电源/空闲时间采样 + Linux `/proc` 兜底，已随 `agent-pulse-api` 部署上线）及 `POST /v3/remote/runners/:runner/desktop`（GDI 抓屏 + FNV-1a 帧去重 JPEG + `SendInput` 键鼠/UTF-16 输入 + 窗口列举/切换 + 剪贴板）；重编无头 Windows `osmat-runner.exe` 并更新 `agenthub-compat.json` SHA-256 锁；Osmat 前端彻底删除 `RemoteDesktopRouteForm.tsx` 及所有 Tailnet/OpenUU 地址、设备码与密码表单，复用已鉴权的 Runner 公网通道一键直连桌面（支持整屏/单窗切换、流畅/高清切换、快捷键、剪贴板与触屏手势）。
  - **Magpie（喜鹊）数据解析与全套样式重塑**：修复 `magpie-cloud-normalizers.ts`、`magpie-cloud-client.ts` 与 `magpiePluginClient.ts` 对 `:3425` 真实字段（`rows`、`route_id`/`model_name`/`providerName`/`in`/`out`/`ms`/`ttft_ms`、`concurrency.active` 数组、`trace` 回退投影、基于 `series` 的 `24h/7d/30d` 真实窗口聚合，以及剥离冗余 `raw` 将快照从 291 KB 压缩至 ~30 KB）；补全 `magpie-stage.css` 缺失样式类，将挤压变形的 5 标签改为单行横滑 `role="tablist"`（边缘渐隐 + 边框下划线指示 + 键盘导航），并修复模型搜索框与禁用 MCP 的 403 测试按钮。

## [2.7.8] - 2026-12-11

- **最新状态优先同步、输入框 `+` 附件置左与思考强度选择条、会话全部展开、思考过程默认关闭与助手连续合并、工具卡与状态点精修、截断文案 `?` 浮窗及手机端精简（`versionCode 20780/20781`，`apps/web/src/{lib/{agenthubSessionTree,agenthubRemoteClient,agenthubTurnBlocks}.ts,state/{agentHubDiff,useAgentHubStore,uiPreferences}.ts,components/{AgentHubComposer,ComposerRemoteControls,ComposerToolsPopovers,ComposerWorkspaceMenu,CommandPaletteAndCheckpoints,SidebarAgentHubPanel,AgentHubMainStage,AgentHubMessageCard,AgentHubActivityGroup,AgentHubToolCard,DetailHelpTip,Primitives,OsmatContextSidebar,DevicesAndNodesPage,SettingsPluginsAndSystemPanels,DeviceDetailSheet,OsmatRemoteTimeline,OsmatRemoteComposer,TimelineToolGroupCard,AgentHubRunnerSidecarCard,Icons}.tsx,styles/{agenthub-hub,agenthub-v263,context-sidebar,remote-modals,remote-timeline-composer,ux-v269}.css}`, `apps/server/src/{cross-device-bridge,index}.ts`, `apps/web/test/{preload-and-mobile-ux,v277-feedback-ux-fixes}.test.ts`）**：
  - **最新状态优先同步与过期运行态收敛**：`agenthubSessionTree.ts` 修复 `enrichSessionsWithRunners` 在非接管桌面会话下不清理过期 `running`/`desktopActive` 状态的缺陷，并取 `lastActivityAtMs` 最大值；`agentHubDiff.ts` 与 `useAgentHubStore.ts` / `agenthubRemoteClient.ts` 对超过 30 秒的冷缓存改由实时尾游标（`0`）建流、冷缓存超 60 秒自动清洗陈旧运行态防闪现幽灵状态、按快照游标丢弃旧 SSE `binding` 帧防倒灌、支持 `approvals=0` 场景直跳 `transcript-1` 快照游标，并在手动「同步」与前后台恢复时联动刷新工作站快照、`/hello` 发现与当前会话历史。
  - **输入框 `+` 附件固定置左与全端思考强度选择条**：将 `AgentHubComposer` 与 `OsmatRemoteComposer` 的 `+` 按钮统一固定在横向滚动区外部左侧（AgentHub 支持呼出「上传图片 / 上传文件 / 原生斜杠命令」弹层，窄屏永不被滚出视口）；将 `AgentHubComposer`、`ComposerRemoteControls` 与 `ComposerToolsPopovers` 思考强度统一改为横向分段选择条（`标准 / 极速 / 均衡 / 深度 / 极致` + 档位说明），替代原盲点轮询切换。
  - **会话列表与长步骤渐进展开支持「全部展开」**：`SidebarAgentHubPanel`、`AgentHubActivityGroup`、`TimelineToolGroupCard` 与 `OsmatRemoteTimeline` 在连续点击 2 次「展开更多/更早」或剩余数量不足一页时自动切换为「全部展开」，筛选/切会话后自动重置计数。
  - **思考过程默认关闭与同轮助手消息连续合并**：`uiPreferences.ts` 将 `DEFAULT_UI_PREFS.chat.showReasoning` 改为 `false`（通过 `CURRENT_CHAT_SCHEMA_VER = 2` 对旧本地存储一次性迁移并保留后续手动开启）；`agenthubTurnBlocks.ts`、`AgentHubMainStage.tsx` 与 `AgentHubMessageCard.tsx` 在思考隐藏时合并相邻助手分段，并在同轮含中间工具块的多段回复中省略重复 `[A] Antigravity` 头部，保持阅读连续性。
  - **工具活动组卡片重构与状态绿点防截断**：移除 `.ah-activity-body` 与 `.ah-activity-tool-list` 叠加的双层左竖线；`AgentHubToolCard.tsx` 将 `run_command`/`update_steps`/`update_focus` 等原始工具名转为人话短标签、把 `update_steps` 的 JSON 步骤数组汇总为可读进度、以轻打勾替代冗余「已完成」胶囊并释放命令描述宽度；修复 `context-sidebar.css` 中 `.ctx-nav-right` 的 `overflow: hidden` 导致「电脑与远控」在线绿点左侧光晕被裁切。
  - **截断次级文案 `?` 悬浮/点击说明浮窗**：新增 `DetailHelpTip.tsx`（`ResizeObserver` 精确检测溢出，采用原生顶层 `popover="hint"` + `beforetoggle` 降级 `auto`、显式 `anchor-name`/`position-anchor` 与 `@supports (position-area: block-start)` 锚点定位，兼容 Chrome 129–132 悬停与触屏二次点击收起），并重构 `SettingsNavRow` 为非嵌套语义按钮结构接入全部设置行。
  - **手机端隐藏内置终端与 Shizuku 手动控制台、服务端远控定时保活**：移动端前端隐藏侧边栏、输入框菜单、命令面板及设置中的「内置终端 / 内置 Termux 命令行」与 `DevicesAndNodesPage` 手动 Shizuku 控屏面板，同时在安卓设置页保留「请求 Shizuku 屏幕授权」并补齐「开启 Shizuku 供 Agent 控屏」开关；`DeviceDetailSheet` 区分 Agent 会话通道与桌面串流宿主前提条件；`CrossDeviceBridge` 新增每 3 分钟定时刷新远控通告防止网关 5 分钟 TTL 过期。

## [2.7.7] - 2026-12-11

- **运行态状态文案防抖统一与右侧栏 Hooks 顺序加固（`versionCode 20770/20771`，`apps/web/src/components/{LiveTurnProgress,OsmatContextSidebar}.tsx`, `apps/web/test/v276-sidebar-differ-and-antiflicker.test.ts`）**：
  - **统一状态文案防抖，消除长工具后回闪与长思考卡死旧文案**：移除 `LiveTurnProgress.tsx` 中与 `useStabilizedStatusLabel` 叠加的 `lastSpecificRef`，抽出 `computeStatusLabelTransitionDelayMs` 对「具体工具 → 通用思考 / 本机实时同步中…」启用独立 `1400ms` 宽限计时（不再被单个工具执行超过 1.4s 后的 `elapsed` 抵消归零），同时保留通用 → 具体 `0ms` 立即切入与具体 → 具体 `900ms` 最小驻留，既防工具间隔回闪又不卡死旧工具名。
  - **修复右侧辅助栏潜在 Hooks 顺序隐患**：将 `OsmatContextSidebar.tsx` 的 `remoteDiffCount` `useMemo` 移至 `if (!store.rightSidebarOpen) return null;` 早退之前，并收窄依赖项为 `[activeRemoteItems, activeRemoteSession, store.rightSidebarOpen]`，补齐回归单测。

## [2.7.6] - 2026-12-11

- **移动端真实体验 10 项系统性修复、去接管静默待发、工具列表渐进展开、安卓后台白屏根治与原生工作悬浮窗（`versionCode 20760/20761`，`apps/web/src/{lib/{agenthubRemoteFold,liveTurnProgress}.ts,state/{agentHubFsm,useAgentHubActions,useAgentHubStore,useProductStore,productAndroidBridge}.ts,components/{AgentHubMainStage,AgentHubComposer,AgentHubMessageCard,AgentHubActivityGroup,CommandPaletteAndCheckpoints,OsmatRemoteHeader,OsmatRemoteComposer,ComposerRemoteControls,ComposerWorkspaceMenu,LiveTurnProgress,TimelineMessageActions,TimelineToolGroupCard,OsmatRemoteTimeline,OsmatErrorBoundary,SettingsNotificationsPanel,SidebarAgentHubPanel,SidebarWorkstationSection,AgentHubRemoteCard}.tsx,utils/{copyLabels,useMobileGesturesAndViewport}.ts,App.tsx,main.tsx,styles/{live-progress,remote-timeline-composer,shell-settings-v26,ux-v264,ux-v269}.css}`, `apps/android-edge/app/src/main/{AndroidManifest.xml,kotlin/dev/tanner/osmat/{MainActivity,OsmatAndroidBridge,keepalive/{WebViewRecoveryHelper,OsmatWorkOverlayView,OsmatWorkOverlayManager,AndroidRunRegistry,LoopbackControlServer},privilege/ShizukuStepExecutor}.kt}`, `apps/web/test/v277-mobile-ux-and-resilience.test.ts`, `apps/android-edge/app/src/test/kotlin/dev/tanner/osmat/WorkOverlayAndRecoveryTest.kt`）**：
  - **根治远端首条消息重复重放与历史待回执幽灵重现**：`agenthubRemoteFold.ts` 新增 `dedupeAdjacentReplayUserItems` 折叠新建会话 `initial_prompt` / 历史快照与实时事件重叠的重复用户气泡；`agentHubFsm.ts` 以 `canonicalUserCountAtSend` 基线全量核对替换原 `slice(-12)` 截断窗口，并由 `useAgentHubStore.ts` 自动永久清理已回执的乐观消息，彻底消除长工具链完成后旧用户气泡带着"已送达 · 等待工作站回执"复活于底部的缺陷。
  - **移除用户侧"接管 / 旁观"概念，改为后台静默建控 + 待发区自动投递**：清理 `AgentHubMainStage`、`AgentHubComposer`、`OsmatRemoteHeader`、`CommandPaletteAndCheckpoints` 及侧边栏卡片中的"接管 / 旁观 / 交还"按钮与文案；工作站忙碌、离线或尚未就绪时发送指令自动进入"待发区"并在可投递时静默发出，协议层仍在后台静默维持控制权。
  - **平滑实时状态切变、人话化手机工具名并恢复统一单调真实读秒**：`liveTurnProgress.ts` / `LiveTurnProgress.tsx` 新增 `humanizeToolStatusLabel`（将 `phone_screen_observe` 等原始及带参数工具名转为"正在观察手机屏幕"等自然语言）、`useStabilizedStatusLabel`（900ms 切换驻留 + 1400ms 防回退抖动）、`useRealElapsedLabel` 与共享单调起跑锚点 `resolveAnchoredRemoteTurnStart`（顶栏、主舞台与安卓悬浮窗同步真实 `tabular-nums` 读秒，不被 `lastActivityAtMs` 反复归零，也不伪造时钟）。
  - **移动端对话栏防挤压可横滑、关闭新建对话自动拉键盘、精简安卓沙箱工作区切换**：`OsmatRemoteComposer` 移除挤占空间的"× 切回本机"胶囊，`ComposerRemoteControls` 去掉冗余 `AgentHub` 标签，`.remote-composer-left` 与 `.ah-composer-tools-left` 统一改为 `touch-action: pan-x` 顺滑横滑工具条并免受侧边栏边缘手势劫持，使模型/思考强度/权限在窄屏与宽屏手机（`<= 700px`）完整可达；`useProductStore.openWelcome()` 在触屏/窄屏下禁止自动聚焦拉起软键盘；`ComposerWorkspaceMenu` 在 `android-standalone` 本机标签下移除无意义的搜索栏、置灰"添加项目目录"与"不使用工作区"，只保留简洁的本机/电脑工作站切换。
  - **三点菜单极简收口与长工具列表渐进展开**：`MessageActionRow` 与 `AgentHubMessageCard` 的 `...` 菜单移除"引用到输入 / 从此处分支"，收口为时间/模型元信息 + "重试"（Retry）；`AgentHubActivityGroup` 与 `ToolGroupCard` 双轨支持渐进窗口展开（超过 10 项默认仅展示最近 8 项，附"展开更早 15 项"、"全部展开"、"仅保留最近 8 项"与"仅看失败/异常"筛选，小分组不渲染空操作栏）。
  - **安卓 WebView 后台白屏根治与原生工作悬浮窗**：新增 `OsmatErrorBoundary`（单次静默自愈）、`WebViewRecoveryHelper`（同端口重连经 `window.__osmatSyncLoopbackToken` 热同步免整页白屏重刷、`onResume` 强制唤醒 WebView + 1 帧 GPU Viz 刷帧 + `#root` 存活探针 + 限频重建）、`MainActivity.onRenderProcessGone` 渲染进程崩溃自愈（重建时重置 `lastPushedSafeInsets` 并保留 `clearHistory()` 清理），并将 `@JavascriptInterface` 桥接抽离至独立 `OsmatAndroidBridge.kt`；新增 `SYSTEM_ALERT_WINDOW` 原生工作悬浮窗（`OsmatWorkOverlayManager.kt` + `OsmatWorkOverlayView.kt`，含全屏边界钳位、实时步数/读秒/停止/一键返回），接入 `ShizukuStepExecutor.runWithOverlayHidden` 在 Display 0 截屏与点击/滑动期间自动隐身并叠加 `FLAG_NOT_TOUCHABLE` 避让，并在设置「通知与提醒」与运行态内联提供悬浮窗权限引导与开关。

- **双侧栏精调、无箭头细滚动条、电脑状态弹窗/设置分流、全 Agent 通用 Differ（含 Osmat Myers 差异引擎 + Git 工作区对比）、过程与变更单栏合体及运行态防闪屏根治（`packages/harness/src/{unified-diff,production-tool-schemas,index}.ts`, `apps/server/src/{workspace-ops,workspace-git-diff,routes-agenthub-v3}.ts`, `apps/web/src/{lib/{universalDiffParser,agenthubTurnBlocks,agenthubSessionTree}.ts,state/{agentHubDiff,agentHubFsm,useAgentHubStore}.ts,components/{HostTelemetryModal,UnifiedDiffViewer,ContextHostTelemetryCard,OsmatContextSidebar,ContextFilesAndReview,SettingsPluginsAndSystemPanels,OsmatSettingsPage,AgentHubToolCard,AgentHubActivityGroup,AgentHubTurnDiffRollup,AgentHubMainStage,LiveTurnProgress,TimelineToolGroupCard,TimelineMessageActions,OsmatRemoteHeader}.tsx,App.tsx,styles/{cds-tokens,remote-shell,agenthub-v263,agenthub-hub,product-v2,context-sidebar}.css}`, `packages/harness/test/unified-diff.test.ts`, `apps/server/test/v276-workspace-git-diff.test.ts`, `apps/web/test/v276-sidebar-differ-and-antiflicker.test.ts`）**：
  - **左右侧栏紧凑排版、细滚动条与选中态去橙条**：收窄 `.remote-sidebar` 与 `.osmat-context-sidebar`（含 header/body/nav-row/card）左右呼吸留白；彻底移除 `.ah-tree-row.selected` / `.remote-session.selected` / `.session-row.selected` 左侧 `3px` 橙色粗竖条改用统一细边框；`cds-tokens.css` 在 Chromium/WebView2 启用 `5px` 无箭头圆角细滚动条、Firefox 保持标准 `scrollbar-width: thin` 并完整兼容 `forced-colors: active`。
  - **右侧栏防断字折行与"本机电脑状态"减负分流**：为 `.ctx-nav-left` 锁定 `white-space: nowrap; flex-shrink: 0`、`.ctx-nav-right .ctx-muted-meta` 锁定单行省略号，彻底杜绝「项目文\n件」「供手机直\n连」等难看折行；将右侧栏拥挤的 `ContextHostTelemetryCard` 替换为简洁单行入口，点击呼出宽敞原生 `<dialog closedby="any">` 弹窗 `HostTelemetryModal`（附 Safari 点击遮罩兜底与响应式多列硬件仪），同时内置至设置页「执行器、跨端与插件 → 本机电脑与工作站状态」。
  - **全 Agent 通用 Differ 与 Osmat 自研 Myers 多 Hunk Differ**：在 `@osmat/harness` 新增纯同构 `unified-diff.ts`（exact Myers SES 多 Hunk 3 行上下文精确行级差异，替换原单窗口首尾截断）并接入 `workspace-ops.ts`；新增后端只读 `GET /v1/workspaces/diff`（`workspace-git-diff.ts`，严格过滤 `.env`/私钥，支持已修改/已删除/未跟踪文件）；新增 `universalDiffParser.ts` 与带双栏行号/复制补丁的 `UnifiedDiffViewer.tsx`，全覆盖 Claude Code（`Edit`/`MultiEdit`/`Write`/`NotebookEdit`/`structuredPatch`）、Codex（多文件 `apply_patch`）、Antigravity（`edit_file` 单/多 `Edits[]`/`write_file`/`replace_file_content`/`multi_replace_file_content`/`write_to_file`）、Gemini CLI / OpenCode / Cursor / Qwen / Kimi / Grok / ACP（`changes[]`/`replace`/`str_replace`/`<<<<<<< SEARCH`）及 Osmat 原生差异，全面接入会话内联与右侧栏「变更记录」（支持「会话变更 / Git 工作区」双视图切换与角标实时同步）。
  - **活动过程与文件变更单栏合体 + 解决运行态双状态冲突与持续闪屏**：将 `AgentHubActivityGroup` 与 `AgentHubTurnDiffRollup` 合并为单张紧凑可展开卡片（顶部同行展示语义摘要 + 可点击 `+N -M` 变更胶囊 + 步数，展开内含「文件变更 / 执行步骤」双标签），并在 Osmat 原生 `ToolGroupCard` 实现双轨同步；活跃运行轮次中自动隐藏尾部冲突的上方过程胶囊，统一保留底部 `LiveTurnProgress`（任务清单 + 裸文本流光）作为唯一实时状态；根治 `applyBindingUpdatesToSessions` / `enrichSessionsWithRunners` 将桌面端运行中会话反复覆写为 `idle`、`stabilizeEvents` 因本机合成 `cursor`/元数据跳动每 3.5s 重建全量事件树、云端 SSE 与本机轮询互踩以及短瞬态抖动引发的持续闪屏。

- **多 Agent 并行协作双轨防撞内核、Intent-CAS 防回滚仲裁与隔离 Worktree 顺序合并台（`docs/{00-INDEX,12-MULTI-AGENT-COLLABORATION}.md`, `packages/protocol/src/{collaboration,m1,index}.ts`, `packages/harness/src/{collab-guards,agent-loop,index}.ts`, `apps/server/src/{repo-arbiter,arbiter-workspace-ops,worktree-git-helpers,worktree-slot-manager,routes-collab,bg-process-manager,routes-product,routes-product-runtime,index}.ts`, `apps/web/src/{types/product.ts,i18n/messages.ts,utils/viewPreloader.ts,components/{ContextCollabPanel,OsmatContextSidebar}.tsx,styles/context-sidebar.css}`, `packages/harness/test/collab-guards.test.ts`, `apps/server/test/v276-collab-arbiter-and-worktree.test.ts`, `apps/web/test/v276-collab-panel.test.ts`）**：
  - **双轨智能分流与纯同构协作护栏**：新增 `collaboration.ts` 与 `collab-guards.ts`，支持 `readonly` / `scoped_shared` / `isolated_worktree` 三态分流、`WriteScope` 排他领地与热点文件保护（`DEFAULT_PROTECTED_HOTSPOTS`）、按模式拦截破坏性 Git 命令、防回滚 Intent-CAS 提示语与 KV-Cache 友好的尾部 `coordinationContext` 注入，以及 Mitchell Hashimoto `OSC 7501`（Program Status Protocol）状态帧解析。
  - **SQLite WAL 单仓仲裁内核与无侵入装饰器**：新增 `repo-arbiter.ts` 与 `arbiter-workspace-ops.ts` 包装 `NodeWorkspaceOperations`（不膨胀 794 行旧文件），彻底解决多会话共享 `latestReadTokens` 造成的旧读覆写与语义乒乓回滚问题；提供 `write_leases`、`run_read_snapshots`、`file_change_ledger`、`workspace_decisions`（`doNotRevert`）与命名资源锁，并通过 `/v1/arbiter/{read,check,record,shell}` 统一供内外 Agent 接入。
  - **Windows 友好隔离 Worktree 槽位、跨树冲突雷达与单一顺序合并台**：新增 `worktree-slot-manager.ts` 与 `worktree-git-helpers.ts`，将隔离槽位托管于业务仓外目录（零污染主仓），自动拷贝 `.worktreeinclude` / `.env`、在 lockfile 一致时以 Windows NTFS Junction 安全挂载主仓 `node_modules`（拆槽前先安全解链绝不误删主依赖）、实时扫描主树/各槽位/活跃租约重叠文件预警，并通过按仓串行合并队列执行 `rebase + --no-ff merge`（冲突自动 `rebase --abort` 附双方意图、合并成功自动沉淀 `doNotRevert` 决策并回收槽位进程与目录）。
  - **右侧辅助栏"并行协作"面板**：新增 `ContextCollabPanel.tsx` 接入 `OsmatContextSidebar` 懒加载标签页（零新增 `ux-v2xx.css` 与零新增 `!important`），支持查看双轨推荐态、实时文件重叠红灯、一键创建并切入隔离槽位对话、原生 `<details>` Diff 预览、一键顺序合并、原生 `<dialog>` 放弃确认与防回滚决策登记。

## [2.7.5] - 2026-12-10

- **P0 本地优先百倍提速同步与卡死修复、陈旧 Claude 会话假运行/无法接管根治、统一单套裸文本思考态与全界面留白精简（`versionCode 20750/20751`，`agenthub-compat.json`, `apps/server/src/{local-runner-direct,routes-agenthub-v3}.ts`, `apps/web/src/{lib/liveTurnProgress.ts,state/useAgentHubStore.ts,components/{AgentHubMainStage,AgentHubMessageCard,AgentHubThinkingAccordion,AgentHubComposer,ComposerSlashAndFileMenu,LiveTurnProgress,OsmatRemoteHeader,SidebarAgentHubPanel,TimelineToolGroupCard}.tsx,styles/{acrylic-and-backdrop,cds-tokens,live-progress,mchose-glass,ux-v269}.css}`, `apps/server/test/v275-local-first-sync.test.ts`, `apps/web/test/v275-sync-rendering-and-declutter.test.ts`，配套上游 `agenthub` `da4e7b0` `crates/runner/src/collectors/claude_liveness.rs`）**：
  - **P0 同步百倍提速与防永久卡在「正在同步」**：`routes-agenthub-v3.ts` 对本机 `osmat-runner` 路由改为 Local-First（`GET /v3/remote/sessions/:id/:hub` 与 `GET /v3/remote/events` 优先直读本机 `:4200`，冷加载耗时由 25s–138s 降至 ~10–70ms）；`local-runner-direct.ts` 新增轻量 `fetchLocalSnapshotLight()`（仅调 `/api/snapshot` ~5ms，绕过慢 `/api/discover` ~913ms）并为 `fetchLiveSnapshot()` 加 2s TTL + in-flight 去重；修复 `useAgentHubStore.ts` 中 `refreshActiveHistory` 后台轮询抢占序号后跳过 `setLoadingHistory(false)` 导致的永久「同步中…」死锁；`AgentHubMainStage.tsx` 移除 `isTurnExecuting` 对 `loadingHistory` 的误绑，同步绝不再把空闲会话伪装成运行态。
  - **P0 根治历史 Claude 会话假「正在工作」与无法「接管」**：修复上游 `agenthub-runner` `claude_liveness.rs`，当 `~/.claude/sessions` 不存在或无存活注册进程、且 transcript 超过 10 分钟未写入（或存在已退出注册 PID）时立即判定 `confirmed_exit = true`，避免点击/同步 4 天前中断的 Claude 会话时被 `thread/read` 误标 `running` 并被 `thread/resume` 拒绝（`external_session_not_resumable`）；以 `--no-default-features` + `OSMAT_RUNNER_ICON` 重编无头 `osmat-runner.exe` 并更新 `agenthub-compat.json` SHA-256 锁（确认内嵌 Osma 图标，零托盘/WebView2 符号）。
  - **会话渲染全面精调与统一单套裸文本思考态**：`liveTurnProgress.ts` 新增 `extractActiveTurnRunningBackgroundTasks` 与 `formatCleanBgTaskTitle`，空闲/历史会话、跨轮次或已有终态回复的旧后台任务不再复活冒出假运行提示，剥离 `run_command:` / `Running ` 冗余前缀；`LiveTurnProgress.tsx` 与 `live-progress.css` 将 `Thinking`/`Working` 本地化为「正在思考」/「正在处理」、彻底移除打开即从 `0s` 硬跳的假客户端计时器（`2s`/`7s`/`12s`/`45s`）与底部重复工具抽屉 `>`、单后台任务无额外命令详情时隐藏无意义展开箭头；全面删除旧版带边框三圆点思考卡片样式（`AgentHubThinkingAccordion.tsx`、`TimelineToolGroupCard.tsx`、`cds-tokens.css`、`mchose-glass.css`、`acrylic-and-backdrop.css`），全端统一保留无框裸文本流光（`.remote-text-shimmer`）单套思考渲染并禁止 `LiveStreamingTurn` / `AgentHubMainStage` 上下叠加重复思考条（展开态仅显示简洁左侧细线与按需复制按钮）；`AgentHubMainStage.tsx` 仅在受控流式末块且无活跃工具/计划步骤时显示打字光标 `▌`（消除静态段尾闪烁）。
  - **克制留白与全界面去噪**：侧边栏会话行移除模型胶囊、Token 计数、工作区目录副行与极客向「复制会话 ID」按钮（空闲行回归单行清爽标题）；斜杠命令弹层去掉右侧分类标签与顶部快捷键提示；远端输入框 `+` 按钮移除 3 条硬编码工程师快捷指令，改为一键直选图片/文件；移除助手消息头与顶部条中重复的工作站名并弱化顶部条边框，顶栏代理标识由原始 `claude_code` 改为友好名称 `Claude Code` 且空闲时不叠加「只读同步」。

## [2.7.4] - 2026-12-10

- **运行中会话实时加载与 SSE 鉴权根治、用户消息独立媒体 DOM、非破坏性持久化归档/批量归档、组件视觉对称对齐与原生 Agent 斜杠命令 / Antigravity Swarm 协同面板（`versionCode 20740/20741`，`apps/server/src/{local-runner-direct,routes-agenthub-v3,antigravity-swarm}.ts`, `apps/web/src/{lib/{agenthubRemoteClient,agentSlashCommands,liveTurnProgress}.ts,state/{archivedSessionsStore,productAndroidBridge,productApiClient,useAgentHubStore,useAgentHubActions}.ts,components/{AgentHubMessageCard,OsmatRemoteTimeline,CdsSelect,SidebarAgentHubPanel,OsmatRemoteSidebar,ComposerSlashAndFileMenu,OsmatRemoteComposer,ComposerRemoteControls,AgentHubComposer,AgentHubSwarmPanel,AgentHubMainStage,LiveTurnProgress,Icons}.tsx,styles/{agenthub-stage,agenthub-v263,live-progress,remote-timeline-composer,ux-craft,ux-v264,ux-v269}.css}`, `apps/server/test/v274-running-session-and-swarm.test.ts`, `apps/web/test/v274-archive-dom-slash-and-alignment.test.ts`）**：
  - **运行中会话加载根治、桌面 SSE 401 修复、无缝文字流光与选中态视觉分离**：在 `local-runner-direct.ts` 新增 `fetchLocalConversationSnapshotFallback`，当云端 `/v3/remote/events` 返回空数组或离线时直接读取本机 `osmat-runner` `:4200/api/conversation` 并封装为标准 `history/snapshot`；修复 `agenthubRemoteClient.ts` (`subscribeRemoteStream`) 漏带桌面 `:4390` `X-Osmat-Token`（`resolveLoopbackStreamAuthHeaders` + `osmat:hub-token-ready` 立即重连）导致 Windows 桌面端 `/v3/remote/stream` 永久 `401` 卡在「正在重连实时流…」的根因；在 `useAgentHubStore.ts` 为桌面运行中旁观会话增加带 `inFlight` 互斥锁的 3.5s 后台轮询，顶栏「同步」按钮强制全量同步；在 `LiveTurnProgress.tsx` / `liveTurnProgress.ts` 过滤工具原始 JSON 参数与 `[local_path_redacted]` 并绑定 `key={sessionScopeKey}` 杜绝跨会话计时残留；修复 `agenthub-v263.css`（`.remote-session-shimmer-label`）与 `ux-craft.css`（`.osmat-text-shimmer` / `.osmat-skeleton-card`）`220%` + `100% -> -120%` 位移不整除周期导致的文字流光跳帧与漂白，统一升级为 `300%` + `no-repeat` + `100% -> 0%` 数学无缝扫光；在 `ux-v264.css` 明确 `.ah-tree-row.is-live-active:not(.selected)` 保持透明底无选中边框，彻底区分"运行中"与"当前选中"。
  - **用户消息统一上图下文独立 DOM**：重构 `AgentHubMessageCard.tsx` 与 `OsmatRemoteTimeline.tsx` 用户消息结构，将用户图片抽出为独立的 `.user-msg-media-row` 兄弟 DOM 节点（右对齐圆角缩略图横排、支持灯箱放大），置于纯文字气泡（`.ah-user-bubble` / `.remote-message.user`，纯空白文本不渲染空气泡）正上方，图文不再共用同一气泡 DOM。
  - **非破坏性持久化归档与批量归档**：新增 `archivedSessionsStore.ts`（`localStorage` `osmat.archivedRemoteSessions.v1`，双键追踪 `providerSessionId` 与 `hubSessionId`，跨重启持久化，零触碰磁盘原文件）；在 `SidebarAgentHubPanel.tsx` 与 `OsmatRemoteSidebar.tsx` 同步补齐「全部 / 已归档」切换、单条归档/恢复按钮及「批量 / 全选 / 归档已选 / 恢复已选」操作栏（含窄栏与空列表边界保护）。
  - **组件视觉对称与下拉对齐**：升级 `CdsSelect.tsx` 支持 `matchTriggerWidth` 与统一 `16x16` `.cds-select-icon-slot`，修复工作站/Agent 下拉菜单右探错位与重复"在线"标签；统一侧边栏工作站选择、Agent 选择、搜索框与归档/批量栏的高度、圆角与左列对齐轴线，并补齐顶栏状态条与工具栏视觉对称。
  - **原生 Agent 斜杠命令与 Antigravity Swarm 协同面板**：新增 `agentSlashCommands.ts`，在新建会话选择目标 Agent（`OsmatRemoteComposer.tsx`）与活跃远端会话（`AgentHubComposer.tsx`，附独立 `/` 快捷按钮、4 档思考强度/权限模式、无尾空格命令接受即收起防 `Enter` 死循环与切会话状态重置）中输入 `/` 自动呼出对应 Agent 原生命令（Antigravity `/swarm`/`/plan`/`/boost`/`/goal`/`/teamwork`/`/grill-me`/`/browser`/`/compact`/`/schedule`/`/learn`，Claude Code `/plan`/`/review`/`/security-review`/`/agents`/`/effort`/`/fast`/`/rewind`/`/btw` 等，Codex `0.174+` `/plan`/`/review`/`/agents`/`/fork`/`/fast`/`/permissions`/`/mcp`/`/skills` 等）；新增只读 `antigravity-swarm.ts`（`readBoardTail` 128 KiB 定长尾读防大文件内存抖动）与 `AgentHubSwarmPanel.tsx`（`/v1/antigravity/swarms`、`/v1/antigravity/swarm/:id`，含 `AbortController`+序号防竞态、跨机跳过本机盘扫描、尊重手动折叠），支持查看 Antigravity Swarm 目标、协调者/Worker 成员实时状态、一键跳转任意成员或子代理会话及共享任务板 `board.jsonl`。

## [2.7.3] - 2026-12-10

- **原生无托盘/无 WebView2 嵌入式 `osmat-runner`、根治会话点击 `invalid_field` 及工作站/远控交互重构（`versionCode 20730/20731`，`agenthub-compat.json`, `scripts/stage-agenthub-runner.mjs`, `apps/server/src/{local-runner-direct,local-runner-merge,routes-agenthub-v3,cross-device-bridge,agenthub-runner-sidecar}.ts`, `apps/desktop-win/src-tauri/src/{runner_runtime,tray_and_selftest}.rs`, `apps/web/src/{lib/{agenthubRemoteFold,agenthubRemoteClient,agenthubSessionTree,agenthubWorkspaceFormat}.ts,state/{agentHubDiff,useAgentHubActions}.ts,utils/tauriHostBridge.ts,components/{AgentHubBrandIcon,AgentHubMainStage,AgentHubRunnerSidecarCard,ComposerRemoteControls,ComposerRemoteTargetPicker,ComposerWorkspaceMenu,ContextHostTelemetryCard,DeviceDetailSheet,OsmatRemoteComposer}.tsx,styles/{ux-v264,context-sidebar,remote-timeline-composer}.css}`, `apps/server/test/{v264-phase2-runner-and-cross-device,v27-local-runner-and-workspace-create}.test.ts`, `apps/web/test/{v27-remote-models-and-live-sync,device-detail-and-remote-desktop}.test.ts`）**：
  - **上游原生无头 `osmat-runner.exe` 编译入包与一键接管**：基于上游 `agenthub`（`01902f2`，`v2.8.71`）以 `--no-default-features`（剥离 `desktop-ui` / `webview2-com` / `windows` 托盘与 WebView2 依赖，原生支持 `--no-tray` / `AGENTHUB_NO_TRAY` / `OSMAT_EMBEDDED_RUNNER` / `OSMAT_RUNNER_HOME` 并嵌入 Osmat 图标）编出纯无头 `osmat-runner.exe`（二进制验证零 `AgentHubRunnerTrayClass`、零 `CreateCoreWebView2Environment`），由 `agenthub-compat.json`（`variant: "headless-embedded"`）与 `stage-agenthub-runner.mjs` 锁 SHA-256 打包；`runner_runtime.rs` 与 `agenthub-runner-sidecar.ts` 启动注入嵌入环境变量并保留 Win32 托盘兜底抑制，检测到独立旧版 `agenthub-runner` 自动无损接管；移除设置卡跳往外部 `:4200` 网页控制台外链并补齐一键接管按钮。
  - **根治点击任意远端会话报 `invalid_field` 及同类隐患**：修复 `local-runner-direct.ts` 提取 `:4200` CSRF Token 的正则漏匹配 JSON 带引号键 `"csrfToken":"..."` 导致本地 `/api/execute` 全部 403 并静默回退云端的问题；抽出 `local-runner-merge.ts` 在合并本地 `/api/discover` 与 `/api/snapshot` 时严格保留并反向映射云端 `ws-*` 工作区 ID（不再用原始 Windows 路径覆写，避免云端 `parseRemoteCommand` 返回 `400 invalid_field`）；修复 `routes-agenthub-v3.ts` 回退云端前未映射 `workspace_path` 及 `/v3/remote/events` 本地兜底误读 `runner_id` 漏读 `runner`/`hub` 参数的同类缺陷；在前端 `resolveCandidateConnectPlan`/`buildTakeControlCommand`/`resolveAutoPreviewPlan`/`launchWorkspaceSession` 统一改用 `resolveWireWorkspaceId` 消除非法 `"."` 回退，并补齐 `invalid_field`/`workspace_not_authorized` 等友好错误映射。
  - **去重本机工作站 `Osmat` 引擎并优化选择器排版留白**：为 `RemoteRunnerInfo` 解析 `local_direct` 标识，桌面端在「电脑工作站」选中本机时自动过滤重复的 `Osmat` 启动引擎（手机端或跨机目标保留 `Osmat` 并改用 Osma 品牌图标）；拓宽工作区弹层并收敛为单滚动容器（消除双滚动条），放大分段标签、设备胶囊与引擎图标间距。
  - **修复右侧电脑状态卡重复设备并明确远控方向**：`buildHostTelemetryTargets` 优先按 `localDirect` 与本机 `deviceId` 匹配工作站，彻底消除 Windows 主机名与 `device.json` 命名不同导致的双设备重复标签；合并矛盾的灰点"通过 osmat-runner 提供远程操控"与绿点"osmat-runner 运行中"双状态条，桌面端查看本机时隐藏冗余"远程操控"主按钮（改为"窗口巡检 + 设备详情/手机远控配置"），保留手机端与跨机目标的一键远程操控入口。

## [2.7.2] - 2026-12-10

- **真浏览器视口冒烟、CSS `!important` 系统收口与一键发版对齐工具链（`versionCode 20720/20721`，`scripts/{smoke-viewport,release-sync}.mjs`, `apps/web/src/styles/{mchose-glass,acrylic-and-backdrop,agenthub-hub,agenthub-v263,magpie-stage,shell-settings-v26,ux-v269}.css`, `apps/web/test/product-invariants.test.ts`, `package.json`, `AGENTS.md`）**：
  - **零依赖真浏览器视口冒烟（`npm run smoke:viewport`）**：新增 `scripts/smoke-viewport.mjs`，直接拉起真实编译产物 `@osmat/server` + `@osmat/web/dist` 并通过原生 Node CDP 驱动 Headless Chrome（复用防锁号 `headless-chrome-profile` / 预写 `Local State` 且退出回收整棵进程树），覆盖桌面 `1440x900` 与手机 `390x844` 浅/深色 4 套场景，自动核查零未捕获异常、零横向溢出、顶栏与发送按钮非遮挡（`elementFromPoint`）、侧边栏 `Osmat | AgentHub` 切换器边界、移动端 `.is-mobile-sheet` 底部工作区弹层不遮挡顶栏、真实会话排版与文本对比度。
  - **CSS `!important` 军备竞赛系统收口（286 → 81，降幅 71.7%）**：集中清理 `mchose-glass.css`（-99）、`acrylic-and-backdrop.css`（-61）、`agenthub-hub.css`（-12）、`magpie-stage.css`（-9）、`agenthub-v263.css`（-7）、`ux-v269.css`（-5）与 `shell-settings-v26.css`（-2）中相互覆盖的玻璃层 `!important`，仅保留无障碍 `forced-colors`/`prefers-reduced-motion`/`.sr-only` 与折叠侧栏行内宽覆写；收窄 `acrylic-and-backdrop.css` 默认壁纸顶栏图标规则至 `:not([data-glass-active="true"])` 彻底消除选择器打架；通过真浏览器改动前后 4 场景截图逐帧核验零视觉退化，并在 `product-invariants.test.ts` 中锁死全仓 CSS `!important <= 90` 硬上限。
  - **一键发版对齐编排（`npm run release:sync`）**：新增 `scripts/release-sync.mjs` 支持 `--bump <X.Y.Z>`（一次性纯 UTF-8 LF 同步全仓 21+ 处版本与 Android `versionCode`）、`--check`（校验版本一致与工作区/远端 SHA 对齐）、`--verify-all`（串联 `verify` + 真视口冒烟 + Android 单测并停 Daemon）与 `--build-all`（按 15.3G RAM 纪律顺序编译 Windows 与双 ABI Android 正式包、归档至 `Deliverables/osmat/` 并清理旧版）。

## [2.7.1] - 2026-12-10

- **桌面端本地直连 `osmat-runner` 调度、实时运行状态同步、缺失工作区自动创建与 AgentHub 引擎模型选择器（`apps/server/src/{local-runner-direct,osmat-acp-plugin-bridge,routes-agenthub-v3,workspace-browser,cross-device-bridge,agenthub-runner-sidecar,index}.ts`, `apps/desktop-win/src-tauri/src/runner_runtime.rs`, `apps/web/src/{lib/{agenthubRemoteFold,agenthubRemoteClient,agenthubWorkspaceFormat}.ts,state/{useAgentHubStore,useAgentHubActions,agentHubDiff,productApiClient,useProductStoreAux}.ts,components/{ComposerRemoteControls,OsmatRemoteComposer,AgentHubComposer,AgentHubMainStage,ComposerWorkspaceMenu}.tsx}`, `apps/server/test/v27-local-runner-and-workspace-create.test.ts`, `apps/web/test/v27-remote-models-and-live-sync.test.ts`）**：
  - **桌面端双角色（Agent + Runner）与本地优先直连调度**：新增 `local-runner-direct.ts`，当目标工作站为本机在线 `osmat-runner`（`127.0.0.1:4200`）时，`/v3/remote/runners/:id/commands` 与 `CrossDeviceBridge` 直接通过回环 `/api/execute` 调度本地 Agent（Codex / Claude / Antigravity / Osmat），由 `osmat-runner` 持久化日志自动同步至云端网关（离线或未登录云端时亦可本地独立运行）；新增 `osmat-acp-plugin-bridge.ts` 自动注册内置 `osmat` ACP v1.0 插件至 `~/.agenthub/plugins/installed/osmat/`（尊重用户禁用状态与其他插件）并新增 `/v1/osmat-runner/models`，使 Osmat 桌面端同时作为 Runner 与可启动/可发现的 Agent；修复 `runner_runtime.rs` 在启动时检测到 `external_running` 旧版 `agenthub-runner` 未武装 watchdog 的缺陷，关闭旧版 Runner 后自动无缝接管拉起内置 `osmat-runner`。
  - **实时运行状态同步**：修复 `useAgentHubStore.ts` 中 `hasFullDiscovery` 在同 `hostGeneration` 下永久阻塞 `/hello` 刷新、且 1.5s 节流窗直接丢弃 `ready` 帧的缺陷，升级为 20s TTL 刷新 + 节流尾随补刷 + 切回前台/重连/绑定状态变更强制刷新，并在后端 `/v3/remote/sessions` 与 `/v3/remote/runners/:id/hello` 合并本机 `osmat-runner` 实时发现与运行态。
  - **工作区目录不存在自动创建**：升级 `workspace-browser.ts` (`selectWorkspaceDetailed`) 与 `POST /v1/workspaces/select`，在通过禁用路径段（`.git`/`.osmat`/`.ssh`）、受保护数据目录、UNC/非法字符、磁盘根目录与最近存在父目录 `realpath` 防符号链接逃逸校验后，自动递归创建缺失目录并返回 `created: true`，前端提示"已自动创建并切换工作区"。
  - **AgentHub 引擎模型与参数选择**：解析并缓存 `hello.models`（`agents` 与 `data`），新增 `ComposerRemoteControls.tsx` 与 `resolveRemoteAgentModelOptions`，选择 AgentHub 引擎后不再隐藏模型、思考强度与权限选择器（切换引擎自动重置模型并支持自定义模型 ID 输入），并将 `model`/`effort`/`permission_mode`/`sandbox`/`approval_policy` 透传至 `connect` 与 `initial_prompt`；同步为活跃会话 `AgentHubComposer` 补齐模型选择器。

## [2.7.0] - 2026-12-10

- **防回归止血护栏、残留样式/通知冲突清理与统一 `v2.7.0` 发版（`versionCode 20700/20701`，`AGENTS.md`, `scripts/check-version-sync.mjs`, `apps/web/test/product-invariants.test.ts`, `apps/web/src/{state/uiPreferences.ts,components/SettingsKeepAliveSubPanel.tsx,styles/{mchose-glass,agenthub-hub,acrylic-and-backdrop,ux-v269}.css}`, `apps/android-edge/app/{build.gradle.kts,src/main/kotlin/dev/tanner/osmat/{MainActivity.kt,keepalive/{OsmatKeepAliveService,OnDeviceAgentHelpers,OnDeviceWebAndSearchTools,LoopbackControlServer}.kt},src/test/.../OsmatNotificationAndPushTest.kt}`）**：
  - **通知与常驻服务跃迁至最优态**：为 `uiPreferences.ts` 新增 `notifSchemaVer`（v2）迁移，自动把老设备残留的 `notifyReplies: false` 升级为微信式回复提醒开启（尊重总开关与 v2+ 手动关闭）；加固 `OsmatKeepAliveService.demoteForegroundNotification()` / `stop()`，在覆盖升级冷启动场景下无条件解除残留前台通知；修正 `SettingsKeepAliveSubPanel.tsx` 误导性旧注释并统一对齐 Android 端动态版本串。
  - **根治玻璃样式 `!important` 覆盖冲突**：在 `mchose-glass.css` 与 `agenthub-hub.css` 中将 `.ah-tool-card` 精准收窄为 `.ah-tool-card:not(.is-compact)`，彻底消除默认毛玻璃下紧凑工具行仍被强制套回重边框玻璃卡的问题；移除 `acrylic-and-backdrop.css` 默认壁纸助手消息的 3px 左侧粗竖条与 `mchose-glass.css` 冲突的旧顶栏尺寸覆写，由 `ux-v269.css` 统一治理所有顶栏按钮（含 `.expand-btn`）。
  - **防陈旧缓存、防陈旧构建与防回退门禁**：Android `build.gradle.kts` 注入 `BuildConfig.WEB_ASSET_STAMP`（`apps/web/dist/index.html` SHA-256 摘要）并在打包任务校验 `web/dist` 不得缺失或旧于源码，`MainActivity.kt` 将 WebView 清缓存戳绑定至 `${VERSION_CODE}_${WEB_ASSET_STAMP}`；新增 `scripts/check-version-sync.mjs` 纳入 `npm run verify` 强制校验全仓版本与 Android `versionCode` 一致；新增 `product-invariants.test.ts`、Android 不变量单测及 `AGENTS.md` 产品不变量红线，固化统一 `v2.7.0` 全端发版基线。

- **桌面端与移动端 Osmat Agent 源码审计缺陷全量修复与能力跃迁（`packages/{harness,plugins,mobile-bridge}/src/*`, `apps/server/src/{mcp-client,web-search-providers,routes-product-runtime,product-run-stream,production-executors,ssrf-fetch}.ts`, `apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/{keepalive/{PhoneWireGeminiAndPayloads,OnDeviceFileAndSkillTools,OnDeviceAgentHelpers,OnDeviceAgentRunner,LoopbackV2Routes}.kt,security/SecureConfigStore.kt,privilege/{ShizukuController,ShizukuStepExecutor}.kt}`, `apps/web/src/{utils/desktopDriverClient.ts,state/{productRunActions,useProductStore,productApiClient}.ts,components/{ComposerWorkspaceMenu,PromptSkillsMemoryPage,SettingsFcmPushPanel}.tsx}`）**：
  - **核心 Harness / Wire / 审批安全修复**：修复 `routes-product-runtime.ts` 默认 `auto` 模式下高危命令与可写子代理审批挂起被静默跳过的问题，桌面审批正确署名 `Desktop_Owner_Confirm` 并为 `approvalId` 引入唯一 `nonce` 防碰撞；修复 `claim-receipt-verifier` 漏拦"未改文件却虚报测试通过"；落地只读 `delegate_subagent` 连续并行调度（最多 4 路并发）；为 `wire-client.ts` 补齐 90s 首响头超时、`OSMAT_FRESH_SOCKET_SYMBOL` 重试换新套接字与 Cloudflare `520/522/524` 瞬断重试。
  - **桌面端通用本地 MCP Client、多搜索源与 VLM 精准点击**：新增 `apps/server/src/mcp-client.ts` 接入 `~/.Osmat/mcp.json`（兼容 `OSMAT_MCP_CONFIG`）标准 `mcpServers` 配置，同时支持本地 `stdio`（`windowsHide: true`）与 Streamable HTTP MCP 服务并自动挂载 `local_mcp` 工具；新增 `web-search-providers.ts` 支持 `OSMAT_SEARXNG_URL` / `BRAVE_SEARCH_API_KEY` / `TAVILY_API_KEY` 优先搜索并平滑回退 DuckDuckGo；`desktopInspect('capture_window')` 回传 `sourceWidth`/`sourceHeight`/`imageWidth`/`imageHeight`/`scaleFactor`/`windowRect` 与 `coordinateHint` 打通高分辨率截图点击坐标换算；修复 `desktopDriverClient.ts` HTTP 回退漏带 `X-Osmat-Token`。
  - **Android 端侧 P0 修复与核心能力对齐桌面**：修复原生 Gemini `thinkingBudget`（8192/16384）下 `maxOutputTokens=4096` 冲突（自动抬升至 `>= thinkingBudget + 4096`）；`SecureConfigStore` 升级为 `tmp + fsync + renameTo` 原子写防断电丢会话；打通 `VirtualDisplaySession.captureJpegBytes()` 从 `ImageReader` 真实读帧并缓存末帧，根治副屏视觉模式"失明"；新增 `OnDeviceFileAndSkillTools.kt` 落地原子 `skills.json` + `/v1/skills` CRUD + 提示词注入 + `skill_view`、`/compact [focus]` 零模型轮次手动压缩、沙箱结构化文件工具（`list_files`/`read_file`/`write_file`/`edit_file`）及无 Shizuku 只读兜底（Tier 0 `android_notifications_read` + Tier 1 `phone_assist_read`，均受 `CashierHardFence` 保护）。
  - **Web 前端状态与移动端闭环修复**：修复 `useProductStore`/`productRunActions` 中 `strengthProfile` 静默劫持权限菜单档位的冲突，消费 `run_done.usage` 并在末轮回填 `dagSnapshot`；打通 `android-standalone` 模式 `/v1/skills` 真实持久化同步、恢复选择手机内置沙箱工作区（修复 `@file` 不可逆失效）、更新手机端 26 项原生工具清单并补齐 `SettingsFcmPushPanel` 独立模式引导；新增 `desktop-agent-mcp-and-fixes.test.ts` 与 `AndroidAgentAuditUpgradesTest.kt` 专项回归单测。
  - **低耦合 Agent 能力再升级（`apps/server/src/bg-process-manager.ts`, `apps/desktop-win/crates/win-driver/src/{actuation,uia_and_capture,main,lib}.rs`, `packages/harness/src/{agent-loop-helpers,agent-loop-turn-helpers,production-tool-schemas,production-tools}.ts`, `apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/{keepalive/OnDeviceWebAndSearchTools.kt,privilege/EmbeddedPosixShell.kt,security/SecureConfigStore.kt}`, `apps/web/src/components/{PromptSkillsMemoryPage,SettingsChatAndNotifPanels}.tsx`）**：
    - 桌面端新增零原生依赖 `bg_process` 后台进程管理器（独立 `ExtraToolRuntime`，支持 `start`/`list`/`logs`/`write_stdin`/`stop`、256 KiB 环形日志、工作区与高危命令拦截、Hub 关闭全树回收），并接入 `acp-server`（同步补齐 `availableModels` 与 `local_mcp`）；
    - `osmat-win-driver` 补齐 `scroll-point` / `drag-point` 两跳安全操控原语、UIA 控件非密码 `ValuePattern` 当前值采集，以及 `send_keys` 文本模式 `\n`/`\t` 虚拟键映射；
    - Harness 激进压缩（`overflow-recovery` / `/compact`）支持单 run 内在安全 `user` 边界真实剪枝活跃消息数组并自动汇总已改文件；
    - Android 端新增独立薄模块 `OnDeviceWebAndSearchTools.kt` 落地 SSRF 守卫 `web_fetch`、`web_search`、工作区 `grep_search` 与 `delete_file`（手机端共 26 项原生工具），放宽内置 Termux 长命令超时上限至 `180s`，`/compact` 经 `SecureConfigStore.compactSessionHistory` 真正跨轮落盘压缩；Web 端补齐当前会话 `allowedTools` 免确认白名单一键重置与 `.Osmat` 页全局系统指令（`startInstruction`）编辑入口。

## [2.6.9] - 2026-12-10

- **极简对话体验、过程合并与严格开关、微信式非驻留通知、Markdown 增强与移动端交互修复（`versionCode 20690/20691`，`apps/web/src/{components/{OsmatRemoteTimeline,TimelineToolGroupCard,AgentHubMainStage,AgentHubActivityGroup,AgentHubThinkingAccordion,AgentHubToolCard,AgentHubMessageCard,AgentHubComposer,OsmatRemoteHeader,SettingsChatAndNotifPanels,SettingsNotificationsPanel,SettingsKeepAliveSubPanel,ComposerModelPopover,ComposerWorkspaceMenu,OsmatRemoteComposer,MarkdownView,MarkdownCodeAndBlocks,MarkdownExtras,Icons}.tsx,state/uiPreferences.ts,styles/{markdown,ux-v269}.css,main.tsx}`, `apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/{MainActivity.kt,keepalive/{OsmatNotificationHelper,OsmatKeepAliveService}.kt}`, `apps/web/test/ux-v269-regressions.test.ts`, `apps/android-edge/app/src/test/.../OsmatNotificationAndPushTest.kt`）**：
  - **极简对话界面与移除冗余占位页**：用户消息气泡移出全部操作按钮（仅保留消息内容），将次要操作（引用、编辑重发、重新生成、分支、发到 Dovet）收纳进轻量化 `···` 溢出菜单，去掉助手左侧粗竖线与 `· Pi 极简直连` 冗长标签；彻底移除 AgentHub 会话中的"已连接远端工作站实时流"占位卡并合并顶部双状态栏，仅在加载/运行空态展示简洁的渲染骨架与 shimmer，同步采用紧凑移动端工具栏标签与不截断的状态副标题修复按钮与文字遮挡。
  - **思考过程与工具调用开关、严格隐藏与多段合并**：将"思考过程与工具调用"核心开关提至"对话与交互"设置主页面；关闭开关后彻底隐藏所有思考过程与工具步骤（保留待审批/提问交互）；开启时取消失败步骤自动炸开刷屏（改为折叠摘要栏红色计数徽标），并在本机与 AgentHub 时间线中将同一轮多段思考过程合并为单个折叠思考块、与工具调用统一合并为简洁步骤列表。
  - **Android 微信式非驻留弹窗与铃声通知**：将 `OsmatNotificationHelper` 常驻通知栏开关轮换为 `persistent_keepalive_enabled_v2` 并默认关闭（启动/恢复/服务重启时自动解除并撤销 `4391` 常驻通知），默认开启 `notifyReplies` 以配合 `osmat_alerts_v3` 实现有消息时顶部悬浮横幅与系统铃声提醒。
  - **Markdown 渲染多场景增强**：抽离 `MarkdownExtras.tsx`，支持无空行块切换（段落直连列表/引用/GFM 表格/`<details>`/Setext 标题且保持流式缓存 100% 逐字一致）、多反引号代码、反斜杠转义、`***粗斜体***` / `__粗体__` / 词边界安全 `_斜体_` / `==高亮==` / `<kbd>` / `<br/>` / `<https://...>` 自动链接 / 安全图片渲染、反引号内管道符安全的 1+ 横线 GFM 表格与粘滞表头、真递归嵌套混合列表与 `<ol start>`、引用/告警块内嵌 Markdown 及轻量双主题代码语法高亮与长代码展开/收起。
  - **全局按钮尺度统一、侧边栏切换器与移动端输入法工作区修复**：新增 `ux-v269.css` 统一四档全局按钮尺寸与圆角，将侧边栏 `Osmat | AgentHub` 切换器改为 `flex: 1 1 auto` 比例分配与同心圆角彻底消除图标/徽标越界；移动端点击工作区自动收起输入框焦点并以 `visualViewport` 对齐的底部安全弹层（`is-mobile-sheet`）展示工作区选择，杜绝唤起输入法时遮挡顶栏与悬空错位。

## [2.6.8] - 2026-12-10

- **桌面版 Osmat Agent 深度对抗性审查修复与 Pi / OMO 架构全面升级（`packages/protocol/src/{m1,harness,v2-product}.ts`, `packages/plugins/src/{wire-sse-parsers,wire-client,wire-gemini,magpie-plugin}.ts`, `packages/harness/src/{agent-loop,agent-loop-helpers,agent-loop-subagents,agent-loop-turn-helpers,agent-tools,omo-dag,production-tool-schemas,production-tools,memory-and-skills}.ts`, `apps/desktop-win/{src-tauri/src/{hub_auth,host_runtime,lib}.rs,crates/win-driver/src/{actuation,uia_and_capture}.rs}`, `apps/server/src/{code-intel-and-edit,http-security,workspace-ops,workspace-browser,osmat-home,product-run-registry,product-run-stream,product-sqlite-schema,product-store-helpers,product-store,routes-product-runtime,routes-product,production-executors,ssrf-fetch,acp-server,routes-agenthub-v3,quickjs-runner}.ts`, `apps/web/src/{types/product.ts,state/{productSessionTree,productApiClient,productSseClient,notificationsBridge,useProductStore,productRunActions}.ts,components/{ComposerSlashAndFileMenu,OsmatRemoteComposer,ComposerAuxiliaryBars,OsmatRemoteTimeline,TimelineToolGroupCard,OsmatRemoteHeader,PromptSkillsMemoryPage,DevicesAndNodesPage}.tsx}`）**：
  - **安全与原生桌面底层加固**：根治 Tauri `hub_auth.rs` 通知脚本 PowerShell 字符串插值注入（改为静态脚本 + 环境变量传参 + 单飞并发守卫），新增独立 `OSMAT_HOST_SHUTDOWN_TOKEN` 关闭鉴权、退出前防阻塞清理与既有机群令牌实测验收；`win-driver` 修复前台聚焦/遮挡校验、`click-point` 独占矩形边界与部分 `SendInput` 键鼠卡键释放，UIA 补充 `Toggle`/`SelectionItem` 缓存；服务端收紧本机白名单（封堵 `:5173`/`:3425` 与宽松 `Content-Type`）、`/v1/internal/shutdown` 阻断代理头与严格令牌门控、`/v1/runs/stream` 放宽至 `32 MiB` 支持多模态大图、屏蔽 `.osmat` 内部目录并放行合法 `..foo` 文件名、修复 `ssrf-fetch` 代理下 DNS 跳过及大响应流无界读取、加固 `acp-server` 坏 `cwd` 拦截与高危命令非交互审批门控。
  - **四协议 Wire 精准对齐与 Harness 深度防护**：Gemini 原生适配器补齐 `thoughtSignature` 跨轮透传、`functionResponse` 与视觉 `inlineData` 分轮、全局唯一调用 ID 及无 `finishReason` 意外断流检测，Magpie 优先路由 `/v1beta` 原生 Gemini 协议；OpenAI Responses/Completions 批处理并行多模态 `tool_result`，Anthropic 消除空/纯空白多模态文本块、按序回传多段签名 `thinkingBlocks` 并严格钳位 `max_tokens <= model.maxOutputTokens`；Harness 新增运行期 `[UNAUTHORIZED_TOOL]` 强制拦截（只读子智能体零越权）、子智能体全层级 `awaitToolApproval` + 独立 `SessionPromptCache`/防抢占父 Steer 与 Todo 队列、移除虚假 `prior-session-read` 令牌、`seedPriorMessages` 压缩摘要置顶防首条 `assistant` 错位，以及 `osmat-home`/`SkillsRegistry` BOM 剥离与标题/摘要全字段安全扫描。
  - **Pi + OMO 核心工程能力跃迁**：落地 Pi 渐进式 `tool_search`（按需加载 + 直接调用自动激活延迟工具）、单工具边界即时 `Steer`（跳过剩余队列调用）、`/compact [focus]` 零模型轮次手动压缩、`keepRecentTokens` 语义边界保尾、65% 预折叠水位线，以及非破坏性树形分支（`branchParentId` + `activeLeafId` 持久化 + 时间线 `< 1/2 >` 兄弟分支切换）；落地 OMO 真实多模型 `omo-dag` Wave 1 并行调度与 `ESCALATE: deep-high` 运行期动态升档（实时推送 `dag_update`）、原子多块三档模糊匹配 `applySmartEdit` + `edit-error-recovery` 邻近行提示 + 改后语法/行数诊断、TypeScript AST 级 `code_outline` 与 `symbol_search` 符号检索、多条待发队列（完整保留附带图片、支持 `Alt+Enter` 入队与"立刻插话"升级）及键盘驱动 `/` 命令与 `@file` 工作区文件补全；同步修复 `ntfy` 中文标题 JSON 推送、`selectSession`/`reattach` 竞态、失败工具组自动展开、移动端审批直达详情复核与桌面巡检折叠锁死问题。
  - **三通道二次对抗性代码审查全量修复**：收紧 `win-driver` 热键（禁用 `WIN`/`META`/`SUPER`、4 键以上组合与 `Alt+Tab`/`Alt+Esc`/`Ctrl+Esc` 焦点逃逸），Tauri `hub_auth.rs` 看门狗改为验权自愈永不永久放弃并为通知子进程增加 10s 强制回收；修复 Wire `WeakMap` 工具数组原地变更缓存失效、Gemini 多段思考签名与 `/v1beta/openai` 兼容路由（严格 OpenAI/Google 禁用 `reasoning_content`）；修复 Harness `activeLeafId: null` 根分支投影、多段压缩去重、只读并行预取隔离与中止清理、65% 软折叠留痕、参数枚举/互斥校验、非对称换行 Diff 与 DAG 失败节点处理；修复服务端 `readToken` 严格磁盘哈希校核、SmartEdit 最小缩进基准、`GET /v1/workspaces/files?recursive=1`、`branchParentId` 分支防提前覆写、`receiptCheck`/`dagSnapshot` 回写、`RunRegistry.finishRun` 实例身份守卫、`/v1/internal/shutdown` 无令牌 fail-closed 403、`ssrf-fetch` 多 IP 固定与搜索全跳 DNS 校验及 `~/.Osmat/skills` 双向同步；前端修复会话树扁平历史兼容、`activeLeafId` 实时推进、重挂队列续发、抽出 `useComposerAutocompleteController` 支持光标位补全/目录钻取/IME 防拦截、图片附件排队与未绑定工作区隔离及 `ntfy` 子路径兼容。
  - **产物重打包与回归验证**：重编译发布版 `osmat-win-driver.exe` 并重打包桌面内置 `osmat-hub.mjs`，新增/扩充四层回归单测套件（`wire-gemini-and-multimodal.test.ts`、`desktop-agent-parity.test.ts`、`desktop-agent-runtime.test.ts`、`desktop-agent-ui.test.ts`）。

- **手机版内置 Osmat Agent 全栈对齐生产一等公民（`apps/android-edge/app/src/main/kotlin/dev/tanner/osmat/{MainActivity.kt,keepalive/{PhoneDirectWireClient,PhoneWireGeminiAndPayloads,OnDeviceAgentRunner,OnDeviceAgentHelpers,AndroidRunRegistry,LoopbackSessionAndRunRoutes,LoopbackV2Routes,LoopbackControlServer,LoopbackHttpCodec,OsmatKeepAliveService,ApprovalActionReceiver}.kt,privilege/EmbeddedPosixShell.kt,security/{SecureConfigStore,SessionStoreSupport}.kt}`, `apps/web/src/{state/{productAndroidBridge,productSseClient,productApiClient,productRunActions,useProductStore}.ts,components/{ComposerWorkspaceMenu,PromptSkillsMemoryPage}.tsx}`, `apps/android-edge/app/src/test/.../{AndroidAgentV265ParityTest,AndroidAgentReviewFixesTest}.kt`, `apps/web/test/android-agent-parity.test.ts`）**：
  - **四协议多模态 Wire 与韧性**：Android `PhoneDirectWireClient` 新增原生 Google Gemini `/v1beta/models/{model}:streamGenerateContent?alt=sse`（`PhoneWireGeminiAndPayloads.kt`，自动清洗 Schema 并剥离 `provider/`），全四协议支持用户上传图片与 `phone_screen_observe` 截屏自动抽离视觉图像块（仅保最新一帧）、Anthropic 思考签名/`redacted_thinking` 与 OpenAI `reasoning_content` 跨轮回传、`usage`/`length`/`Unexpected EOF` 检测，以及首字前 429/502/503/504/529 瞬断重试与毫秒级断连打断。
  - **结构化持久化与循环治理**：`SecureConfigStore` + `SessionStoreSupport` 升级为完整结构化消息落盘（`toolCalls`/`tool_result`/`thinkingBlocks`/`todos`，`toJson()` 同时输出前端 `entries` 树与 `messages`，不落盘图片 Base64），`OnDeviceAgentRunner` 默认上限提升至 25 轮（上限 48）、无损恢复跨轮工具上下文并自动修补悬空 `toolCalls`；触顶明确发 `run_error(MAX_TURNS_EXCEEDED)` 且 `run_done.text` 仅携带末轮正文（根治 6 轮静默截断与尾部重复气泡），补齐 78% 自动压缩、400/413 溢出激进裁剪重试、3 次重复调用熔断、`boulder` 清单续作、实时 Steer 插话与 `EmbeddedPosixShell` `tool_output_delta` 实时输出流。
  - **脱离式后台运行、完整会话路由与实时审批闭环**：新增 `AndroidRunRegistry`（1024 条递增 `seq` 环形缓冲、WakeLock 绑定任务协程而非 HTTP Socket、断流不杀后台任务）与 `LoopbackSessionAndRunRoutes`，放宽 `/v1/runs/stream` 请求体至 28 MiB 并补齐 `GET /v1/runs/active`、`GET /v1/runs/:runId/events?after=`、`POST /v1/runs/:runId/{abort,steer}`、`POST /v1/approvals/:id` 及 `PATCH`/`truncate`/`branch`/`export` 会话路由；高危 Shell 与严格模式工具挂起发 `approval_needed` 并打通后台内联通知 `ApprovalActionReceiver` 真实唤醒协程；修复 `MainActivity.kt` 重载早期 `document.documentElement` 判空异常。
  - **Web `android-standalone` 全功能对齐与双端验证**：抽出 `productAndroidBridge.ts` 统一令牌缓存与 URL `?osmat_token=` 擦除，打通前端脱离运行自动重挂（含冷重载自动查询 `/v1/runs/active` 续接）、后端截断+Overlay 同步、真实审批提交、中断/插话与结构化会话消费，移除 `CashierHardFence` 假审批合成，修正手机端工作区弹窗与 15 项原生工具清单展示，补齐 `AndroidAgentV265ParityTest` 与 `android-agent-parity.test.ts` 回归单测。
  - **独立代码审查加固（7 项）**：收紧 OpenAI/Gemini `reasoning_content` 与非推理模型 `reasoning_effort` 门控并扩展 Claude 5 / Gemini 4 思考预算，补齐原生 Gemini `v1beta` `functionCall` `thoughtSignature` 采集、落盘与跨轮回传；统一磁盘投影 `entries` ID 与前端 SSE ID 并保持并发工具线性 `parentId` 链；顶替旧 Run 前串行等待旧协程落盘完毕，且未配网关带 `truncateBeforeEntryId` 请求绝不误删历史；加固多工具轮次 `branchSession`/`truncateSession`（`beforeEntryId`/`afterEntryId`/`keepCount`）零悬空调用；审批解决或任务中止自动撤回状态栏内联通知；升级 `EmbeddedPosixShell` UTF-8 跨块增量解码与 `__OSMAT_PWD__:` 跨块哨兵过滤，并新增 `AndroidAgentReviewFixesTest` 7 项专项回归单测（`versionCode 20680/20681`）。

- **桌面版内置 Osmat Agent 全栈重构至生产一等公民（`packages/protocol/src/{model,m1,harness,v2-product}.ts`, `packages/plugins/src/{wire-gemini,wire-client,wire-sse-parsers,magpie-plugin}.ts`, `packages/harness/src/{agent-loop-helpers,agent-loop,agent-tools,production-tools,production-tool-schemas,adaptive-router,system-prompt-engine}.ts`, `apps/desktop-win/crates/win-driver/src/actuation.rs`, `apps/desktop-win/src-tauri/src/{hub_auth,host_runtime,lib}.rs`, `scripts/bundle-desktop-hub.mjs`, `apps/server/src/{http-security,workspace-ops,desktop-bridge,ssrf-fetch,production-executors,quickjs-runner,osmat-home,product-run-registry,product-run-stream,product-store,routes-product-runtime,routes-agenthub-v3,acp-server,index}.ts`, `apps/web/src/**`）**：
  - **协议与多模态 Wire 引擎**：新增原生 Gemini `/v1beta/models/{model}:streamGenerateContent?alt=sse` 流式客户端（`wire-gemini.ts`），四协议全面支持 `images` 多模态输入；补齐 Anthropic 签名思考块（`signature_delta`/`redacted_thinking`）回传与扩展思考预算、OpenAI 推理模型 `max_completion_tokens` 与 `reasoning_effort`、重复 `function.name` 增量防拼接、非对象 JSON 工具入参严格拦截、90s SSE 空闲看门狗及首字前 429/502/503/504/529 瞬断重试。
  - **Harness 闭环与核心工具链**：实现跨轮无损 `toolCalls`/`tool_result` 与 `readTokensByPath` 恢复、保尾 78% 自动压缩（绝不误折当前轮未读工具结果）与响应式 `overflow-recovery`、严格 Schema 参数校验、`boulder-todo-continuation` 续作守卫、深度上限为 1 的真实子智能体 `delegate_subagent`、带回滚检查点的 `delete_file`、支持 `cwd` 与实时输出流的 `exec_shell`、联网检索 `web_search`、桌面操控 `desktop_act`、截图转 PNG 自动多模态喂图以及可实时挂起/恢复的 `awaitToolApproval`（支持"本会话免确认"）；清理 QuickJS 生产模式下的模拟比价工具（`productionOnly: true`）并对齐 `<codemode_runtime_api>` 类型声明。
  - **Windows 原生操控与 Tauri 生命周期/鉴权**：`osmat-win-driver` 新增安全门控操控模块 `actuation.rs`（`focus-window`、`invoke-uia`、`set-value-uia`、`click-point` 两跳屏障、`send-keys`，硬禁密码框与受保护进程）并接入 `build:host`/`bundle-desktop-hub.mjs` 自动随包捆绑；Tauri `hub_auth.rs` 引入每进程 CSPRNG `OSMAT_API_TOKEN`（开启令牌时同步封堵 `:5173` 非受控本地源）、退出前调用 `/v1/internal/shutdown` 刷盘再终止进程树、5s Hub 守护自愈与原生桌面提醒命令 `osmat_notify_desktop`。
  - **服务端脱离式运行与 ACP 多轮工具循环**：服务端运行期与 SSE 连接彻底解耦（窗口隐藏或切页不断流），新增 `GET /v1/runs/active`、`GET /v1/runs/:runId/events?after=<seq>` 环形缓冲回放、`POST /v1/approvals/:id` 实时审批唤醒、`POST /v1/sessions/:id/truncate` 与 `POST /v1/internal/shutdown`；接入 `~/.Osmat/skills/` 磁盘技能热发现同步；`acp-server.ts` 由单轮 0 工具升级为完整 `runAdaptiveAgentLoop` 多轮本地工具循环，`/v1/osmat-runner/local-sessions` 透出真实 `executionState` 与 `desktopActive`。
  - **桌面 Web UI 一等体验与回归验证**：前端接入 Tauri `:4390` `X-Osmat-Token` 隔离鉴权与冷启重试、抽出 `productRunActions.ts` 实现多轮分段渲染/`tool_output_delta` 实时输出/脱离运行自动重挂/审批状态恢复、修复 `LiveTurnProgress` 流式文本期间误隐藏前台工具及多轮工具卡片顺序、上线真实 Base64 图片上传与剪贴板粘贴（拒绝假附件占位文案）、升级三态审批横幅与消息编辑重发/重新生成/重试、恢复 Windows 桌面窗口巡检直达入口与顶栏变更检查点胶囊，并新增四层回归测试套件（`wire-gemini-and-multimodal.test.ts`、`desktop-agent-parity.test.ts`、`desktop-agent-runtime.test.ts`、`desktop-agent-ui.test.ts`）。

## [2.6.7] - 2026-12-10

- **Android 启动期主动权限申请与底部引导弹层（`OsmatProactivePermissionCoordinator.kt`, `OsmatNotificationHelper.kt`, `MainActivity.kt`）**：
  - 移除 `targetSdk = 28` 场景下通知权限 2 次重试后的永久静默死锁：每次冷启若通知开关处于开启状态但系统未授权，自动检测系统兼容弹窗并在未获得授权时滑出底部圆角引导弹层直达系统通知页；
  - 通知权限就绪后自动触发系统原生一键"忽略电池优化"授权框，并在渠道被静默降级或处于 vivo/小米/OPPO/华为等默认关闭侧载"悬浮通知"的系统时主动弹出底部弹层引导开启悬浮通知与铃声（确认一次后不再打扰，`versionCode 20670/20671`）。

## [2.6.6] - 2026-12-10

- **Android 顶部悬浮横幅通知与提示铃声修复（`OsmatNotificationHelper.kt`, `AgentHubFcmPayloadHandler.kt`, `OsmatKeepAliveService.kt`, `OnDeviceAgentRunner.kt`, `OsmatPushManager.kt`, `MainActivity.kt`, `AndroidManifest.xml`, `SettingsNotificationsPanel.tsx`, `apps/server/src/fcm-push.ts`）**：
  - 将通知渠道轮换为 `osmat_alerts_v3`（清理旧 `osmat_alerts_v1` / `osmat_alerts_v2` 通道），显式绑定系统默认通知铃声与 `AudioAttributes(USAGE_NOTIFICATION, CONTENT_TYPE_SONIFICATION)`、震动波形与呼吸灯，移除右侧冗余 `setLargeIcon` 缩略图并升级为 `PRIORITY_MAX` + `CATEGORY_MESSAGE` + `VISIBILITY_PUBLIC` 标准圆角图标悬浮横幅，同步补齐后台完成回复本地提醒、前台防重抑制及渠道降级时的 1.5s 防抖提示音兜底；
  - 禁用 Android 10+ GMS 通知代理劫持（`setNotificationDelegationEnabled(false)` 与 Manifest 元数据），`apps/server/src/fcm-push.ts` 回归纯 `data` 高优先级 FCM 载荷，并在移动端通知设置页新增直达 `osmat_alerts_v3` 渠道的"横幅弹窗与铃声设置"入口（`versionCode 20660/20661`）。

## [2.6.5] - 2026-12-09

- **同步 AgentHub Runner `v2.8.69` 与 Antigravity 实测输出速度/TTFT 展示（`agenthub-compat.json`, `apps/web/src/components/AgentHubInsightsPanel.tsx`, `apps/web/test/review-regressions.test.ts`）**：升级内置 `osmat-runner` 至 `v2.8.69`（直读 Antigravity `conversations/*.db` 明文 Protobuf 采集 `created_at`/`viewable_at`/`finished_generating_at` 与 `cache_write`，更新 SHA-256 兼容锁并重打包桌面资源）；同步扩展 AgentHub 用量洞察卡片以消费 `decode_out` / `decode_ms` / `decode_n` / `ttft_ms` / `ttft_n` 实测解码指标（复用 `@xiaoran7/agenthub-remote-core` `formatThroughputFloor`），有实测数据时优先显示"实测输出速度"及"平均首字 X.Xs"，无实测数据时平滑回退"输出吞吐下界 ≥ X tok/s"，并补充双路径回归单测。

- **全栈同类隐患排查与独立对抗性代码审查（`packages/plugins/src/{http-resilience,magpie-cloud-normalizers,magpie-cloud-client,dovet-client,dovet-guards,wire-client,wire-sse-parsers}.ts`, `apps/server/src/{outbound-http,agenthub-client,routes-magpie-plugin,routes-dovet-plugin,dovet-agent-tools,fcm-push,ssrf-fetch,local-integrations,routes-m1,agenthub-runner-sidecar,desktop-bridge,cross-device-bridge,routes-product,routes-product-runtime}.ts`, `apps/desktop-win/**`, `apps/android-edge/**`, `apps/web/src/**`）**：
  - **服务端出站与同构插件**：新增纯同构 `http-resilience.ts` 与服务端 `outbound-http.ts`（`HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 环境代理隧道 + 独立新建套接字重试 + 解压流 `res.once('error')` 转发与关流守卫），统一覆盖 AgentHub、Magpie、Dovet、Wire LLM、FCM Push、SSRF 抓取与本地集成；修复 `err.cause` 吞没（不再裸报 `fetch failed`）、`wire-client`/`fcm-push`/`local-integrations` 缺失 `redirect: 'manual'`、Magpie 失败看板误缓存 8s 及刷新配额未清缓存、Dovet SSE `forbidden` 无限重连与缺握手超时、FCM 401 未淘汰失效 OAuth 缓存及 AgentHub SSE 首包头延迟刷新等同类隐患；
  - **桌面端 Rust 与 Sidecar**：`process_probe.rs` 重构为单句柄内核原子路径校验消除 Win32 PID 复用 TOCTOU；放宽本机回环 HTTP 健康检查与启动超时至 `1.2s–8s`；补齐安装版目录 `osmat-win-driver.exe` / `osmat-runner` 发现、SQLite `-wal`/`-shm` 迁移、双令牌绑定回退及 `doAutoBindToGateway` 末次 `401` 误提前取消响应体缺陷；规范化 `cross-device-bridge` Agent 别名（`claude` -> `claude_code`、`agy` -> `antigravity`）并优先过滤临时工作区；
  - **Android Edge 与设置/路由**：新增 `LoopbackJsonAndHttpSupport.kt` 统一处理无 `WWW-Authenticate` 头 `401` 恢复、安全 JSON 提取与掩码占位防覆写（同步加固 Web/Server/Android 密钥保存与 `clearApiKey`/`clearCfSecret`/`clearAuthCode` 探针）；为 Android `AgentHubGatewayClient` 补齐幂等 `GET` 重试、大载荷 `30s` 超时与 `/sessions`/`/hello` 单飞合并，并修复 `NativeAgentHubKeepAliveStream` 401 暂停与 Dovet/Magpie/Wire 嵌套错误 JSON 崩溃；
  - **Web 前端状态与交互**：清理 `useRemoteDesktopStore`/`useAgentHubStore`/`useProductStore`/`App`/`uiPreferences` 全部 React 19 异步 updater 副作用，新增全局 Toast 去重、引导期 `entries` 保留与多插件轮询结构稳定化，补齐设置/插件探针防重入锁、消除 `dev_*` 内部标识与原始状态枚举泄漏，并加固错误横幅/审批卡片长 URL 零横向溢出；
  - **全量审查与验证**：完成独立对抗性代码审查（零 P0/P1 遗留）；`npm run verify`（`378/378` 文件 `<= 800` 行、`42` 套件 `229/229` 项 Vitest、全工作区 `tsc -b` 与 Web/Server 构建）、Rust `cargo test --workspace`（`29/29`）与 Android Edge JVM 单测（`11` 套件 `55/55`）合计 **313/313** 项测试全绿，桌面端与移动端无头浏览器复验零回归。

- **AgentHub 活跃会话展示、点击路由修复与无闪屏多机体验重构（`agenthubRemoteFold.ts`, `agenthubRemoteClient.ts`, `agenthubSessionTree.ts`, `agentHubDiff.ts`, `agentHubFsm.ts`, `useAgentHubStore.ts`, `useAgentHubActions.ts`, `AgentHubMainStage.tsx`, `OsmatRemoteSidebar.tsx`, `SidebarAgentHubPanel.tsx`, `ComposerRemoteTargetPicker.tsx`, `ComposerWorkspaceMenu.tsx`, `OsmatRemoteComposer.tsx`, `agenthubWorkspaceFormat.ts`, `agenthub-v263.css`, `agenthub-stage.css`, `ux-v264.css`）**：
  - **活跃会话可见与精准打开（Issue #1）**：解析并保留 Runner `universal_preview` / `codex_session_control` / `session_release` / `attach_running` / `available_agents` 能力标志，停止静默丢弃 `resumable: false` 的桌面端运行中会话并将活跃会话置顶分组（`活跃会话 (N)` + `桌面端运行中`/`正在工作` Shimmer）；修复 `agenthubRemoteClient` 过早将 `"unknown"` 覆写为 `"idle"` 的缺陷；`resumeCandidate` 与 AgentHub 官方契约对齐（优先复用已绑定 `hub_session_id`，启用 `mode: "preview"` + `read-only` + `untrusted` 且省略 `agent_type`，保留 Codex 原生 UUID），补充 `navigationEpochRef` 防快点串台、空历史在线绑定会话自动 `preview` 补拉、优先采用 Runner 当前 `host_generation` 及修正"接管"命令（携带 `provider_session_id`，Codex 用 `take_control`、非 Codex 用 `resume`）。
  - **零闪屏热更新与多机切换（Issues #5, #7）**：新增 `agentHubDiff.ts` 结构引用稳定化与 `mergeSlimRunnersWithoutFlash`（后台刷新不再重置骨架屏、不再丢失 `/hello` 候选/能力标志，并修复 React 19 异步更新器延迟执行导致 `hydrateRunnerHello` 漏落盘的缺陷）；新增后台指数退避重连与 45s 静默对账；侧边栏与主输入框支持全量在线/离线工作站自由切换，移除冗余手动刷新图标按钮。
  - **统一"新建对话"与工作区/Agent 明确反馈（Issues #8, #9）**：移除 AgentHub 侧边栏重复的 `+ 新建` 按钮，将统一的"新建对话"入口上提至共享侧栏顶部直达主界面融合输入框；工作区浮层展示干净的目录名与规范化路径（自动去重并过滤临时/测试目录与原始 `ws-*` 内部标识）；彻底移除冗余的"自动"引擎项，默认选中具体可用 Agent，并在输入框顶部胶囊、动态占位提示与工具栏显式选择器中实时呈现当前目标工作站、目录与 Agent。

- **AgentHub 网关连接韧性、代理支持与错误横幅零溢出（`agenthub-client.ts`, `routes-agenthub-v3.ts`, `v21-agenthub-and-tiers.test.ts`, `SidebarAgentHubPanel.tsx`, `AgentHubRemoteCard.tsx`, `ux-v264.css`, `agenthub-stage.css`，Issue #4）**：
  - 服务端 `AgentHubGatewayClient` 新增幂等 `GET` 瞬断重试（最多 2 次退避重试并切换至 `agent: false` 独立新建套接字 `requestViaFreshNodeHttp` 绕开 Cloudflare/TUN 失效 keep-alive 池，覆盖 `UND_ERR_SOCKET`/`ECONNRESET`/`ETIMEDOUT` 及 `502`/`503`/`504`/`520`/`522`/`524`，严格不重试 `POST`/`PUT`/`PATCH`/`DELETE` 与 `3xx`/`4xx`）；补齐 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` 环境代理隧道与 `CONNECT` 支持、`/v3/remote/sessions` 与 `/hello` 并发单飞合并（消除启动 3 倍重复请求）、提升 `/hello`/`/events`/`/usage` 超时至 `30s` 并为 SSE 增设 `25s` 建连超时；提取嵌套 `err.cause` 输出结构化 `causeCode`/`host`/`path`/`attempts` 精简诊断文案（`/v1/agenthub/{status,overview}` 同步透出）。
  - 前端将超长网关报错收口为单行摘要 + 可展开 `<details>`（修复 flex 列换行导致的展开横向裁切，桌面端与移动端零横向溢出），同时修复侧栏高密度活跃行元数据越界问题。

- **全端模型列表拉取逻辑修复与错误去重（`routes-v2.ts`, `routes-product.ts`, `LoopbackMagpieRoutes.kt`, `MagpieCloudGatewayClient.kt`, `MagpieModelProbeSupport.kt`, `productConfigActions.ts`, `SettingsConnectionPanel.tsx`, `model-fetch-settings.test.ts`，Issue #2）**：
  - 打通桌面服务端与 Android 回环双端 `POST /v1/models/probe`，允许使用输入框中尚未保存的 `baseUrl` 与 `apiKey` 直接拉取模型列表（留空或掩码占位时自动回退已保存密钥，支持 `clearApiKey`），兼容 `{data:[]}`、`{models:[]}` 与裸数组响应及 `/v1/models`、`/v1/chat/completions` 后缀规范化，并修复浏览器直连触发多余 CORS 预检头的问题；
  - 修复 Android `MagpieCloudGatewayClient` 解析嵌套 JSON `{"error":{...}}` 对象抛 `IllegalArgumentException` 将 401 误报为 502 的缺陷，精准透传真实 DNS/超时/HTTP 状态码错误，不再一律误报"请先保存有效地址与密钥"；设置页补充同步防重入锁与 Toast 去重，消除双击/重试时重复弹出两条相同错误提示。

- **`osmat-runner` v2.8.68 一体化收口、原生状态探针与本机平滑切换（`agenthub-compat.json`, `crates/osmat-runner/src/{config,discovery,process_probe}.rs`, `src-tauri/src/{runner_runtime,host_runtime,lib}.rs`, `agenthub-runner-sidecar.ts`, `osmat-runner-and-presence.test.ts`，Issues #3, #6）**：
  - 升级内置 `osmat-runner` 至 `v2.8.68`（更新 SHA-256 兼容锁并重打包桌面资源），Rust `runner_runtime.rs` 与服务端 `agenthub-runner-sidecar.ts` 统一自动无损迁移旧配置至 `~/.Osmat/runner/` 并强制透传 `--identity`/`AGENT_PLATFORM_IDENTITY` 与 `--db`，避免回退读取旧目录；`host_runtime.rs` 在 Node `>= 22.16`/`24+` 启动本机 Hub 时自动附加 `--use-env-proxy`。
  - 新增纯 Win32 原生进程与回环状态探针 `process_probe.rs`（`1500ms` 读超时、双令牌过渡兼容、识别重复 Runner 与旧启动项、安全接管旧版独立 Runner 与非破坏性备份），加固 `runner_runtime.rs` 生命周期判定（`http_reachable || external_pid.is_some()` 防高负载误判重复拉起）与指数退避崩溃自愈；验证门禁 `npm run verify`（`374` 文件 `<= 800` 行、`42` 套件 `217` 项 Vitest 全绿）、Rust `cargo test --workspace`（`29/29`）与 Android 单元测试全部通过。

- **全仓单测贡献度审计与无损精简重构（`apps/server/test`, `apps/web/test`, `packages/{harness,mobile-bridge,plugins}/test`, `apps/android-edge/app/src/test`, `apps/desktop-win/src-tauri/src/host_runtime.rs`）**：按统一 100 分贡献度标尺对全仓 65 份独立测试文件与 4 处 Rust 内联测试模块完成审查，在 100% 保留全部 P0 安全围栏与协议契约断言前提下，总测试文件由 65 份收敛至 **51 份（-14）**、测试代码由 21,105 行精简至 **17,542 行（-3,563 / -16.9%）**，3 处测试文件 `>650` 行告警全部清零：
  - **Web 前端（`apps/web/test`）**：15 -> **10 份（-5）**、5,569 -> **3,647 行（-34.5%）**、97 -> **70 项**（最高 622 行）；清理 25 处脆弱的 CSS/TSX/目录遍历 `readFileSync` 源码字符串扫描、重复 mock store 与文案快照，退场 6 份里程碑/审计杂糅文件并将全部真实行为与安全断言收口至 `agenthub-ui-and-timeline.test.ts` 等领域测试。
  - **Server 服务端（`apps/server/test`）**：24 -> **19 份（-5）**、6,964 -> **6,141 行（-11.8%）**、85 -> **66 项**（最高 540 行）；将 `deep-audit-regressions`、`review-regressions`、`round2-routes`、`m4-e2e-routes`、`perf-optimizations` 中的有效 P0 断言无损合入对应领域测试（9 项跨包用例同步移交 `packages/*/test/`），并消除硬编码版本号（改为 `SERVER_VERSION`）、固定测试端口（`42991`/`41999`/`41998` -> `0`）、死分支断言与 `.osmat-workspace/` 工作目录污染。
  - **同构核心包（`packages/{harness,mobile-bridge,plugins}/test`）**：15 -> **11 份（-4）**、4,119 -> **3,653 行（-11.3%）**、85 -> **67 项**（最高 574 行）；承接服务端移交的 9 项同构核心边界用例，修复 `harness` 测试跨包直引 `mobile-bridge/src` 的边界越权，将 `round2-guards.test.ts` 重命名为 `security-guards.test.ts` 并退场 4 份冗余/审计文件。
  - **原生端（Android Kotlin / Desktop Win Rust）**：Android 将 5 份波次/审计测试无损重构为 `AgentHubGatewayClientTest`、`EmbeddedTermuxAndPosixShellTest`、`LoopbackControlServerTest`、`OnDeviceRuntimeAndSecurityTest`、`ShizukuAndCashierFenceTest` 五大领域套件（保持 11 份、4,239 -> **3,895 行（-8.1%）**、53 -> **52 项**、最高 589 行，移除唯一 `strings.xml` 静态扫描并加固全局异常处理器 `try/finally` 恢复）；Desktop Win `host_runtime.rs` 裁剪 6 行 `Cursor::take(128)` 标准库同义反复（214 -> **206 行**，9 项全绿）。

## [2.6.4] - 2026-12-09

- **左侧边栏 `Osmat | AgentHub` 纯列表解耦、删除独立大厅与主界面统一工作区创建（`OsmatRemoteSidebar.tsx`, `SidebarAgentHubPanel.tsx`, `OsmatRemoteHeader.tsx`, `ComposerWorkspaceMenu.tsx`, `ComposerRemoteTargetPicker.tsx`, `OsmatRemoteComposer.tsx`, `CommandPaletteAndCheckpoints.tsx`, `experienceContinuity.ts`, `viewPreloader.ts`, `App.tsx`）**：
  - 彻底删除独立 AgentHub 欢迎大厅（`AgentHubHubStage` / `AgentHubHubSections`）；左侧边栏顶部切换器收敛为纯列表切换 `Osmat | AgentHub`（`role="tablist"`/`aria-selected`），切换仅刷新侧边栏会话列表而不改动主舞台，Dovet 入口移至顶栏图标按钮（附未读角标）；
  - 主界面工作区选择器新增「本机 Osmat | AgentHub 工作站」分段切换与内置远端工作站/引擎/目录选择，支持直接从主输入框创建本机或远端工作站会话；远端会话顶栏移除拥挤返回胶囊，改为两行标题与状态副标。

- **多级导航设置重构、用量统计迁入设置、复用 `platform.example.com` 与"远程操控"文案收口（`OsmatSettingsPage.tsx`, `SettingsUsagePanel.tsx`, `SettingsCrossDevicePanel.tsx`, `SettingsKeepAliveSubPanel.tsx`, `SettingsConnectionPanel.tsx`, `SettingsPluginsAndSystemPanels.tsx`, `SettingsChatAndNotifPanels.tsx`, `SettingsNotificationsPanel.tsx`, `uiPreferences.ts`, `ContextHostTelemetryCard.tsx`, `DeviceDetailSheet.tsx`, `RemoteDesktopRouteForm.tsx`, `RemoteDesktopStage.tsx`, `RemoteDesktopStageChrome.tsx`）**：
  - 在设置页新增独立「用量统计」分类（聚合多机工作站 Token/费用/热力图/能力洞察、Magpie 配额账本与本机会话统计），并细化连接、执行器/跨端互控、对话显示与通知/保活的多级下钻导航；
  - 平台登录默认预填 `https://platform.example.com` 统一账号，新增「跨端互控与远程操控」子页提供手机操控同账号电脑 Tool、电脑操控同账号手机 Tool、允许远控本机及远程操控复用 `osmat-runner` 通道开关；
  - 全面清理面向用户的 `OpenUU` 与旧"远程桌面"文案，统一命名为"远程操控"（保留源码/文档上游 MIT 署名与协议守卫）。

- **AgentHub 渲染修复、相邻工具合并、思考过程全局开关与全功能输入框（`AgentHubMainStage.tsx`, `AgentHubComposer.tsx`, `AgentHubActivityGroup.tsx`, `AgentHubMessageCard.tsx`, `LiveTurnProgress.tsx`, `live-progress.css`, `TimelineToolGroupCard.tsx`, `OsmatRemoteTimeline.tsx`, `ux-v264.css`）**：
  - 修复 `LiveTurnProgress` 后台任务运行期间与底部 Shimmer 双行重复显示及按钮多行居中错乱问题，补齐真实 `isStreamingAssistant` 计算；
  - 修复单工具项误走助手消息卡片渲染的缺陷，为本机与 AgentHub 双端新增连续/黏连工具自动合并折叠（原生 `<details>` + `details::details-content` 平滑过渡），并将"显示思考过程"/"显示工具动态"/"自动合并相邻工具调用"开关同时接通本机与 AgentHub 会话；
  - 移除输入框上方臃肿的双层控制卡片，替换为轻量单行状态提示条、"继续这一步"快捷芯片以及对齐 AgentHub 的 `AgentHubComposer`（`field-sizing: content` 自适应输入、IME 安全回车、`+` 附件/图片粘贴与快捷指令、旁观/接管切换、权限模式、思考深度、排队与中断按钮）。

- **Android 原生后台长连接保活加固（`NativeAgentHubKeepAliveStream.kt`, `OsmatKeepAliveService.kt`, `OsmatNotificationHelper.kt`, `LoopbackControlServer.kt`, `LoopbackV2Routes.kt`, `MainActivity.kt`, `AndroidManifest.xml`）**：
  - 默认开启静默低打扰前台保活（`IMPORTANCE_MIN`），新增 `ACCESS_NETWORK_STATE` 与 `ConnectivityManager.NetworkCallback` 切网自动瞬时重连；
  - 在 `OsmatKeepAliveService` 原生层常驻维护 `NativeAgentHubKeepAliveStream` 上游 SSE 长连接与 512 条环形事件缓冲，WebView 切后台或熄屏冻结时上游连接保持存活，返回前台按 `Last-Event-ID` 零丢帧回放。

- **`osmat-runner` 单点复用登录、远程操控复用 Runner 通道与双向跨端互控原生 Tool（`agenthub-client.ts`, `agenthub-runner-sidecar.ts`, `cross-device-bridge.ts`, `routes-agenthub-v3.ts`, `routes-product-runtime.ts`, `index.ts`, `crates/osmat-runner/src/remote_control.rs`, `AndroidCrossDeviceBridge.kt`, `OnDeviceAgentRunner.kt`, `remoteDesktopClient.ts`, `SettingsCrossDevicePanel.tsx`, `AgentHubRunnerSidecarCard.tsx`, `DeviceDetailSheet.tsx`, `ContextHostTelemetryCard.tsx`, `v264-phase2-runner-and-cross-device.test.ts`, `AndroidCrossDeviceBridgeTest.kt`）**：
  - 复用 `platform.example.com` 统一账号体系：`POST /v1/agenthub/login` 成功后自动经 `/v1/device-bindings` 申请一次性绑定码并调用本机 `osmat-runner` `:4200/api/device/bind` 完成单点绑定（同时提供 `POST /v1/desktop/osmat-runner/auto-bind` 一键按钮，并修复 `gateway-sync.json` 提示误判已绑定的边界问题）；
  - 远程操控通道复用 `osmat-runner`：桌面端登录后自动向平台通告非敏远程操控元数据（9 位设备码与 Tailnet/自建中继，严禁传 PIN 且硬禁第三方公共中继），手机/远端打开"远程操控"前自动经 `POST /v1/remote-control/session` 回填实时通道与设备码；Rust `osmat-runner` 新增 `remote-control-status` 子命令与结构化采集；
  - 原生集成可开关的双向跨端互控 Tool：手机端 Osmat（`OnDeviceAgentRunner`）原生注册 `pc_list_devices` / `pc_control` 操控同账号在线电脑，电脑端 Osmat（`CrossDeviceBridge`）原生注册 `remote_phone_list` / `remote_phone_control` 操控同账号在线 Android 手机（支持 `platform.example.com` 移动节点中继与本机 ADB 双轨，严格遵循设置开关与 `CashierHardFence` / `safety_gate` 安全围栏）。

- **全栈代码审查 P0/P1/P2 全量加固（Server / Harness / Rust / Web / Android）**：
  - **服务端与 Rust**：`autoBindToGateway` 补齐真实 `osmat-runner` 所需的 `local-web.token` Bearer 鉴权、`GET /` `X-AgentHub-Csrf` 令牌提取、`redirect: 'manual'`、单飞锁与 Tauri 托管防双起门禁；`binding.json` 优先读取真实 `"gateway"` 键且失败绝不写 `gateway-sync.json` 伪装已绑定；桌面 `localPhoneAdapter` 持久化单实例保住 `CashierHardFence` 与 `cachedNodes` 并修复无参 `media` 误按音量减；全链路统一严格 URL 净化（硬拦 `1kb.ren`/`iroh.link`/`n0.computer`、拒绝内嵌凭据与伪造内网域名）；对齐 `runner.hello`、`connect(mode="create", initial_prompt)` / `send_prompt(text)` 与 `/v3/remote/runners/:id/system` 契约；默认将 `allowRemoteDeviceControl` 收紧为 `false`；修复 `agent-loop.ts` 只读工具并发预取因默认跨端 Tool 被静默关闭的问题；
  - **Web 前端与渲染**：`AgentHubComposer` 的 `+` 与权限弹窗改为 `createPortal` + `position: fixed`（彻底消除 `overflow-x: auto` 裁切）；修复关闭 `mergeAdjacentTools` 时双端未能拆开连续工具的问题；把 `<AgentHubTurnDiffRollup>` 移出 `<details>` 确保默认可见；补齐 `ComposerRemoteTargetPicker` 与远端胶囊 CSS 样式、`Ctrl+K` 切回本地舞台、原子 `initial_prompt` 创建远端会话（去 650ms 盲等并保留失败草稿与引用）、设置页 `*SubTarget` 清理、最后 2 处"远程桌面"残留清理、浅色月光顶栏副标题对比度与远控/跨端异步防重错误处理；
  - **Android 保活与安全**：`LoopbackV2Routes` 与 `NativeAgentHubKeepAliveStream` 打通 `?after=&epoch=` 续传与 `: cursor <n>` 游标解析（消除后台切回绕过保活与双流问题），杜绝未登录假 `200 OK`、实现 6 MiB 字节上限防 OOM、Epoch 滚动清场、400 游标复位与 401/离线暂停；`ShizukuStepExecutor` 在 `CashierHardFence` 阻断时彻底跳过截屏并脱敏 UI 节点，远程 `termux_exec` 强制校验非锁屏与 StrongBox 武装；新增 `POST /v1/cross-device/invoke`、长轮询降耗电与 `OsmatKeepAliveService` 生命周期防竞态加固；
  - **真机/模拟器 E2E 联调修复**：修复 `useAgentHubStore` / `agenthubRemoteClient` / `agentHubPreload` 中全局游标与 SSE 突发帧（`receipt` + 压缩版 `history/snapshot_updated` + `tokenUsage`）提前污染 `httpCursor` 导致新恢复会话永久跳过 `history/snapshot` 的 P0 竞态，并新增待回执/空会话 1.5s 有界补拉；修复 Android `AgentHubGatewayClient.wrapJsonOrError` 对大体积 `/hello` 与 `history/snapshot` 执行全量 `JsonElement` DOM 解析再 `toString()` 重序列化引发的 111MB 堆耗尽与 ANR（改为零 DOM 透传）；同步 Android `LoopbackControlServer.SERVER_VERSION` 与 `MagpieCloudGatewayClient` UA 为 `2.6.4`；修复移动端设置页长标题与搜索胶囊重叠、弹出工作区选择器中品牌 SVG 因 `loading="lazy"` 延迟空白、以及辅助底部抽屉安全区留白。
  - 全量验证门禁通过：Vitest、Rust `cargo test --workspace`、Android `testArm64DebugUnitTest` 与全仓 `<= 800` 行检查全部全绿。

## [2.6.3] - 2026-12-09

- **移动端后台耗电与防杀保护直达入口（`VivoPowerGuide.kt`, `MainActivity.kt`, `OsmatNativeStatusJson.kt`, `AndroidManifest.xml`, `notificationsBridge.ts`, `SettingsNotificationsPanel.tsx`, `SettingsFcmPushPanel.tsx`）**：新增 `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` 权限与国产主流 ROM 电源/自启动包可见性声明，升级 `VivoPowerGuide` 覆盖 vivo/iQOO（OriginOS）、小米/红米、OPPO/一加/真我、华为/荣耀与原生 Android 的后台耗电管理、电池优化白名单与自启动/关联启动一键跳转；手机端「设置 -> 通知与提醒」与 FCM 子页直接展示实时白名单状态与三项快捷跳转入口（桌面端严格隐藏）。

- **FCM 高可达推送闭环加固（`fcm-push.ts`, `routes-product-runtime.ts`, `OsmatPushManager.kt`, `OsmatNotificationHelper.kt`）**：服务端回合完成、异常与 `approval_needed` 改为原生自动触发 FCM（不再依赖前端 WebView 存活），新增 15 秒同事件去重、结构化投递日志、`android.ttl: "3600s"` 与 `android.notification.proxy: "ALLOW"`；Android 端开启 API 29+ `setNotificationDelegationEnabled(true)` 并兼容系统/GMS 代理通知点击深链（`sessionId` / `runner_id` + `hub_session_id`）。

- **代码审查 P1/P2 全量加固（`tray_and_selftest.rs`, `lib.rs`, `runner_runtime.rs`, `crates/osmat-runner/src/{config,discovery}.rs`, `osmat-home.ts`, `agenthub-runner-sidecar.ts`, `AgentHubToolCard.tsx`, `AgentHubTurnDiffRollup.tsx`, `AgentHubActivityGroup.tsx`, `MagpieStage.tsx`, `ContextHostTelemetryCard.tsx`）**：
  - 修复 `--headless-tray` 开机静默驻留后从托盘左键/菜单打开工作台漏拉起本机 Hub（`:4390`）的问题，并将 `setup_tray_icon` 与自测逻辑拆至 `tray_and_selftest.rs`（`lib.rs` 降至 658 行）；
  - 为 `runner_runtime.rs` 引入不可逆 `APP_SHUTTING_DOWN` 退出门禁，彻底消除应用退出与并发启动拉起孤儿 `osmat-runner` 的竞态；
  - Rust 与服务端双端配置读取及无损迁移升级为按文件 `mtime` 新鲜度优先（同步过渡期 `~/.agenthub/` 改名/改绑且绝不覆盖更新的 `~/.Osmat/runner/` 配置），本地 CLI 目录扫描改用 `symlink_metadata` 跳过符号链接与 Windows NTFS 联接点；
  - `AgentHubToolCard` 与 `AgentHubTurnDiffRollup` 扩展支持解析位于 `item.output` / `item.text` 的 unified diff 且不重复渲染原始输出；`AgentHubActivityGroup` / `AgentHubToolCard` 流式转失败态自动展开；`MagpieStage` 切换网关或点击"刷新数据"同步重拉模型目录；右侧栏 `ContextHostTelemetryCard` 自动合并本机与同名在线 Runner 芯片并补充本机自连远控提示。

- **原生 `osmat-runner` 一体化随启、内置打包、Rust Workspace Crate 与 PC 活跃态智能防打扰（`crates/osmat-runner/`, `src-tauri/src/runner_runtime.rs`, `host_runtime.rs`, `lib.rs`, `tauri.conf.json`, `stage-agenthub-runner.mjs`, `osmat-home.ts`, `agenthub-runner-sidecar.ts`, `routes-agenthub-v3.ts`, `fcm-push.ts`, `AgentHubRunnerSidecarCard.tsx`, `SettingsPluginsAndSystemPanels.tsx`）**：
  - 将 `osmat-runner` 正式打入桌面端 `resources/runner/` 打包清单并由 `stage-agenthub-runner.mjs` 执行 SHA-256 双向验签，生命周期托管上收至 Rust `runner_runtime.rs` 独立 `FloorJobCage`（随 Osmat 启动与 `--headless-tray` 开机静默托盘驻留自动拉起、保留 `:4200` 旧版 Runner 只读复用防撞车、退出 `< 2 ms` 原子清场），补齐 HKCU Win32 原生开机自启注册表开关与托盘重启菜单；
  - 新建原生 Rust `apps/desktop-win/crates/osmat-runner`（含 `osmat-runner-native` CLI），静态链接 `osmat-win-driver` 实现零子进程原生 Win32 硬件遥测、多 CLI 根目录发现与 `~/.Osmat/runner/` 统一配置主目录（支持一键无损迁移旧 `~/.agenthub/` 配置并保留原 `device_id`）；
  - 控制面新增 `/v1/desktop/osmat-runner/{status,start,stop,migrate-legacy}`、`/v1/osmat-runner/local-sessions`（导出 PC 本机 Osmat 对话会话供跨端发现）、`/v1/desktop/presence` 与 `FcmPushService` `suppressWhenPcActive` 智能门控（电脑活跃操作时自动静默手机重复推送，离席空闲恢复，显式测试推送不受静默影响），设置页同步开放对应开关。

- **Windows 桌面端通知与多端设置个性化区分（`notificationsBridge.ts`, `SettingsNotificationsPanel.tsx`, `useAppNotifications.ts`, `SettingsAppearanceSection.tsx`, `OsmatSettingsPage.tsx`, `legacy-bridge.css`）**：桌面端（Windows Tauri）移除无效的 Android/浏览器站点通知权限拦截墙与刷屏白底错误 Toast，统一改用系统状态友好判定并桥接应用内优雅桌面提醒；严格区分移动端与桌面端配置——桌面端隐藏 `Firebase 手机推送 (FCM)`、触感反馈、Android 后台保活与手机"熄屏/OLED 省电"措辞，移动端完整保留原生权限门禁、FCM 与保活选项；补齐 `.pill-warn` 与 `.pill` 对比度令牌。
- **AgentHub 最新渲染体系与输入框全量对齐（`AgentHubThinkingAccordion.tsx`, `AgentHubToolCard.tsx`, `AgentHubTurnDiffRollup.tsx`, `AgentHubActivityGroup.tsx`, `AgentHubMessageCard.tsx`, `AgentHubMainStage.tsx`, `agenthub-stage.css`, `agenthub-v263.css`）**：修复 `.ah-prompt-form` 在桌面端被压成白底右偏窄框的布局缺陷，统一套用 `.remote-composer-shell` 横排玻璃输入框；同步移植 AgentHub Web `v2.8.67` 渲染管线（`settledConversationItems`、`groupConversationItems`、`splitThinkingContent`），将原始 `<thinking>` 文本折叠为手风琴、连续工具调用收口为安静活动组并清洗 `[local_path_redacted]` 噪声、文件改动自动汇总 `TurnDiffRollup`。
- **左侧边栏模式切换、AgentHub 会话树重构与极简舞台（`OsmatRemoteSidebar.tsx`, `SidebarAgentHubPanel.tsx`, `AgentHubBrandIcon.tsx`, `agenthubSessionTree.ts`, `useAgentHubStore.ts`, `AgentHubHubStage.tsx`）**：将 `对话 | AgentHub | Dovet` 模式切换器迁入左侧边栏顶部，普通模式仅展示本地对话，AgentHub 模式展示完整工作站会话体验（工作站选择、带厂商图标的 Agent 筛选器、搜索、实时状态圆点 + 流动光晕 Text Shimmer 如"正在工作 / 桌面端运行中"、合并 `/hello` 发现候选以真实中英文标题替换目录占位并彻底消除原始 `"unknown"`、悬停复制 ID 与分页）；移除 AgentHub 中央臃肿概览大墙，改为居中极简欢迎舞台并保留多机洞察、本机 Runner 与远控入口。
- **右侧辅助侧栏实时电脑信息、全舞台一键远程桌面入口与 `osmat-runner` 超集架构蓝图（`ContextHostTelemetryCard.tsx`, `RemoteDesktopOverlayHost.tsx`, `OsmatContextSidebar.tsx`, `App.tsx`, `context-sidebar.css`, `mchose-glass.css`, `docs/11-OSMAT-RUNNER-AND-SUPERSET-ROADMAP.md`, `docs/00-INDEX.md`）**：将 `useRemoteDesktopStore`、`DeviceDetailSheet` 与懒加载 `RemoteDesktopStage` 上提至应用根节点，使任意页面（对话 / AgentHub / Magpie / Dovet）均可从右侧辅助侧栏实时查看本机及多工作站 CPU/内存/磁盘/电源/OpenUU 状态并一键直达远程桌面与设备详情；新增 `docs/11-OSMAT-RUNNER-AND-SUPERSET-ROADMAP.md` 系统梳理 Osmat 成为 AgentHub 超集、原生集成随启 `osmat-runner` 并实现"电脑一个 Osmat、手机一个 Osmat"的 8 大现状缺口与 P0–P4 演进施工图。
- **右侧辅助侧栏拖拉调宽（`OsmatContextSidebar.tsx`, `context-sidebar.css`, `useProductStoreAux.ts`, `useProductStore.ts`）**：为桌面停靠态右侧栏补齐左侧边缘垂直拖拽手柄（`280px–580px`，默认 `356px`，持久化至 `localStorage`，支持双击复位、键盘方向键调节与 CSS 缩放坐标换算）。
- **顶栏 Magpie 官方图标入口与全屏 Magpie 控制台（`Icons.tsx`, `OsmatRemoteHeader.tsx`, `MagpieStage.tsx`, `magpie-stage.css`, `magpiePluginClient.ts`, `App.tsx`, `experienceContinuity.ts`）**：将顶栏冗余文字胶囊与超长原生 `title` 提示替换为官方 `IconMagpie` 图标按钮（附在线状态点），点击直达全屏 `MagpieStage` 控制台，一站聚合配额监控、用量分布（按模型/按渠道）与请求账本、上游账号池/并发/实时追踪、模型目录与云端 MCP 开关以及内联网关配置（严守只读边界）。
- **滚动条现代标准化与"纯净空白"/实体/极透视觉风格全局统一（`cds-tokens.css`, `product-v2.css`, `remote-shell.css`, `shell-settings-v26.css`, `acrylic-and-backdrop.css`, `mchose-glass.css`, `SettingsBackgroundSheet.tsx`）**：按 `modern-web-guidance` 统一启用标准 `scrollbar-color` + `scrollbar-width: thin` 与 `@supports not (scrollbar-color: auto)` 回退，消除 Windows 亮白粗滚动条；将实体浅/深色、`纯净空白` 与通透磨砂统一至同一套冷调岩灰（Cool Slate）中性色阶与圆形窗控按钮，极透壁纸模式下切换 `color-scheme: dark` 与暗色烟熏玻璃 Toast/浮层/滚动条，消除刺眼白块。

## [2.6.2] - 2026-12-08

- **修复输入框工具栏像素裁切、极透玻璃文字可读性与顶栏白底白字冲突（`shell-settings-v26.css`, `remote-timeline-composer.css`, `ux-craft.css`, `acrylic-and-backdrop.css`, `mchose-glass.css`）**：将 `.composer-tool-btn` / `.composer-workspace-pill` / `.stage-switch-btn` 行高由 `line-height: 1` 提升至 `1.35–1.38`（字号由 `0.78125rem` 整数化为 `0.8125rem`，`.composer-tool-label` 补 `padding-block: 1px` 并将 `.remote-composer-left` 改为 `overflow-x: clip; overflow-y: visible`），彻底消除中文上下笔划被削顶削底与半像素图标偏移；修复 `acrylic-and-backdrop.css` 在浅色极透暗夜壁纸（`data-ultra-glass="true"`）下用更高权重把 `.stage-switch-btn.active` 覆盖成白底白字隐身胶囊以及把设置搜索栏变成突兀纯白块的 Bug；为暗色/极透玻璃侧边栏、卡片、输入框与语义色（`--danger-ink` / `--ok-ink` / `--remote-muted`）建立自适应对比度下限与亮区护字底膜，确保压在亮色桂花壁纸上仍满足 WCAG AA 可读性。
- **修复 Magpie `v0.1.5819` 配额卡片解析缺失、账号区分与刷屏折叠（`magpie-cloud.ts`, `magpie-cloud-client.ts`, `magpiePluginClient.ts`, `MagpieTelemetrySheet.tsx`, `magpie-plugin.css`）**：兼容实时 Magpie 返回的 `windows[].used` 百分比字段、`display` / `amount` / `aside` 子窗口、`user` / `alias` 账号标识与 `balance` 余额型卡片，在服务端与前端双端归一化中完整保留并渲染多窗口进度条（如 Codex `5 hours` + `7 days`）与本地化重置时间；按"已就绪配额卡 -> 状态异常卡 -> 按需拉取未查询账号（`not read yet` 如 `agy-cli` 折叠收纳并标明具体账号）"分层展示，并解除设置页内嵌模式 `430px` 固定高度裁切。
- **修复 Android 通知权限启动状态机、冷启/授权后 FCM 漏同步与点击通知深链直达（`OsmatNotificationHelper.kt`, `OsmatPushManager.kt`, `MainActivity.kt`, `OsmatNativeStatusJson.kt`, `androidPushSync.ts`, `App.tsx`, `SettingsFcmPushPanel.tsx`）**：将首启通知权限请求迁至 `MainActivity.onResume()` 并延后未授权态 `osmat_alerts_v2` 预建，避免 `targetSdk=28` 在 `onCreate` 提前建渠道破坏 Android 13+ 系统兼容弹窗与 `500ms` 竞态误标已弹窗；引入单次启动防抖 + 首次拒绝下次冷启重试 + 第 2 次拒绝/触发 `USER_FIXED` 永久退避的状态机（设置页手动授权先行判定再落盘）；原生 `OsmatPushManager` 在令牌就绪、轮换与权限授予后通过 `osmat-fcm-token-ready` 与指纹去重自动同步至 Osmat Hub 与已开启的 AgentHub 网关，消除首次冷启竞态漏注册及 `350ms` 盲等；打通 `EXTRA_SESSION_ID`（`onCreate`/`onNewIntent`/`consumePendingDeepLinkSession` + `osmat-open-session`）点击通知直达 AgentHub 远端或本地会话，并补齐 Android JUnit 与 Vitest 回归用例。

## [2.6.1] - 2026-12-08

- **全组件迈从风冰透玻璃拟态与头栏/输入框比例重构**：新增 `apps/web/src/styles/mchose-glass.css` 建立统一的凉感珠光/烟熏磨砂玻璃令牌体系（`in oklab` 光学渐变、高光细描边、内顶反光与柔和漫反射投影，兼容深浅双模、极透暗夜壁纸、零雾化及 Windows Forced Colors 高对比度回退），覆盖顶栏胶囊组（`OsmatRemoteHeader.tsx` 新增 `.header-glass-group` 胶囊化工具图标与桌面圆形玻璃窗控按钮）、欢迎横幅、输入框、侧边栏/抽屉、时间线气泡、AgentHub 工作站卡片、Dovet/Magpie 面板、设置页与全部浮层弹窗；同步重构顶栏舞台切换器（取消触屏 `40px` 膨胀，收紧至桌面 `34px` / 移动 `30px`）与底部输入框（消除欢迎页移动端双层水平内边距使宽度由 `~300px` 展宽至 `340–370px`，锁定 `.remote-composer-left` 单行不折行并精简工作区条/输入行/按钮高度，使空态高度由 `~220px` 降至 `120px` 且在 `360px` 极窄屏零重叠零裁切），已通过 `390×844`、`360×800` 与 `1280×800` 浏览器实机视觉验收。
- **Osmat Android FCM 对接 AgentHub 网关与防重响独立开关**：Android 端新增 `AgentHubFcmPayloadHandler` 统一解析 Osmat 原生推送与 AgentHub `v2.8.65+` data-only 推送（覆盖 `approval`/`cancel_approval`/`question`/`cancel_question`/`reply`/`desktop_idle`/`error`/`test`、`event_id` 128 路 5 分钟去重与确定性通知 ID 自动撤回），`AgentHubGatewayClient` + `OsmatPushManager` 在用户显式启用后支持令牌轮换自动续签至 `/v3/remote/push/fcm/register`；Web 端补齐 `/v3/remote/push/fcm/{status,register,unregister,test}` 封装并在 `SettingsFcmPushPanel` 新增默认关闭的「同步接收 AgentHub 远端推送」独立防重开关与测试推送入口；Vitest（`48` 套 `234` 项）与 Android JUnit 全绿。
- **设置页系统通知总开关、首次启动主动授权与权限门禁**：在"设置 -> 通知与提醒"顶部新增 **"开启通知"** 总开关与权限状态栏（实时展示"通知权限已允许 / 尚未授予权限 / 系统权限已关闭"及一键 **"申请通知权限 / 前往系统设置 / 发送测试通知"** 按钮）；Android 端针对 Android 13–17 上 `targetSdk=28` 应用调用 `requestPermissions(POST_NOTIFICATIONS)` 会被 `PermissionController` 在 `21ms` 内静默关闭的实测行为，首次启动时按 `notif_perm_prompted_v2` 持久去重：先创建 `osmat_alerts_v2` 渠道以触发系统兼容弹窗，若 `650ms` 后未弹出且仍无通知权限则弹出原生 **"开启消息通知"** 对话框一键直达系统应用通知设置（后续启动不重复打扰），同时将 `ensureKeepAliveChannel()` 移出 `OsmatKeepAliveService.onCreate()`；开启设置页总开关或审批/回复子提醒前强制校验权限，`targetSdk<33` 时直接跳转 `ACTION_APP_NOTIFICATION_SETTINGS` 避免无效闪烁，通过 `OsmatAndroidBridge` 与 `onResume()`/`osmat-notif-permission-change` 实时同步状态回 WebView，并在 `OsmatFirebaseMessagingService` 中同步遵循主开关；已在真机 `V2405A`（Android 17 / `arm64-v8a`）完成 `v2.6.0 (20600)` 实装验证。
- **彻底收口 `@xiaoran7/agenthub-remote-core@2.8.66` 单一事实源并清理手写 Remote v3 分叉**：发布并同步 `@xiaoran7/agenthub-remote-core@2.8.66` 与桌面端 `agenthub-runner v2.8.64` SHA-256 锁（[agenthub-compat.json](agenthub-compat.json)）；拆出 `apps/web/src/lib/agenthubRemoteFold.ts` 并将事件折叠、待审批/待提问提取、`history/snapshot` 与 `history/snapshot_updated` 对账、`/v3/remote/events` `has_more` 自动分页与 `detail.resume` 跳表、Recent-10 后台预热、`extractReadyRunnerIds` 1.5s `/hello` 热刷及 `v2.8.61` 错误码映射全部委托给 `@xiaoran7/agenthub-remote-core`；修复多 Runner `ready`/`host_lost` 审批串扰与 `approval_requested`/`question_requested` 事件名对齐，补齐内嵌位图网格与原生 `<dialog>` 缩放灯箱（`RemoteMessageImages.tsx`）、`canApprove`/`canDecline` 门控、独立 HTML 注释剥离、`activeTurnKey` 回合计时重置及零费排行 Tokens 回退；全量 `npm run verify`（`check:lines`、`verify:agenthub-compat`、`typecheck`、Vitest `48` 套 `232` 项与 `build`）全绿。
- **Firebase Cloud Messaging (FCM HTTP v1) 全链路手机推送**：Android 端按存在性条件启用 `com.google.gms.google-services` 与 `firebase-messaging`（无 `google-services.json` 时开源/CI 构建零报错），新增 `OsmatPushManager` 与 `OsmatFirebaseMessagingService`，默认将后台与前台推送统一路由至微信式高优非驻留渠道 `osmat_alerts_v2`；服务端新增零外部依赖 `apps/server/src/fcm-push.ts`（原生 `node:crypto` RS256 JWT + OAuth2 令牌缓存 + `UNREGISTERED` 失效令牌自动清理 + `~/.Osmat/secrets/firebase/fcm-service-account.json` 自动探测）及 `/v1/notifications/fcm/{status,register,devices/:id,test,send}` 路由；前端"设置 -> 通知 -> 远程推送"新增 `Firebase 手机推送 (FCM)` 面板与 Android 令牌自动同步；Vitest（`48` 套 `228` 项）、Android JUnit 与 `arm64`/`x86_64` Release APK 全量构建验证通过。
- **Firebase 凭据安全忽略与预览围栏**：在 `.gitignore` 新增 `google-services.json`、`GoogleService-Info.plist`、`*firebase-adminsdk*.json`、`fcm-service-account*.json`、`service-account*.json`、`keystore.properties`、`*.jks`/`*.keystore` 及 `.env*` 防误提交规则，并在 `workspace-browser.ts` 敏感文件预览黑名单中同步拦截上述凭据文件。

## [2.6.0] - 2026-12-08

- **微信式非驻留通知与多端体验优化**：默认关闭 Android 状态栏常驻前台通知，改为绑定式 `OsmatKeepAliveService`（仅在"设置 -> 通知"显式开启"通知栏常驻后台保活"时拉起前台常驻），升级独立高优 `osmat_alerts_v2` 通知渠道（`IMPORTANCE_HIGH`、`CATEGORY_MESSAGE`、`setOngoing(false)`、`setAutoCancel(true)`）；Web 系统通知统一关闭 `requireInteraction` 并在 `5s` 自动收起，页面内悬浮提醒升级为短驻自消样式（悬停/焦点暂停，移开继续倒计时）。
- **桌面端本机服务捆绑、自动拉起与 CORS/PNA 修复**：新增 `scripts/bundle-desktop-hub.mjs` 通过 `esbuild` 将 `@osmat/server` 与 `quickjs.wasm` 打包进 Tauri `resources/hub/osmat-hub.mjs`，加固 `host_runtime.rs` Node 路径探测、`hub-boot.log` 排障落盘与 `osmat_ensure_local_hub` 一键拉起命令；服务端 CORS 补齐 `PUT`、`Access-Control-Expose-Headers`、Tauri 端口通配及受信任来源 `Access-Control-Allow-Private-Network: true`，前端 AgentHub 登录在桌面端先自动唤醒本机服务、纯浏览器离线态则直接携带凭据直连 `/v1/auth/login`。
- **工作区选择器重构与实时 Git 状态**：彻底移除点击"选择工作区"时强制跳转设置的逻辑，重构 `ComposerWorkspaceMenu` 为可搜索项目浮层（实时展示 Git 分支、脏文件数与 ahead/behind，底部提供"新建/添加工作区"与"不使用工作区"），并新增并列 Git 状态胶囊与详情浮层、`GET /v1/workspaces/git` 与 `PATCH /v1/sessions/:sid` 清空工作区持久化。
- **本机 Magpie 与 CC Switch (CCS) 自动发现与主动接入**：新增 `apps/server/src/local-integrations.ts` 与 `GET /v1/local-integrations/discover`、`POST /v1/local-integrations/connect`，严格只读探测本机 Magpie（仅 `:3425`，严禁触碰 `:3430`）与 CC Switch 本地代理（`:15721`）及已配置接口（发现接口零明文密钥泄露），前端通过原生 `<dialog>` 弹窗（支持"稍后再说 / 不再提示"指纹持久化）与"设置 -> 连接与模型"卡片引导用户一键接入。
- **零雾化侧栏灰蒙蒙修复**：在 `uiPreferences.ts` 新增 `computeEffectiveGlassBlurPx`（当"背景遮罩与雾化"归 `0%` 或透明度拉满时将侧栏/卡片 `backdrop-filter` 彻底切为 `none`，不再锁死 `22px` 模糊与 `185%` 过饱和）；移除 `acrylic-and-backdrop.css` 中 `--glass-chrome-bg` 强制 `+0.06` 奶白底膜，并在浅色极透暗夜壁纸态（`data-ultra-glass="true"`）同步切换暗色通透玻璃基底，彻底消除侧栏发灰发糊。
- **代码审查 P1/P2 加固**：锁定本地集成探测仅允许回环地址且硬禁 `:3430`、拦截 HTML 误报与内嵌凭据 URL、CCS 导入前置 `validateMagpieEndpoint` 校验；修复"不使用工作区"被后续 `refreshBootstrap()` 覆盖回默认工作区、Android 关闭常驻保活时 `stateLatch` 竞态漏调 `stopSelf` 且主线程调度（`MainActivity.kt` 降至 `788` 行）、`tauri.conf.json` 补齐 `beforeBuildCommand`、`hub-boot.log` 过滤 `ExperimentalWarning` 取末尾真实报错、离线直连 AgentHub Cookie 会话二次复核、`listWorkspaces()` Git 探测并发限流（`4`）+ Worktree `commondir` 兼容、工作区空搜索键盘高亮、自动发现弹窗重试/指纹落盘与 Toast 溢出定时器回收；Vitest（`47` 套 `224` 项）、Rust（`23` 项）与 Android JUnit 全绿。

## [2.5.9] - 2026-12-08

- **全栈安全围栏、沙箱加固与并发竞态修复**：针对 CodeMode 延迟宏任务/Thenable 逃逸、跨源令牌外泄、Dovet 拉取越界、SSRF DNS 重绑定、SQLite 异步刷盘异常与跨会话 SSE 串流隐患，拦截宏任务逃逸与只读预取越过写栅栏，在 `ssrf-fetch.ts` 绑定首次解析 IP（保留 `Host` 与 TLS SNI），双端剥离本机 `Authorization`/`?osmat_token=`，加固 `pullDovetFileToWorkspace` `realpathSync`/`.git` 校验、OpenUU `*.iroh.link` 公共中继与公共 STUN 清零、Android 主屏顶层 Activity 实时复核、`413` 请求体上限、`64 KB` 流式下载与 Win32 `500ms` Job Object 清场等待；拆分 8 处近 800 行热点模块并补齐 5 套深度审计回归测试，Vitest（`45` 套 `215` 项）、Rust（`22` 项）与 Android JUnit（`7` 套 `34` 项）全绿。
- **全仓文档无损精简（`doc-slim`）**：将 17 份受管文档从 `250.8 KB` 压缩至 `62.7 KB`（`-75.0%`），`AGENTS.md` 收敛至 `<= 25` 行两段式边界，保持全部历史版本 `100%` 零断代可追溯与零死链。

## [2.5.8] - 2026-12-07

- **远控生命周期与验签加固**：针对移动端直触丢帧、意外断线泄漏硬件解码器与修饰键粘连问题，补齐 `RemoteDesktopStage` 生命周期释放、H.265 降级 H.264 及 `stage-agenthub-runner.mjs` 默认只读 SHA-256 验签，单测全绿。

## [2.5.7] - 2026-12-07

- **禁用公共远控中继兜底**：针对内置 OpenUU 默认回退第三方公共节点风险，根因在于上游开启 `enable_public_fallback` 并内置 `1kb.ren`；在 `transport.js` 硬锁 `false` 并在 `remoteDesktopClient.ts` 拦截公共中继，单测验证仅放行自建路由。
- **OpenUU 协议参序与深色模式修复**：针对远控黑屏、右键错位与深色卡片白底白字，根因在于 `onControlEvent` 回调名与 `WindowVideoDecoder(windowId, frame, stats)` 参序失配及 `device-remote.css` 令牌缺失；修正参序、`service_host_config.json` 路径、UTC `sampledAt` 与 `--config-path` 后联调通过。

## [2.5.6] - 2026-12-07

- **设备实时遥测与同源 OpenUU 远控**：为使多机负载可见且零 `ready` 帧膨胀，新增 `DeviceSystemSnapshot`、`osmat-win-driver system-status` Win32 采集与 `GET /v1/desktop/system-status`，按 SHA-256 引入 `onekb/OpenUU v0.9.0`（MIT）懒加载 WASM/WebCodecs 引擎（Snug 单窗口/整屏双模 + Tailnet/公网双路由），单测全绿。
- **设置多级导航、`.Osmat` 目录与 `agenthub-remote-core` SSOT**：针对跨仓手拷 Remote v3 漂移与流式公式错位，切换至 `@xiaoran7/agenthub-remote-core@2.8.55`（`followContentStream`、`x-agenthub-replay-epoch` 透传、归一化 LaTeX 分块缓存与懒加载 `vendor-katex`），落地 `~/.Osmat/`、"桂花之色"主题与双向契约单测。

## [2.5.5] - 2026-12-07

- **极透对比度、缩放坐标与 Win32 命中区修复**：针对浅色极透白底白字、110% 缩放浮窗漂移及最大化唤醒还原，根因在于 `data-ultra-glass` 实心容器漏重锚深色墨水、Portal 漏算 `getActiveCssZoom()` 且 Rust `recompute_physical_rects` 未乘缩放比；补齐重锚、`CACHED_ZOOM_MILLIS` 与 `IsZoomed` 分支后回归通过。
- **上下文环形图与顶栏零闪屏切换**：移除舞台切换整页 `startViewTransition` 闪屏，锁死右侧栏 `356px` 宽；新增按系统/记忆/历史/工具/附件分项统计的 `ComposerContextRing.tsx` 与 `osmat_window_set_zoom`。

## [2.5.4] - 2026-12-07

- **Tauri 无边框单顶栏与高可读亚克力**：针对双顶栏堆叠及旧版 `< 0.56` 过透配置低对比度，启用 `.decorations(false)` + Win11 圆角与 `DesktopWindowControls`，升级 `glassSchemaVer = 6` 自动抬升过透配置并消除根滚动条白边。
- **极简主屏与 Master-Detail 内联设置**：移除欢迎页 5 张冗余大卡与 `BottomSheet` 设置小弹窗，重构为左侧分类栏 + 右侧内联详情面板（`OsmatSettingsPage.tsx`），`ux-craft-and-agenthub.test.ts` 验证通过。

## [2.5.3] - 2026-12-07

- **Dovet 一级互传工作台（`Alt+3`）与双端对齐**：针对跨端传文件频繁切页痛点，落地 `DovetStage`、输入框 `+` 直拉 `DovetComposerPicker`、Node `/v1/plugins/dovet/stream` 与带 `nosniff` + `sandbox` CSP 的 `/file/:cache/:name` 代理；拆分 Android `DovetGuards.kt` 并统一双端 `dovet_{deliver,inbox,pull,rooms}` 四工具，单测通过。

## [2.5.2] - 2026-12-07

- 接入可选 `dovet` 跨端交付插件（Relay v2，2 MiB 分片 `<= 256 MB`），内置 `checkDovetSecurityFence` 凭据拦截与 `checkDovetSidecarNoise` 防噪护栏，打通双后端代理。

## [2.5.1] - 2026-12-07

- 升级 `glassSchemaVer = 5` 修复默认 Osma 壁纸迁移与 `theme-boot.js` CSP 兼容；更新 `OsmatNotificationHelper` 通知图标；落地 `.remote-text-shimmer` 流光进度与任务清单。

## [2.5.0] - 2026-12-06

- 升级性能引擎：原生 `node:sqlite` WAL + CJK FTS5、`deflateRaw` 压缩检查点与 Brotli/ETag/304 缓存；前端 `useSyncExternalStore` 60Hz 流式隔离与三级预加载；确立 **Osma** 形象与 2K 默认壁纸。

## [2.4.9] - 2026-12-06

- 新增顶栏工作区切换与 `AgentHubHubStage`，落地手势消歧、弹簧物理引擎（`interactionPhysics.ts`）、`agentHubFsm` 状态机与草稿/滚动连续性恢复。

## [2.4.8] - 2026-12-06

- 移除半成品内嵌 CLI 池，改为桌面捆绑并只读复用 `agenthub-runner` Sidecar；升级 `AgentHubMainStage` 主舞台；新增双后端只读 `MagpieCloudClient`（`:3425` 四标签看板）。

## [2.4.7] - 2026-12-06

- 锁定多 Tab 设置固定高度防跳动；补齐 Android `onShowFileChooser` 文件选择、`LoopbackV2Routes` 工作区浏览、免 CORS 模型探测与 `ntfy` 测试错误透出。

## [2.4.6] - 2026-12-06

- 解耦工作台与设置顶栏底色，顶部静止态全透明零分割线，下滚超 `8px` 经 `data-scrolled="true"` 浮现轻薄磨砂层。

## [2.4.5] - 2026-12-06

- 集成 AgentHub Remote v3 用量洞察、实时流、审批与远端目录启动；内置 Termux `bootstrap-aarch64.zip` 裁剪 `81.5%` 至 `37.83 MB` 并淘汰外部 `com.termux` IPC；启用常量时间 `OSMAT_API_TOKEN`。

## [2.4.4] - 2026-12-06

- 修复 Android 17 真机 `SecureConfigStore` AES-256-GCM 硬件强制随机 IV 异常，补齐 `LoopbackControlServer` 工作线程异常隔离。

## [2.4.3] - 2026-12-06

- 支持 `OSMAT_ALLOWED_HOSTS` 与私网/Tailnet 受控端口 `Origin` 放行，新增非 root `USER node` + `/v1/health` 自检的两阶段 `deploy/hub.Dockerfile`。

## [2.4.2] - 2026-12-05

- 全栈安全加固：落地 `ssrf-fetch.ts`、`.git`/`dataDir` 穿透拦截、异源密钥隔离、8 MiB 检查点、`MarkdownView` 围栏拆分、Android 15 分钟自动撤防与收银台复验、Win32 UWP 宿主穿透校验与 `FloorJobCage` 指针修复。

## [2.4.1] - 2026-12-05

- 新增"拟态玻璃（Liquid Glass）"材质模式与四维无级透明度/模糊度/折射高光/遮罩柔化 DIY 调校面板。

## [2.4.0] - 2026-12-05

- 整合分类设置导航、系统与 `ntfy` 远程通知中心、生成中发送策略（转向/排队/重发）、IndexedDB 本地高清图片/MP4 视频壁纸以及 `简体中文 | English` 实时双语切换。

## [2.3.0] - 2026-12-05

- 重构单栏渐进收纳式设置页与移动端大活区圆角 `BottomSheet` 辅助面板，根治 Android WebView 点击浅蓝闪框并清空前后端默认硬编码接口地址。

## [2.2.0] - 2026-12-05

- 落实 `ui-design` 与 `product-typography` 规范：收敛输入栏裸露技术胶囊、将低频诊断折叠收纳、放大触控热区至 `40–44px`，完成全仓零原生彩色 Emoji 净化。

## [2.1.1] - 2026-12-05

- 修复窄视口与分屏下欢迎页及输入栏重叠折行，清除全站假模型目录、模拟窗口 PID 与离线硬编码 APK 基线数据，改为从构建清单动态读取版本元数据。

## [2.1.0] - 2026-12-05

- 落地 `Pi`（强模型极简）与 `OMO`（弱模型护栏）双层系统提示词及工具装配、右侧 `OsmatContextSidebar`（`Ctrl+I`）、按块 `React.memo` 缓存的流式 GFM `MarkdownView` 与 Android 边缘手势/返回键栈桥接。

## [2.0.1] - 2026-12-05

- 修复 Windows Tauri `tauri/custom-protocol` 前端静态资源内嵌、新增 `127.0.0.1:4392` 单实例唤醒锁与本机 `:4390` 控制面自检拉起，完成全站首轮去极客化文案打磨。

## [2.0.0] - 2026-12-05

- 正式产品化升级：落地三层会话冻结提示词引擎（`system-prompt-engine.ts`）、`MEMORY.md`/`USER.md` 定界记忆、6 项内置技能与 20 项生产工具、运行中 `Steer` 插话转向、文件检查点一键回滚，以及 Android 原生 `rikka.shizuku` `UserService` 绑定、`EmbeddedPosixShell` 与端侧 `OnDeviceAgentRunner`。

## [1.0.1] - 2026-12-04

- 对齐 AgentHub CDS 双色视觉令牌体系与对话优先单工作台布局（`OsmatRemoteSidebar`/`Header`/`Timeline`/`Composer`），支持 Tauri 来源白名单与 Android 15+ `WindowInsetsCompat` 系统栏避让。

## [1.0.0] - 2026-12-04

- 完成 Milestone M4：打通 `1080x2400 -> 720x1280` `[0, 1]` 跨分辨率快路径重放与单次有界修复（`repairBudgetMax = 1`）、`SkillPiiScrubber` 加密导出、签名迁移原子写盘验真及 Android 16 模拟机与 Linux 沙箱全链路回归。

## [0.6.0] - 2026-12-04

- 完成 Milestone M3：建立独立 `apps/android-edge`（`dev.tanner.osmat`，砍除 `+30.14 MB` Chaquopy，纯壳 Release APK `0.98 MB`），实装 `OsmatKeepAliveService` `:4391` 回环控制面、`BiometricGuard` StrongBox EC P-256、`CashierHardFence` 与 APK 字节审计器。

## [0.5.0] - 2026-12-04

- 完成 Milestone M2：新建 Rust 2-Crate `apps/desktop-win`（`osmat-desktop` + `osmat-win-driver`），实装关闭窗口即销毁释放 WebView2（托盘态 `< 25 MB`）、`DWMWA_CLOAK` 首帧防闪白、`FloorJobCage` 零孤儿内核笼及免抢焦点 `UIA + PrintWindow` 驱动。

## [0.4.0] - 2026-12-04

- 完成 Milestone M1：实装三协议流式客户端 `streamWireModelTurn`（Anthropic Messages / OpenAI Responses / Chat Completions）、多轮护栏循环 `runAdaptiveAgentLoop`、路径沙箱 `NodeWorkspaceOperations` 与 64 MiB 堆上限 `quickjs-wasi` 引擎。

## [0.3.0] - 2026-12-04

- 新增在线可编辑异步 `Codemode` 沙箱执行器、异步原子磁盘持久化 `OsmatDiskPersistence`、只读 Magpie `/v1/models` 探测、标准 `stdio` JSON-RPC 2.0 ACP 插件服务（`npm run acp`）与 `copyLabels.ts` 中文词表。

## [0.2.0-alpha.1] - 2026-12-04

- 落地 `.d.ts` 工具签名编译器 `compileToolsToTypeDeclarations`、`ToolPark` 零内存挂起与 `sliceTranscriptWithGap` 滑动重连、`runAndroidSurvivalDoctor`、`SkillPiiScrubber`、Win32 11 级门禁评估器与 `Kibitzer` 陈述句记忆门禁。

## [0.1.0-alpha.1] - 2026-12-04

- 初始化 `osmat` 同构 Monorepo：建立 `@osmat/{protocol,harness,mobile-bridge,plugins}` 四大核心包、`@osmat/server` HTTP/SSE 控制面、`@osmat/web` 响应式 DIY 工作台、品牌矢量套件、`check-line-limits.mjs` 行数门禁与模块化架构规范分册。
