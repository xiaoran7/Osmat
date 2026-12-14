# 03 — 自适应 Harness 路由、自主压缩与零缓存污染切换

- **作者**：Tanner · **关联实现**：`packages/protocol/src/harness.ts`、`packages/harness/`

---

## 1. `(ModelCapabilityTier x TaskProfile)` 路由决策矩阵

| 模型层级 (`tier`) | 任务特征 | 解析模式 (`resolvedMode`) | 推理档位 (`effort`) | 核心护栏 (`enabledGuards`) | `hashline` | `selfCompaction` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `frontier` | `simple` / `moderate` | `pi-sovereign` | `medium` / `high` | `truncated-tool-reject`（涉移动端加 `financial-checkout-fence`） | 关 | **开** |
| `frontier` | `complex` 跨模块编排 | `omo-dag` | `high` / `xhigh` | `truncated-tool-reject`、`claim-receipt-verifier`、`boulder-todo-continuation` | 按子节点 | **开** |
| `workhorse` | `simple` 只读问答 | `pi-sovereign` | `low` / `medium` | `truncated-tool-reject`、`repeat-call-circuit-breaker` | 关 | **开** |
| `workhorse` | `moderate` 写入/控屏 | `omo-guarded` | `medium` / `high` | 先读后写锁、Hashline、3 次熔断、禁轮询、Claim-Receipt | **开** | 开 |
| `fast_weak` | 任意写入或设备操控 | `omo-guarded` | `low` / `medium` | **全量 9 项确定性护栏按面激活** | **强制开** | 关（宿主 `78%` 兜底） |
| 任意层级 | `hasVisualInput = true` | 同上对应模式 | 同上 | 叠加 `multimodal-context-firewall`（剥离历史裸 Base64 大图） | 同上 | 同上 |

---

## 2. 三大运行模式与 9 项确定性护栏

1. **`pi-sovereign` 与 `context_checkpoint` 自压缩**：面向旗舰模型提供精简工具集 + QuickJS `codemode` 批处理沙箱。支持 `fold_outputs`（折叠历史工具大输出）与 `handoff_phase`（阶段边界生成含 `readFiles`/`modifiedFiles`/`nextSteps` 的 `CompactionPayload`），由 `CompressionCommitFence` 保证中断零破坏。
2. **`omo-guarded` 9 项确定性护栏**（SUL-1.0 净室状态机）：
   - `truncated-tool-reject`：`stopReason === 'length'` 时拒跑残缺参数；
   - `hashline-anchor-edit`：`read_file` 输出 `行号#2位辅音哈希|代码`，`edit_file` 失配拒写并回传 `±2` 行最新锚点（保留 LF/CRLF）；
   - `read-before-write-lock`：无 `readToken` 禁 `edit_file` 或 `write_file` 覆盖旧文件；
   - `repeat-call-circuit-breaker`：连续 3 次同参非可恢复调用在执行前短路拦截；
   - `no-sleep-polling-guard`：拦截 `sleep` / `Start-Sleep` / 本地 `ping` 轮询；
   - `boulder-todo-continuation`：未完结步骤阻止静默结单；
   - `claim-receipt-verifier`：完结/测试通过断言在末次编辑后缺 `exitCode === 0` 验证记录时打回补测；
   - `multimodal-context-firewall`：剥离历史轮次重复 `screenshotBase64`；
   - `financial-checkout-fence`：控屏前预检并联动驱动层 `CashierHardFence`，命中支付页即挂起移交主屏。
3. **`omo-dag` 前沿调度**：维护 `TaskStatus x ResidencyState` 并受 `maxResident` 配额门控；支持 `ESCALATE: deep-high` 升级旗舰模型，上游 `failed` 自动级联下游为 `skipped`。

---

## 3. 零缓存污染模式移交与并发序屏障

- **前缀冻结与三层缓存断点**：`SessionPromptCache` 在单次压缩纪元内冻结 `stable` + `context`（`AGENTS.md` 智能头尾截断）+ `volatile` 三层提示词（Anthropic 协议对前两层静态块与工具定义末尾设置 `cache_control: { type: 'ephemeral' }`）；同会话跨强弱层级切换时自动按 `tierArchitecture` 刷新，纪元内环境增量仅追加尾部 `system_delta`。
- **写屏障并发只读预取**：同一轮多工具调用仅对当前游标处的**连续只读工具段**并发预执行，绝不跨越 `write_file` / `edit_file` 写屏障乱序读取。
