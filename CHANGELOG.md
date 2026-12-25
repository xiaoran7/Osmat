# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- 修复同回合多工具并发执行时断网重连或 SSE 快照重放静默丢弃仍在运行工具的问题：将纯快照守卫逻辑下沉至 `apps/web/src/state/agentHubSnapshotGuard.ts`（`apps/web/src/state/agentHubHistory.ts` 同步精简调用），改造 `confirmedMessageIndex` 与 `missingStreamContent` 按 `itemId` 保留全部未确认事件帧并避免后启动先完成的快工具截断更早运行中的慢工具；改造 `snapshotConfirmsStreamingTail` 在 `streamItemIds.size > 0` 时校验全部并发条目逐项确认，禁止同回合新增其他工具绕过缺失 `streamItemIds`（保留更新回合放行与既有单工具网关裁剪 `output: ""` 恢复语义），并在 `apps/web/test/remote-history-tool-recovery.test.ts` 补齐 Repro 1A/1B 回归用例。

- **SQLite 损坏隔离与服务端启动恢复加固**：在 `ProductSqliteEngine` 与 `ProductStore` 启动阶段对 `SQLITE_CORRUPT`（11）与 `SQLITE_NOTADB`（26）执行单次隔离，将受损 `osmat-product.db` 及现存 `-wal`/`-shm` 伴随文件重命名为带时间戳的 `.corrupt.<ts>` 备份并重建干净库；`initProductSqliteSchema` 明确拒绝高于支持版本的 `user_version` 且为 `ROLLBACK` 补齐异常保护以保留根因错误；`ProductStore` 启动读取失败时始终关闭 SQLite 句柄防泄漏；CLI 入口为 `hub.start()` 补齐 `.catch()`，在端口占用（`EADDRINUSE`）等绑定失败时记录错误、执行 `hub.shutdown()` 并以退出码 1 退出。

### 2026-12-25 · 文档归档与索引同步

- 将 2026-12-23 全天增量变更无损归档至 [docs/CHANGELOG-2026-12-23.md](docs/CHANGELOG-2026-12-23.md)，为 `CHANGELOG.md` 留出 800 行门禁余量，保留全部版本号标题与历史链接。
- 同步 `docs/00-INDEX.md`：更新 `10-DEVICE-TELEMETRY-AND-REMOTE-DESKTOP.md` 条目为 H.264 推流远控（旧端 JPEG 增量回退），并将 `check:lines` 描述同步为严格 LF（禁 CRLF）门禁。

- 修复 Codex 会话在接管、释放或中断期间重复点击当前活跃会话误增 `navigationEpochRef` 导致 `controlPhase` 卡死在过渡态，以及迟到 HTTP 释放确认覆写 Codex 桌面端活跃轮次的问题：`applyExplicitRemoteSelection` 改为返回 `{ changed, nativeId }` 并复用 `activeTargetRef` 判定真实目标变更或原生移交，`selectRemoteSession` 仅在目标实际变化时递增 `navigationEpochRef`；`releaseSessionControl`/`takeOverIdleCodex` 改为在发起最后一次确认请求前采集本机时钟 `confirmedAt` 并随结果返回，`applyConfirmedControlToSessions` 按 `confirmedAt`、`resolveEffectiveBindingStateAtMs` 与 `isActiveSessionState`/`desktopActive` 拦截过期确认，避免 `releasing_control`/`connecting` 中间态阻挡最终确认且仅在 `controlConnected: true` 时清除 `desktopActive`，同步补充回归测试（`apps/web/test/codex-control-epoch-and-fence.test.ts`）。

- 修复客户端时钟领先工作站时钟时远端 Codex 桌面会话状态滞留问题：`reconcileSessionSnapshot` 保持非 Osmat 接管的桌面预览快照不打客户端 `bindingStateAtMs` 时间戳，`enrichSessionsWithRunners` 严格仅在工作站时钟域（`cand.lastActivityAtMs` 与 `sess.lastActivityAtMs`）内比较活动新鲜度，确保桌面回合结束即时回落空闲且释放控制后的新 PC 回合即时点亮"桌面端运行中"，同时保留既有防闪烁围栏。

- 修复草稿同步在切换会话卸载时丢弃在途 `save_draft` 回执及重连后未重置草稿能力缓存的问题：`createSharedDraftSync` 在 `!active` 早退前先以单调修订号与作用域编辑代次守卫落盘已确认的 `saved.revision`（仅推进已确认修订号，保留卸载后同作用域新实例编辑或 `clear()` 产生的 `dirty: true`，并跳过文本不匹配或低修订号迟到回执且不触发已卸载 UI 回调），消除返回续写时的误报 409 冲突与未保存草稿被误覆盖问题；`useAgentHubStore` 的 `resetConnection()` 通过 `useAgentHubEndpoint.ts` 抽离的 `resetRemoteConnectionCaches()` 同步调用 `resetDraftEndpointCapabilities()`，使升级后的网关在重连时无需刷新页面即可恢复草稿同步。

- 修复本机直连执行器（`localDirect`）重启换 ID 后侧边栏设备筛选停留在旧 ID 导致本地会话列表为空的问题，并在存在独立本机设备（`hasSeparateLocal`）时将其计入"全部设备"在线数、总数与状态圆点。

- **桌面端通知直达与远端提问提醒**：Windows Tauri 系统通知支持透传会话深链目标（`sessionId`/`runnerId`/`hubSessionId`/`questionId`），点击通知时唤醒工作台（含托盘释放后重建 WebView 的待消费槽位）、关闭设置页并直达对应本地或远端会话；新增 AgentHub 远端待回复提问的桌面/Web 通知与顶栏未聚焦会话横幅，并补齐本地审批与回复 Web 通知的点击跳转。

