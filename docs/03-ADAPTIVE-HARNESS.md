# 03 — Osmat Agent 的执行、记忆与上下文

## 执行与委派

默认 `auto` 选择 `pi-sovereign`。模型决定调用顺序、是否委派以及何时结束。用户选择的权限策略、工作区边界和设备保护继续由宿主执行。桌面保留相邻只读工具的并行执行，遇到写操作时按顺序执行。

桌面和 ACP 初始提供 `read_file`、`write_file`、`edit_file`、`exec_shell`、`memory_manage`、`context_checkpoint` 和 `tool_search`。连接手机时增加读屏和操作。Android 本机还提供启动应用。搜索、技能、QuickJS、设备控制和委派等能力通过 `tool_search` 按当前宿主的可用工具启用。

- 本地 `delegate_subagent` 默认只读。子任务有独立的会话、待办、记忆和提示词缓存，返回报告、执行状态和修改路径。
- 跨设备调用 `pc_list_devices` 查工作站与工作区，再用 `pc_control(action="dispatch_session")` 发送任务。指定 `hubSessionId` 可续接会话。新建时优先选择工作站声明可用的 Osmat，指定的工作区必须存在。
- 网关返回 `queued` 表示已排队。用 `pc_control(action="read_session", runnerId, hubSessionId, commandId, after=cursor)` 查工作站回执。提交超时或返回的命令 ID 不匹配时，用原命令 ID 核对结果再决定是否重发。本机直连已取得工作站回执，读回复时省略 `commandId`。
- `status` 是命令回执，`accepted` 代表接单，`rejected`、`failed`、`indeterminate` 分别代表拒绝、失败和结果未明。`state` 是会话执行状态。建会话前也可以查回执，未接单时保留原游标。接单后按会话游标翻页，同一 `segment` 的 ACP 文本依次拼接。`reset` 指示旧游标已失效，`clipped` 标记单条过长的回复。
- 网关按账号保存工作站会话的归档标记，支持所有者和管理员。会话快照携带 `archives`，客户端通过 `POST /v3/remote/archives` 只传变更的键和布尔值。相同工作站的本机镜像使用同一标记。独立本地对话按原设备保存。

## 工作区记忆与梦游

使用 Osmat Hub 或独立 Android 端时，在"设置 → 对话与交互 → 技能与工具 → 记忆"打开当前工作区。可直接填写摘要，或点"立即总结"让已配置的模型整理偏好、项目决定和约束。来源列表列出参与整理的近期会话。手动修改后，摘要以用户版本为准，清空来源。关闭自动梦游后仍可使用现有摘要。关闭“对话时引用记忆”暂停在新请求中带入工作区摘要和细节。清除摘要会同时推进整理时间，避免下一次从旧消息恢复。

- 自动梦游默认关闭。开启后，原生会话成功结束并空闲 2 分钟再执行；若还有任务，延后检查。Hub 或手机本机服务退出时取消定时器，下次成功对话后重新计时。
- 首次取同一工作区最近 8 个未归档的 Osmat 会话，此后只用上次整理后的消息。按活动分支每会话最多 6 条用户文字，合计最近 16 条，每条最多 800 字符。旧记录按会话工作区归属，新记录额外校验发言时的工作区。跳过命中凭据或指令劫持检测的消息。工具、图片和思考字段不参与归纳。
- 两端均用独立、无工具的请求合并旧摘要与新材料。沿用已配置的默认模型，未设置时用当前模型。无新消息时跳过请求。输出格式错误、超时或与用户修改冲突时保留已有版本。
- `GET /v1/memory/dream` 按需读取，`POST` 支持 `run`、`automatic`、`recall`、`edit`。两者通过 `workspacePath` 选择已注册工作区，省略时使用默认目录。写操作中的开关和编辑需附带读到的 `revision`。
- 持久化 Hub 在数据目录的 `workspace-summaries.json` 保存摘要（上限 1,200 字符）、近期来源 ID、整理时间和开关。下次原生对话把摘要作为背景随本轮请求送入模型。手动维护的 `MEMORY.md`、`USER.md` 和系统提示词缓存各自独立。手机用应用私有目录的 `workspace-summary.json` 保存本机工作区记忆，独立于电脑。单次切换网关或密钥的请求跳过工作区记忆。
- 模型同时提取最多 12 条细节及同义词。本机按提示词命中的关键词个数排序，每条得分除以 1 + 已存在天数 / 30。每轮最多带入 3 条，90 天后停止召回该细节。摘要一直保留到编辑或清除。手动覆盖摘要会清除关联细节。
- 在细节里选“设为通用偏好”并确认，会单独追加到本端 `USER.md`。之后可以用 `memory_manage` 独立维护。外部 Agent 的附件菜单可预览本机摘要，确认插入才进入当前草稿，沿用当前草稿同步设置。Hub 根据远端会话的工作区路径匹配已注册目录，手机明确显示本机来源。

