# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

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

## 历史版本

[2.7.5 及更早版本](docs/CHANGELOG-through-2.7.5.md)