- 修复侧边栏嵌套子代理与展开态问题：在 `nestSubagentSidebarItems` 中补齐嵌套子代理声明的多级（最深 8 层、防环去重）子孙节点合成与父会话实时状态上浮（按待审批 > 待输入 > 运行中优先级同步更新 `activeCount` 与置顶排序）；在 `deriveSubagentStatus` 中将等待态按 `runnerOnline` 门控（保留 `pendingCount > 0` 待审批）；将 `SidebarAgentHubPanel` / `SidebarSessionRow` 的展开覆写键切换为稳定的 `conversationSelectionKey(item)`，候选会话绑定后保持展开态不折叠。

### 2026-12-25 · Android 会话键对称匹配与静音态浮窗清理

- 抽离共享对称会话键匹配器 `matchesAgentHubSessionKey`（`apps/android-edge`），统一 `isSessionInForeground`、`shouldCancelSessionNotification`、`RemoteWork.matchesSessionKey` 与 `AgentHubFcmPayloadHandler.duplicateCompletion`：支持无 `runner_id` 的 `ah::<hubSessionId>` 与带 `runner_id` 的 `ah:<runnerId>::<hubSessionId>` 对称匹配，同时拒绝不同显式 Runner 碰撞与非法空键 `ah::`。
- `AgentHubFcmPayloadHandler.handleIncoming` 对完成类推送（`reply`/`desktop_idle`/`error`）在去重后、通知静音/权限门控前先触发 `onRemotePushFinished` 清理悬浮窗状态，同时保持静音或拒权时不弹出通知、不播提示音并返回 `false`，非完成类推送门控与既有去重/墓碑语义不变。

### 2026-12-25 · 补齐 Windows 浏览器上传防护

- 用 `OSMAT_HOME` 或 `OSMAT_DATA_DIR` 自定义数据目录并经 Codex 启动时，隔离浏览器现在能收到这两个变量，拒绝上传该目录里的文件。已启用的 CLI 配置在 Osmat 升级后首次启动时补上，保留用户自己加的变量。
- 数据目录写成 8.3 短名或 `subst` 盘符时，也能认出真实路径下的文件。
- 拒绝上传 `AppData` 下的 gcloud、GitHub CLI、Windows 凭据，以及 Chrome、Edge、Firefox 等浏览器的用户数据。
- `osmat_control.rs` 是 Osmat 在 `vendor/agenthub` 内的专有文件，上游没有；`agenthub-compat.json` 只更新校验值，上游提交不变。

- 修复远端会话接管迁移、悬停预热合并与在途预载采纳中的三处状态一致性缺陷（`agentHubPreload.ts`、`agentHubHistory.ts`、`useAgentHubStore.ts`）：`rewriteMigratedEvent` 对 `cursor !== 0` 的迁移事件统一克隆置零并在 `migrateCachedRemoteSessionEvents` 清空目标条目的 `bindingSnapshot`，避免源会话高游标污染合并记录并保持后续轮询的快速路径跳过；`createRemotePreloader.load()` 在 `inFlight.has(key)` 命中在途 `warm()` 时无条件置位 `refreshPending`，不再丢弃非补洞指纹变更刷新；`fetchAndCommit` 在请求前捕获客户端 `detailRequestedAt` 并持久化 `bindingSnapshot`，经抽离至 `agentHubHistory.ts` 的纯函数 `resolvePreloadedAdoption` 按 `resolveEffectiveBindingStateAtMs(currentSession) <= requestedAt` 围栏校验后于 `waitInFlight` 早退前调用 `applyBindings` 即时同步会话状态，补充回归测试（`apps/web/test/remote-preload-migration.test.ts`）。

- 修复本机 `GET /v3/remote/runners/:id/system` 在网关故障时绕过本机遥测触发 3 次网关重试、远端并发 `/system` 探测未去重且默认 20s×3 次重试以及 5 条服务端路由未透传客户端 `AbortSignal` 的问题：抽离 `apps/server/src/routes-agenthub-v3-helpers.ts`（`createClientAbort`/`withClientAbort`、跨设备/远控与本机/远端 `/system` 遥测路由）并将 `inFlightGets` 并发合并辅助下沉至 `apps/server/src/agenthub-client-helpers.ts`，为本机 Runner 优先直读 `ctx.systemTelemetry.getSnapshot(force)`（缺失遥测服务时回退有界网关代理），为 `/v1/desktop/system-status`、`/v1/cross-device/peers`、`/v1/cross-device/invoke`、`/v1/remote-control/session` 与 `/v1/agenthub/status` 补齐 `AbortSignal` 透传与响应可写守卫（POST 路由在读取请求体后绑定），在 `agenthub-client.ts` 将非强制 `/system` 纳入 `inFlightGets` 并发合并（默认 `timeoutMs=10_000`、`maxRetries=0` 且不绑定首个调用方信号，`?force=1`/`?force=true` 跳过合并），并将 `crossDeviceToolErrorStatus` 的 `CLIENT_ABORTED` 映射为 HTTP `499`。