## 记忆和检查点

`memory_manage` 管理 `MEMORY.md` 和 `USER.md`，可用 `query` 筛选读取结果。写入返回简短回执。桌面会话在检查点刷新已加载的记忆和技能，手机在新一轮运行或检查点重建提示词。

在"设置 → 对话与交互 → Osmat 上下文"调整自动压缩时机和保留轮数。默认阈值 78%，保留最近 2 轮。JSONC 配置项 `compactionThresholdPct` 校验范围为 `[30, 95]`；运行参数 `contextPolicy.thresholdPct` 可传 10 到 100 的整数，0 表示由模型决定。`keepRecentTurns` 可传 1 到 20。手动输入 `/compact 保留迁移决策` 会把重点写入本地检查点，模型调用次数为零。

| `context_checkpoint.action` | 行为 |
| --- | --- |
| `inspect` | 查看估算的上下文用量、窗口大小及本次运行已上报的缓存读取量。 |
| `recall` | 通过 `query` 查找原始记录，最多返回 6 段。桌面只查询当前分支，Android 查询当前会话的本地记录。 |
| `fold_outputs` | 折叠较早的大段工具输出和截图，保留工具调用及对应结果位置。 |
| `handoff_phase` | 按用户轮次保留近期内容，将早期内容换成摘要。 |

后两项接受模型编写的 `summary`、可选的 `goal`、`nextSteps` 和 `keepRecentTurns`。当前批次的工具全部返回后才应用。阈值压缩及溢出恢复只提交估算用量确实减少的检查点。提供方报告窗口溢出时最多重试一次。

桌面检查点单独保留两类内容，多次压缩后仍然携带：`userRules` 是用户消息中带有"不要"、"必须"、"只允许"等措辞的原句，最多 12 条；`identifiers` 是早期对话里反引号或链接中的路径、分支、版本和网址，最多 16 个。两者由代码提取，不增加模型调用。超出上限时保留最近提到的内容，按措辞识别会漏掉没有这类词的要求。

桌面沿 `parentId` 找到当前分支，基于最近的检查点和折叠记录还原模型输入。Android 在本地存储中追加检查点，超过每会话 160 条记录时，优先保留最近的摘要及完整对话轮次。回查范围受本地保留期限制。

压缩时保留最初请求的前 220 个字符，以及最近 3 个工作站会话各自的最新状态和续读参数。重开时桌面按分支的原始工具记录恢复发现顺序，手机从最近的检查点和后续工具结果恢复。两端均按当前宿主提供的工具清单筛选。

## 协议与缓存

系统提示词分为稳定指令、环境和会话信息。运行时复用工具定义并按发现顺序追加。桌面预览和运行共用配置校验，模型、执行模式、工作区、项目指令、用户启动指令或工具列表变化时重新编译。上下文用量环按上一次运行中有缓存统计的请求计算命中率，分子为缓存读取 token 总数，分母为相应请求的完整输入 token 总数。只有提供方报告缓存数据时才显示。

| 协议 | 工具与历史 | 缓存处理 |
| --- | --- | --- |
| Anthropic Messages | 配对保留签名思考块和工具结果，将一组结果放入同一用户消息。 | 在完整用户批次结尾设置缓存断点。完整输入为普通输入、缓存读取和写入之和。 |
| OpenAI Responses | 以 `call_id` 对应调用和结果。 | 适用模型按会话发送 `prompt_cache_key`，缓存读取已包含在输入中。 |
| Chat Completions | 保留工具调用 ID，按模型能力回传推理字段。 | 读取 `cached_tokens`，兼容 DeepSeek 的命中和未命中计数。 |
| Gemini | 保留函数调用的思考签名，手机先发送同批函数结果再附截图。 | 使用 `cachedContentTokenCount` 和 `promptTokenCount`。 |