- 统一工具 Schema Token 估算与会话级提示词同步：在 `@osmat/harness` 新增并导出同构 `estimateToolSchemasTokens` 供 `contextMeter`、`prepareCheckpoint` 与 `compileThreeTierSystemPrompt` 共用，在 `@osmat/protocol` 的 `CompiledSystemPrompt` 新增可选 `toolSchemaTokens` 字段（保持 `totalTokens` 仅计三层文本向后兼容），在 `agent-loop.ts`、`routes-product-runtime.ts` 与 `productSseClient.ts` 传入 `toolSchemas: activeTools`（`stageCompaction` 同步传入 `tools: activeTools`）；Web 端 `ComposerContextRing` 将 `toolSchemaTokens` 纳入 `System & Tools` 与压缩后基线计算，抽离 `useCompiledPromptSync` 在切换会话与重置网关地址时立即清空旧提示词并按序作废在途编译，在 `bootstrapped` 后无需打开提示词侧栏即可防抖水合活跃会话，并在 `productRunStreamProcessor` 为 `prompt_compiled` 增加 `ctx.sid === activeSessionIdRef.current` 守卫防止后台会话串台。

- 修复切换会话兄弟分支（不等长或等长分支、行内及折叠菜单分页器）时视口自动滚底导致分叉消息与 `.msg-branch-pager` 跳出可视区的问题：将 `.msg-branch-pager button` 纳入 `DETAIL_CLICK_SELECTOR`（保持非展开类按钮不暂停跟随）；在 `useOsmatChatViewportStage` 将 `contentVersion` 放宽为 `number | string` 并新增 `keepAnchorPosition`，切换分支前优先锚定已挂载的共享 `parentId` 或将当前分叉行偏移映射至目标兄弟 `entryId`；`OsmatRemoteTimeline` 将 `session.activeLeafId` 纳入 `contentVersion` 并在 `handleSwitchBranch` 中先锚定再切叶节点（`MessageActionRow` 同步透传分叉与目标 `entryId`），同时保持 `showScrollToBottom` 滞回与单会话单条滚动位置存储。

- 修复 Remote v3 回放 SSE 回执覆写活跃回合与未知结果重试对账复活已完成回合的两项状态围栏缺陷：`useAgentHubStore` 的 SSE `onEvent` 保持按 `client_cmd_id` 在游标围栏前调用 `applyPromptReceipt` 清理匹配乐观提示，但将 `receipt.result.binding` 的 `applyBindings` 与 `refreshActiveHistory` 移至 `frame.cursor > 0 && frame.cursor <= snapshotCursorRef.current` 游标围栏之后；在 `remoteCommandRetry.ts` 抽离 `createUnknownOutcomeRetryCallbacks` 并由 `useAgentHubActions.retryOptimisticPrompt` 将 `onReconciled` 与 `onResentAccepted` 分离，对账命中 `detail.data.binding` 时直接通过 `applyBindingUpdatesToSessions` 落盘服务端权威绑定并同步 `controlPhase`（跨会话切换时不污染新会话 `controlPhase`），仅在缺失 `binding` 且指令仍在途（非 `succeeded`）时回退 `applyAcceptedTurnStartToSessions`，补充回归测试。

- 修复队列消息编辑或重试回滚期间切换会话/卸载组件导致附件丢失的问题：`useRemotePromptQueue.ts` 为 `setAttachments` 新增可选 `targetOverride` 与 `endpointRef` 跨端点写回阻断；`AgentHubComposerDock.tsx` 在 `handleEditQueued` 与 `handleRetryQueued` 捕获原会话目标，并在 `appendQueuedToDraft` 的 `!isSameActiveScope` 分支以追加方式将队列附件恢复至原会话暂存区（零跨会话/跨账号串台），补充跨模块 Vitest 回归测试（`apps/web/test/remote-prompt-queue-reconcile.test.ts`）。

- 修复草稿持久化外部写入与卸载未刷盘导致的草稿复活、重输丢失及切页丢字问题（`apps/web/src/utils/experienceContinuity.ts`、`apps/web/src/components/AgentHubComposerDock.tsx`、`apps/web/src/lib/platformCacheReset.ts`）：在 `experienceContinuity.ts` 维护模块级 `persistedDraftMirror` 与作用域修订号，在 `readSessionDraft`、`writeSessionDraft` 与 `migrateSessionDraft` 每次调用时同步镜像，监听跨标签页 `storage` 事件即时同步或失效镜像，并在登出/切工作区缓存清理时同步失效内存镜像；更新 `useDraftPersistence` 改为对比共享镜像（保持 180 ms 防抖且键入期零同步 `localStorage` 读），在组件卸载或 `scopeKey` 切换清理时按脏状态刷盘，移除 `AgentHubComposerDock` 中冗余的手工卸载 `useEffect`（保留 `draftHandoffRef.markMigrated` 安全交接），并补充行为回归测试 `apps/web/test/draft-persistence-cache-sync.test.ts`。

- 修复硬件遥测错误恢复、本机目标键稳定与 CPU 核心数可空语义：抽离 `apps/web/src/components/contextHostTelemetryHelpers.ts` 控制单文件行数；`ContextHostTelemetryCard` 以稳定 `telemetryKey`（本机固定 `'local-host'` 并屏蔽 `localRunnerId` 对抓取依赖的抖动）保留本机快照并避免重复请求 `/v1/desktop/system-status`，同时在 `.ctx-host-freshness` 展示 `activeSnapshot.source`；`ContextHostTelemetryCard` 与 `DeviceDetailSheet` 在 `online`/`visibilitychange` 恢复事件中允许空快照报错后自动重试（保留隐藏页签、在途加载、离线与未绑定目标守卫）；端到端将 `DeviceCpuTelemetry.logicalCores` 改为 `number | null`（不再伪造 `1` 核），补齐服务端与前端回归测试。

- 修复 `AgentHubGatewayClient`（`apps/server/src/agenthub-client.ts`、`apps/server/src/agenthub-client-helpers.ts`）在 Tailnet SSE 响应头后卡死/空 EOF、流中意外断连未冷却以及冷启动并发 GET 未单飞探活的问题：新增 `readFirstStreamChunkWithSignal` 并在 Tailnet SSE 2xx 响应上等待首个非空分片（`TAILNET_SSE_FIRST_BYTE_MS = 2000ms`）后再向客户端冲刷 HTTP 200 并标记路由健康，首字节超时、空 EOF 或可重试读错时取消上游体、冷却 Tailnet 60s 并无缝切换至公网网关；在 `proxySseStream` 捕获 Tailnet 流中可重试读错（非客户端主动断开）并触发冷却，避免重连持续撞击故障路由；抽离 `verifiedRoutes` 与共享门控辅助函数 `tryAcquireTailnetRoute`/`markTailnetHealthy`/`markTailnetCooldown`，将冷态与冷却到期后的 Tailnet GET 探活收敛为单飞（同批并发 GET/POST 直走公网，保持冷态无探活时的既有非 GET 行为、401/403/3xx 不绕行与非幂等写零重放），并拆分为独立回归测试模块（`apps/server/test/agenthub-tailnet-sse-failover.test.ts`）。

- 修复 Windows 桌面端 `osmat-runner` 探活、启动宽限与停止守卫：`probe_runner_http_api_status` 不再将未鉴权 `401`/`403` 误判为健康，新增 `probe_runner_http_api_status_with_tokens` 携带 `local-web.token` 探活并在 `daemon_starting` 时标记 `starting`（按 PID 设 30 秒有界宽限期，超时后纳入看门狗回收）；自动 `ensure_osmat_runner_online_if_enabled` 与看门狗启动路径在 `runner_lock` 内复核停止/关机/偏好状态且绝不清除手动 `RUNNER_STOP_REQUESTED`。

- 修复本机 `osmat-runner` 直连会话增强与 Windows 路径规范化缺陷：在多工作站场景下，`enrichRemoteSessionsResponse` 改为按本机 `runnerId` 是否存在于云端 `runners` 判定是否拉取本机目录快照，并对 `cachedLiveSnap` 统一执行 2000ms TTL 校验防止过期工作区与 Agent 列表复活；`normalizePathSlashes` 同步剥离 Windows verbatim 前缀（`\\?\` / `//?/`），确保 `ws-*` 工作区 ID 映射与合并去重一致。

### 2026-12-25 · 工作区记忆与手机梦游

- 收紧梦游证据边界：剔除含结构化凭据的片段、守卫/控制提醒等非真实用户文字；提交前校验来源会话仍存在且活动分支未变；兼容 Markdown 代码围栏返回与损坏 `workspace-summaries.json` 隔离恢复。修复 `acp-stdio-shutdown` 真信号测试在临时目录脱离 workspace 找不到 `@osmat/protocol` 导致的 CI 失败。
- 独立 Android 端支持工作区记忆、自动梦游、手动总结与跨会话召回。手机的工作区摘要保存在应用私有目录。
- 手机和 Hub 在摘要以外保留最多 12 条带主题词和同义词的细节，按命中词数和时间选取最多 3 条。支持单独关闭引用记忆，手动设为通用偏好，或在远端会话的附件菜单中预览并插入草稿。
- 修正 Android 断线重连测试的 HTTP 日期精度。503 的 Retry-After 取整秒后仍留足一秒，保留原有 800 毫秒断言。

- Osmat Hub 新增按工作区隔离的记忆摘要。可立即总结或开启空闲 2 分钟后的自动梦游，支持来源回看、编辑、清除和跨会话召回。只向已配置的模型发送筛选后的用户文字和已有摘要，默认关闭自动整理。
- 视口回归在每个场景启动前清理上个场景保存的会话选择，确保欢迎页和已打开会话按顺序验收。

- 修复服务端 Node 磁盘回退与 Linux 电源遥测失真（`apps/server/src/desktop-system-telemetry.ts`）：`sampleNodeDisk` 改用空值合并（`st.bavail ?? st.bfree ?? 0`），使满盘（`bavail === 0`）准确回报 `0` 可用字节与 `100%` 已用并保留 `null`/`undefined` 回退；导出 `sampleLinuxPower(baseDir)` 并在 `SystemTelemetryProbes` 新增可选 `powerSupplyDir`，跳过 `/sys/class/power_supply` 中 `scope=Device` 外设电池（缺失 `scope` 仍视为宿主电源），多个 `Mains` 电源改用逻辑或聚合在线状态，并补充回归单测。

- 修复 Android 端跨账号/登出后远端 PC 输出泄漏、AgentHub 配置并发读写撕裂与登录清理顺序缺陷：在 `PcSessionContextSupport` 新增 `isRemotePcToolName`/`isToolMessageVisibleForAccount`/`redactedCrossAccountToolContent`，覆盖未压缩历史重放（`OnDeviceAgentHelpers.rehydrateConversation` 原地脱敏并保持 OpenAI/Anthropic/Gemini 工具调用 1:1 配对）、`context_checkpoint` `recall`（`OnDeviceContextTools.execute`）、会话检索（`SessionSearchSupport.searchSessions` / `SessionStoreSupport.searchSessions` / `GET /v1/sessions/search`）及运行中切号（`OnDeviceAgentRunner` 对 `pc_control`/`pc_list_devices` 按 `pcAccountBefore` 落盘标记并在内存原地脱敏）；`SecureConfigStore` 对 `getAgentHubConfig`/`saveAgentHubConfig` 加 `configLock` 并先清旧凭据再写新 URL 与凭据；`AgentHubGatewayClient.login` 改经可注入 `openConnection` 并在校验通过后、写盘前触发 `beforeSave`（`LoopbackV2Routes` 先清理旧账号状态，登录失败不误清）。