## 中断与收尾

以下行为适用于桌面运行循环的所有模式：

- 模型开始输出后连接中断时，保留已收到的正文并继续下一轮，中断回复里的工具调用一律不执行。连续中断第 3 次时报错结束。提供方返回的错误和用户取消不续跑。续跑占用本次运行的轮数。
- 委派的子任务在最后一轮收到写报告的提醒。没有报告时，回执标明 `INCOMPLETE` 并列出已执行的工具次数。

## 显式 OMO 模式与设备边界

桌面可选 `omo-guarded` 或 `omo-dag`。前者启用编辑和完成检查，后者支持多模型任务依赖、并发配额与升级。Android 在显式 OMO 模式下启用重复调用限制和待办提醒。各项检查按模式、模型能力和设备场景启用。

- `truncated-tool-reject` 拦截因长度限制而截断的调用参数。
- `hashline-anchor-edit` 在读取时提供行号和哈希。编辑时如果锚点失效，返回附近的最新行供模型核对。
- `read-before-write-lock` 要求先读取文件再执行编辑或覆盖写入。
- `repeat-call-circuit-breaker` 在连续第三次收到同参调用时拦截执行。
- `no-sleep-polling-guard` 拦截用 `sleep`、`Start-Sleep` 或本机 `ping` 实现的等待循环。
- `boulder-todo-continuation` 提醒模型处理未完成的待办。
- `announced-step-continuation` 在模型宣布下一步却没有调用工具时提醒继续，每次运行最多 2 次。仅桌面可用，`auto` 模式默认不启用。
- `claim-receipt-verifier` 核对最近一次修改之后是否有验证成功的记录。
- `multimodal-context-firewall` 根据模型的图像能力处理图片载荷。
- `financial-checkout-fence` 联动设备层 `CashierHardFence`，遇到支付页时交给用户操作。

## 定时任务

`ScheduleService` 在本机服务内计时，到点后通过 `headless-run.ts` 复用 `/v1/runs/stream` 的完整运行流程，因此会话记录、审批、推送和重连行为与手动发送一致。目标会话忙碌或已有 3 个定时任务在运行时，到期任务会等待，不会顶掉正在进行的运行。同一任务上一次还没结束时，本次记为"已跳过"。需要审批的操作仍等待用户处理，直到任务超时。服务未运行时任务不会执行。

## Agent 团队

`TeamService` 保存成员名单和留言板，并每 2 秒检查是否有成员需要唤醒。成员会话空闲且有写给它的新留言时，通过 `headless-run.ts` 启动一次运行，把上次之后的全部留言一并交给它；忙碌时留言会留到下一次运行。协调者就是发起团队的会话，只有它能增减成员。团队成员共用同一工作区，写入由现有的冲突检查保护，需要隔离时仍应使用独立 worktree。一次性的独立查询继续使用 `delegate_subagent`。

团队开启 lead 模式后，协调者的运行只带 `LEAD_TOOLS` 里的工具，由 `allowedToolNames` 在工具注册处过滤，因此未列出的工具即使被调用也会返回 `UNAUTHORIZED_TOOL`。

## 任务看板

`BoardService` 保存卡片并每 2 秒核对一次。卡片在 `doing` 时通过 `headless-run.ts` 在自己的会话里运行，结束或失败都进入 `review`；失败不退回 `todo`，否则自动开始会反复重试同一张卡片。用户直接在卡片会话里继续工作时，`doing` 与 `review` 会跟着会话状态变化，`done` 不变。`board` 工具没有移动到 `done` 的操作。

## 设计参考

Osmat 独立实现了运行循环和工具协议。桌面参考 [Pi](https://github.com/earendil-works/pi) 的会话分支与压缩方式，以及 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 的模型自主决策与用量反馈。手机参考 [dsh-android-phone](https://github.com/Lovepeace-art/dsh-android-phone) 的读屏和操作工具。检查点保留用户规则和标识符、中断续跑以及子任务报告轮次参考 [Alma](https://github.com/yetone/alma)（MIT）。委派参考 [dsh-Go 的子代理和团队](https://github.com/ccch1mneyyy/dsh-Go/blob/main/docs/guide/zh/15-agents.md) 的独立上下文与任务回执。跨设备传输沿用 AgentHub Remote v3。