- 修复 Android 端 WebView 渲染进程连续崩溃被节流时遗留空白页以及 `OsmatKeepAliveService` 断连时复用过期端口无 `osmat_token` 启动导致受保护接口持续返回 `401` 的问题：抽离 `WebViewRecoveryHelper` 恢复决策、活端口与非空令牌校验及本地静态资源拦截门控，节流崩溃仍重建 WebView 并展示带"重新连接"按钮的回退页，恢复与加载仅接受活跃 `(boundPort, loopbackToken)` 目标并在服务解绑或端口未就绪时自动重绑或后台重启回环服务。

- 修复 Windows 桌面端首帧显示竞态与失焦抢焦问题：在 `window_lifecycle.rs` 引入同步状态机 `WindowRevealMachine`（`Closed`/`Cloaked`/`Revealed`）追踪窗口代次并合并隐藏期聚焦请求，`open_or_focus_main_window` 通过 `initialization_script` 注入 `window.__OSMAT_WINDOW_GEN__` 并由 `tauriHostBridge.ts` 透传至 `osmat_first_frame_ready`，确保每代窗口仅首次显示一次、阻断 1200ms 兜底后迟到回调与 WebView 重载重显且不丢并发托盘唤醒；在 `win32_shell.rs` 新增 `select_show_window_cmd` 使 `activate_focus == false` 时改用 `SW_SHOWNA`（保留最大化态且不激活，最小化时跳过 `ShowWindow`），在 `lib.rs` 保留 `live_win.show()` 以同步 `tao` 的 `WindowFlags::VISIBLE`（仅跳过 `unminimize()`/`set_focus()`），并将 `PENDING_RESTORE_MAXIMIZED` 清理推迟至主线程 `live_win.maximize()` 与 `live_win.show()` 完成后。

### 2026-12-25 · 审查整合批次（Batch 10，共 4 项）

- **切源凭据隔离与思考强度契约（`#475`）**：`applyOriginSafeSettingsPatch` 对历史凭据来源判定改为 fail-closed（切源/置空同步清理 `upstreamApiKey` 与全部 AgentHub 凭据，兼容无协议头 URL）；`GET /v1/product/bootstrap` 与 `resolveLiveOsmatModels` 接入 `hasSameUrlOrigin` 守卫；保留 `POST /v1/runs/stream` 显式 `effort: ""` 重置与回退模型 `supportedEfforts`。
- **网关冷启动 401 清理与 Web Push 归属校验（`#492`）**：冷启动 401 时立即清理租户缓存并本地退订推送（跳过无鉴权服务端删除）；持久化推送归属 `user_id`/`endpoint`，校验 `applicationServerKey` 字节并在 VAPID 轮换或保存失败时自动轮换/回滚。
- **本机直连边界契约修复（`#493`）**：较新本地绑定省略 `desktop_active` 时清除陈旧云端占用；映射 `command_timeout` -> HTTP 504（`indeterminate: true`）与派发前守护进程异常 -> HTTP 503（`not_delivered`）；阻断合成 `local-osmat-runner` 透传至云端网关。
- **跨会话搜索跳转视口与命中标记（`#499`）**：仅页内查找时暂停 `useOsmatChatViewportStage`，新增一次性 `jumpToMessage` 定位移交与早期条目 `windowLimit` 展开，抽离共享 `SearchHitBadge` 并补齐浅/深色 `>= 4.5:1` 对比度样式。

### 2026-12-25 · Web 启动分包与网关按需加载

- 将 `ESTIMATED_TOKENS_PER_IMAGE` 常量下沉至 `@osmat/protocol`（`@osmat/harness` 保留重导出），`ComposerContextRing` 改从 `@osmat/protocol` 引入，彻底移除入口包中的 `@osmat/harness` 静态桶依赖。
- 拆分默认构建与云网关构建入口：云网关构建按需懒加载 `App`（认证前仅加载网关壳与鉴权样式，认证后经与 `BootSkeleton` 同几何的 `Suspense` 骨架平滑加载工作台）；非网关构建保持 `App` 直连并排除 `platform-gateway.css` 与网关壳代码。
- 扩展 `apps/web/vite.config.ts` 的 `manualChunks`，将 `@xiaoran7/agenthub-remote-core` 与 `lucide-react` 拆分为独立可缓存的 `vendor-remote-core` 与 `vendor-lucide` 分包。

- 修复 `archivedSessionsStore`（`apps/web/src/state/archivedSessionsStore.ts`）在同账号作用域（`scope`）下切换网关源（`activeGatewayOrigin`）且旧网关归档补丁仍在途时，因 `sending` 锁按裸 `scope` 键控导致新网关冲刷被阻塞并返回 `noop`、待同步归档滞留本地的问题：改为按 `capKey`（`origin::scope`）键控在途锁，防止同作用域旧源迟到响应误删新源待发队列，并在旧请求释锁后自动排空当前活跃源待发项（补充网关切换、快速回切 `A -> B -> A` 与旧源失败隔离回归测试）。

- 修复远端 AgentHub 回合计时锚点（`resolveAnchoredRemoteTurnStart`）在超过 5 秒审批/输入等待暂停、后台切换回访新回合以及短时 `turnKey` 为空抖动时归零 `0s` 的问题：`AgentHubMainStage` 透传 `isWaiting` 状态保留等待前起始锚点，空闲态记录同机 `lastIdleActivityMs` 以便回访时采信更新的 `lastActivityAtMs`（不跨端时钟比较），并为双空 `turnKey` 增加 1.5 秒短抖动宽限，真实完成与新回合仍即时收敛。

- 修复 `ContextReviewPanel` 对远端 AgentHub Runner（`localDirect` 未置 `true`）及非 `server-hub` 连接模式放行本地 Git 工作区检查（`/v1/workspaces/diff`）的越界问题；新增共享模块 `apps/web/src/lib/reviewPanelHelpers.ts`，按 `toolCallId`/`parentId`/`${id}_res` 配对原生会话 `tool_call` 与 `tool_result`、过滤 `isError`/`failed`/`blocked`/`running` 状态、统一 `./` 路径去重并复用 `WeakMap` 缓存，同时对齐 `OsmatContextSidebar` 审查计数徽章与审查面板数量。

- **工作区文件列举与 Git Diff 边界加固**：`listWorkspaceFiles` 对越界 `subPath`（含词法 `..` 与逃逸软链）返回 `forbidden_path`（HTTP 403），仅对工作区内不存在或非目录路径保留 HTTP 200 空列表；软链条目保留逻辑路径并校验目标安全边界，递归列举严格限定在 `subPath` 目录内且防自指/父指循环。`workspace-git-diff` 对无提交（unborn HEAD）仓库改用 Git 空树 `4b825dc642cb6eb9a060e54bf8d69288fbee4904` 对比并支持非 SHA-1 无覆写回退及溢出强制逐文件回退，修复含 `" and "` 的二进制文件名被误拆产生幽灵条目的问题，并补齐超 320 行未跟踪文件的 `truncated: true` 标记。

### 2026-12-25 · 审查整合批次（Batch 9，共 65 项）

- **服务端、隔离浏览器与 ACP 加固（`#402`、`#436`、`#440`、`#441`、`#445`、`#448`、`#451`、`#452`、`#454`、`#455`、`#456`、`#457`、`#459`、`#477`、`#478`、`#490`、`#498`、`#501`、`#517`、`#534`、`#537`）**：新增隔离浏览器等待/下拉/前进后退/弹窗/路径守卫上传；设置页补齐本地 MCP 服务直接增删启停；修复工作树锁文件 CRLF/LF 归一化、Dovet 凭据源站持久化与本地令牌鉴权、损坏 `state.json` 保留与去重备份、FTS5 中文短语分词、ACP 私有记忆白名单重建与图片附件转发、活跃分支导出投影、多协议工具调用回放、编辑后 TS 语法检查与长任务提示词缓存冻结。
- **Web 状态、稳定性、远程与交互体验（`#439`、`#443`、`#444`、`#446`、`#447`、`#450`、`#458`、`#461`、`#462`、`#465`、`#467`、`#468`、`#470`、`#473`、`#476`、`#479`、`#481`、`#484`、`#491`、`#504`、`#506`、`#512`、`#515`、`#519`、`#521`、`#526`、`#536`）**：加固网关切换/错误边界/断流 rAF/429 冷却/超时组合/发送去重锁/暂停队列出队/快照退化守卫与离线收敛围栏；优化活动块引用对账、差异块行预算渐进展开、内联文件路径解析、设备防碰撞消歧标签、首帧主题防闪烁、StrictMode URL 令牌清理与 Android WebView 前台提醒委派。
- **Windows 桌面与 Android 端加固（`#438`、`#500`、`#502`、`#510`、`#511`、`#513`、`#514`、`#520`、`#522`、`#523`、`#527`、`#528`、`#530`、`#531`、`#532`、`#533`、`#535`）**：Windows 侧加固 UIA 合取选择器、UTF-16 读回、锁屏门控、桌面缩放缓存同步与另存为句柄同文件检测；Android 侧统一 Dovet 路由门控与拉取越狱防护、原子写盘与回环 IO 隔离、单调会话代次与 409 冲突校验、网关 429/网络切换恢复、悬浮窗 IME/旋转/拖拽修复、历史裁剪与压缩边界保护、会话搜索摘要与前台静默审批处理。

- 加固本机 `osmat-runner` Sidecar 生命周期安全（`apps/server/src/runner-status-probe.ts`、`apps/server/src/agenthub-runner-sidecar.ts`、`apps/server/src/process-tree.ts`）：在 `stop()` 中按是否实际回收托管子进程判定外部保护，避免并发 `startInFlight` 绕过 `409 EXTERNAL_RUNNER_PROTECTED`（若并发启动已拉起托管子进程仍正常回收并返回 `200`）；新增 `setLastError` 同步失效 `cachedStatus` 使 `GET /v1/desktop/osmat-runner/status` 即刻暴露启动失败；`waitForStartingRunner` 正确返回托管运行态并在超时时通过 `onTimeout` 回收滞留托管子进程；`doStart()` 改用 `isValidRunnerIdentityFile` 按随包 Rust Runner 完整契约（版本、Ed25519 公私钥与 `device_id` 一致性、RFC 3339 `created_at`）校验身份文件，损坏时先原子重命名备份再重初始化，并显式清除继承的 `AGENT_PLATFORM_IDENTITY` 环境变量（仅在托管身份文件校验通过时设置）；`killProcessTreeSafe` 在 Windows 下优先解析 `%SystemRoot%\System32\taskkill.exe` 绝对路径，避免最小 `PATH` 环境下杀进程树报 `ENOENT`。

### 2026-12-25 · 同步 AgentHub 2.8.81

- `vendor/agenthub` 升级到上游 `65c675a6`（`2.8.81`）：随包 Runner 新增 Windows 桌面 H.264 推流（DXGI 截屏、码率与分辨率自适应、输入执行回执），配合新版网关后远程操控不再逐帧拉取 JPEG；同时带入上游 `2.8.80`、`2.8.81` 的会话与状态修复，以及单窗口截图卡住时无法松键或断开、重发冲突命令拒绝回执时断线的修复。Osmat 独有的 Codex 控制注入、命令输出合并和会话分段识别均保留。
- 适配新版共享核心：历史消息按原始 ID 与实时更新合并，界面 ID 仍带会话前缀，时间与耗时不受影响，重复 ID 的消息各自显示正确时间（`apps/web/src/lib/agenthubRemoteFold.ts`、`remoteHistoryIds.ts`）；会话 ID 缺失或为空的回执或回合结束事件仍会触发历史核对（`apps/web/src/lib/remoteStreamGuard.ts`、`apps/web/src/state/agentHubPreload.ts`）。
>>>>>>> origin/main

- 加固 `BackgroundProcessManager`（`apps/server/src/bg-process-manager.ts`）的 POSIX 进程组清理与 `cwd` 目录校验：为 POSIX 任务引入轻量 `/bin/sh` 进程组守护句柄（`PosixProcessGroupHandle`），通过状态管道（fd 3）即时回报内层 Shell 退出码、通过继承哨兵管道（fd 5）持续持有该进程组直至全部后代自然收尾后释放所有权，使 `stopTask`、`stopTasksForWorkspace` 与 `stopAll` 在父 Shell 提前退出后仍能彻底回收孙进程且在后代自然退出与 PGID 复用后绝不误杀无关进程，并在 `pruneHistory` 中保留句柄仍活跃的任务；为 `resolveConfinedCwd` 补齐 `realpathSync.native`/`statSync().isDirectory()` 异常捕获与 `startTask` 同步 `spawn()` 容错，普通文件、悬空软链接与无效目录统一返回结构化 `{ ok: false, error }` 而不再抛出未处理 `ENOTDIR`，新增回归测试 `apps/server/test/bg-process-manager.test.ts`。

- 修复 `context_checkpoint`（`action: "fold_outputs"`）在阶段内折叠旧工具输出时向 `msg[0]` 前置 `[Context Checkpoint Summary]` 并分离 `SessionPromptCache` 导致对话前缀偏移、出现连续前导 `user` 轮次及缓存失效的问题：在 `CompactionPayload` 新增可选 `foldOnly?: boolean`；`prepareCheckpoint` 在 `foldOnly` 路径跳过索引 0 摘要前置并保留已有非 `foldOnly` 检查点摘要，`canCommitStagedCompaction` 要求 `foldOnly` 至少存在一条 `context_edit`；`projectBranchEntries` 与 `messagesFromProjection` 跳过 `foldOnly` 边界与摘要提升以保证冷重载一致；`runAdaptiveAgentLoop` 在 `foldOnly` 提交后保持 `frozenMemory`/`frozenSkills` 冻结与 `SessionPromptCache` 命中（不触发 `detachForCompaction` 或额外 `prompt_compiled`），并新增回归测试 `packages/harness/test/fold-outputs-prefix-cache.test.ts`。

- 修复 `DetailHelpToggletip` 在支持 Popover API 但不支持 CSS `position-area` 的浏览器（Firefox、旧版 WebView）中受 UA `[popover]` 默认 `inset: 0; margin: auto` 影响被居中到视口中央的问题：在 `apps/web/src/styles/remote-modals.css` 补齐 `@supports not (position-area: block-start)` 回退规则（默认重置 `inset: auto; margin: 0` 并底边居中兜底，`[data-fallback-pos="anchored"]` 清除 `bottom`/`transform`），在 `apps/web/src/components/DetailHelpTip.tsx` 中对不支持 `position-area: block-start` 的环境按触发器与浮层尺寸计算带 14px 视口边距钳制的上优先/下翻转坐标（支持 `resize` 与捕获阶段 `scroll` 重算，关闭或零尺寸时清理回退坐标；原生支持 `position-area` 的浏览器保持零开销无操作），并补充行为回归测试 `apps/web/test/detail-help-tip-fallback.test.ts`。

- 修复多轮同会话跨回合误报 `STALE_READ_CONFLICT` 与未读写入覆盖未提交人工修改的问题：`file_change_ledger` 新增可空 `author_session_id` 列及 `ensureCollabSchema` 幂等迁移（同步扩展 `FileChangeLedgerEntry`、`RecordChangeInput`、`ArbiterWorkspaceOpsOptions` 与 `/v1/arbiter/read|check|record` 透传 `sessionId`），`RepoArbiter.checkWriteAllowed` 仅在最新账本条目归属同一 `sessionId` 且磁盘哈希匹配 `nextHash` 时放行同会话续写（磁盘被外部修改、跨会话或缺失 `sessionId` 仍严格阻断）；并在 `ArbiterWorkspaceOps.checkWrite` 与 `POST /v1/arbiter/check` 增加仅针对未读已存在文件的单文件 Git 脏状态守卫（`git --literal-pathspecs status --porcelain=v1 -z -- <relPath>`），拦截未读覆盖已追踪未提交本地改动并提示先调用 `read_file` 保留人工修改（非 Git 目录与已有读快照路径零子进程开销）。

- 修复 Web Magpie 遥测在非 2xx 网关错误、手动配额恢复与同地址凭据轮换下的状态失真：`fetchMagpieDashboard` 新增非 2xx 结构化快照判定，对通用错误 JSON 响应返回 `null`（保留结构化降级快照兼容）；`useMagpiePluginStore` 在 `null` 或 `snap.ok === false` 时保留上一份健康快照并记录 `dashboardError`，`MagpieStage` 与 `MagpieTelemetrySheet` 准确展示"数据过期"/"同步失败"且不再误显"待同步"；`refreshQuotas` 成功时从 `degradedEndpoints` 清除 `quotas`、更新 `probedAt`，并在无历史快照水合时经 `isMagpieAccountsHealthy` 令未拉取账号展示 `--`；新增单调 `telemetryVersion` 计数器并在同 URL 凭据变更时递增，驱动状态摘要、仪表盘与模型目录自动重拉。

- 修复远程桌面浮层（`.rd-overlay`）与底部抽屉（`.ht-sheet-backdrop`）激活时 `Ctrl+K/B/I/F`、`Ctrl/Cmd+/` 等全局快捷键穿透触发本地命令面板、快捷键速查窗或侧栏的问题：在 `apps/web/src/utils/globalShortcutGuard.ts` 中将 `OTHER_OPEN_DIALOG_SELECTOR`、`OTHER_NON_SHORTCUTS_DIALOG_SELECTOR` 与 `ANY_OPEN_DIALOG_SELECTOR` 扩展对齐 `.rd-overlay`/`.ht-sheet-backdrop`（与 `tauriHostBridge.ts` 保持一致），在 `handleGlobalEscapePrecheck` 中保留 `NATIVE_OPEN_DIALOG_SELECTOR = 'dialog[open]'` 以确保 `Escape` 仍可经 `consumeTopOverlayBack()` 关闭非原生浮层，并在 `resolveGlobalShortcutAction` 入口拦截 `event.defaultPrevented === true`；同步在 `apps/web/src/components/RemoteDesktopCanvasSurface.tsx` 转发常规远端按键时于 `e.preventDefault()` 后补齐 `e.stopPropagation()`，并补充跨模块回归测试。

- 修复语音听写生命周期与双轨输入框自适应/快捷键对齐：`useComposerVoice`（`apps/web/src/components/ComposerToolbar.tsx`）在调用 `startDictation` 前分配单调会话令牌并按令牌校验回调（同步触发 `error`/`final` 复位时不再回写过期句柄至 `session.current`，避免 UI 卡死在 `starting`），同时在捕获期 `keydown` 监听中为 `Escape`/`Enter` 补齐 IME 组合态守卫（覆盖 `isComposing`、`keyCode === 229`、`key === "Process"` 及共享 `ImeCompositionGuard`，并在 `AgentHubComposer` 与 `OsmatRemoteComposer` 双轨接入）；抽离共享 `useTextareaAutoResize`（`apps/web/src/utils/useTextareaAutoResize.ts`）并在 `OsmatRemoteComposer` 与 `AgentHubComposer` 双轨接入，跳过不可见与 `scrollHeight === 0` 写入以修复非 `field-sizing` 浏览器下恢复多行草稿被锁死在 `30px` 的问题；为 `OsmatRemoteComposer` 补齐 `Cmd+Enter`（`event.metaKey`）移动端发送与运行中引导/排队切换对齐，新增回归测试 `apps/web/test/composer-voice-and-resize.test.ts`。

- 修复多工作区共享全局 MCP 配置禁用/轮换凭据后的会话与子进程泄漏及首字母大写 HTTP 请求头重复触发 415 的问题：`apps/server/src/mcp-pool.ts` 在 `scopeSignatures` 中按 `baseFile` 拆分追踪 `baseSigs` 与 `projectSigs` 来源，并在 `reconcileMcpPoolScope`（保持可选 `provenance` 向后兼容）中按最新 `baseFile` 快照立即清理同 `baseFile` 兄弟工作区的失效全局签名（保留项目级覆盖）与即时驱逐无引用 HTTP 会话（发 `DELETE`）及 stdio 子进程；`buildMcpServerSignature` 将请求头键名归一化为小写；`apps/server/src/mcp-client.ts` 由 `loadLocalMcpServers` 传入 `baseFile` 快照与分层签名，并新增 `mergeHttpHeaders` 在 `invokeHttpMcp` 与 `sendBoundedHttpSessionDelete` 中按大小写无关合并请求头，补充回归测试 `apps/server/test/mcp-pool-prune-and-headers.test.ts`。

- 修复 `AgentHubInsightsPanel` 切换端点/工作区残留状态、Magpie 缺失遥测伪造 `0`/`$0.00` 与 Anthropic 缓存行少算及混合回合 `accumulateUsage` 丢缓存 Token 问题：在 `SettingsUsagePanel`、`OsmatSettingsPage` 与 `AgentHubRemoteCard` 三处挂载点统一绑定 `key={agentHub?.endpointKey ?? 'none'}` 并在 `AgentHubInsightsPanel` 补充失效 `scopeRunnerId` 重置守卫；将 Magpie 用量/并发归一化抽离至 `packages/plugins/src/magpie-cloud-normalizers.ts`（保持 `magpie-cloud-client.ts <= 800` 行），在协议与归一化层保留缺失指标为 `null` 并计算含 `cacheWriteTokens`/`cacheReadTokens` 的请求行 `totalTokens`，前端 `MagpieTelemetrySheet` 与 `MagpieStageTabs` 统一用 `formatMagpieOptional*` 诚实展示 `--`；修复 `packages/harness/src/agent-context.ts` 的 `accumulateUsage` 在混合回合保留 `cacheInputTokens`（消除 400 Token 漂移）。
>>>>>>> origin/main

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

- 2026-12-23 全天增量记录已无损归档至 [docs/CHANGELOG-2026-12-23.md](docs/CHANGELOG-2026-12-23.md)。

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

- [2026-12-23 增量归档](docs/CHANGELOG-2026-12-23.md)
- [2.7.6 至 2.10.6 版本](docs/CHANGELOG-2.7.6-to-2.10.6.md)
- [2.7.5 及更早版本](docs/CHANGELOG-through-2.7.5.md)
