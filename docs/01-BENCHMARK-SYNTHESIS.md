# 01 — 四大基线系统源码级对标与净室综合

- **作者**：Tanner · **关联契约**：`packages/protocol/src/{model,harness,mobile}.ts`

---

## 1. 基线矩阵与许可证合规边界

| 基线项目 | 上游标识 | 许可证 | Osmat 吸收资产与合规准则 |
| :--- | :--- | :--- | :--- |
| **Pi** | `earendil-works/pi` | MIT | 增量 `SystemMessage` 前缀 KV 缓存保护、正交 `*Operations` 注入、JSONL 会话树、QuickJS `codemode` 与 `ToolPark` 挂起 |
| **Oh My OpenAgent** | `code-yeongyu/oh-my-openagent` | SUL-1.0 | **严格净室独立重实现**：仅提炼 `LINE#HASH|` 行锚、先读后写锁、3 次重复熔断、Todo 停滞守卫、Claim-Receipt 验真与前沿 DAG 状态机规律 |
| **ClawMobile** | `ClawMobile/ClawMobile` | MIT | `/v1/runs` 任务信封、`dump_id` 紧凑树检索、Trace Induction 快路径编译，并根治其 5 项生产缺口 |
| **Hermes Mobile** | `hermes-mobile v0.1.29` (Tanner) | MIT | 继承真机验证的 Shizuku 虚拟副屏、StrongBox EC P-256、`MediaSession` 与 `VoiceInteractionService`；废弃 `+30.14 MB` Chaquopy Python |
| **Alma** | `yetone/alma`（调研提交 `9ff5db52`） | MIT | 独立实现压缩后保留用户规则与标识符、断流有限续跑、预告未执行提醒与子任务报告轮次；不引入其 MyGo 界面、中继与"禁止内置工具"约束 |

---

## 2. 核心机制取舍

1. **前沿旗舰极简主权（源自 Pi）**：动态环境变化以尾部 `system_delta` 追加而非改写 `messages[0]`，保障前缀 `cacheRead` 命中；`stopReason === 'length'` 截断时拒跑残缺工具调用；会话树按 `(id, parentId)` 只追加存储，压缩保留 `firstKeptEntryId`、`readFiles`、`modifiedFiles` 与 `nextSteps`。
2. **弱/快模型确定性外骨骼（SUL-1.0 净室重实现）**：纠错下沉至工具边界——`LINE#HASH|` 双辅音行指纹校验（失配回传 `±2` 行最新锚点）、单次 `readToken` 先读后写锁、`(toolName, canonicalJson(args))` 3 次熔断器、禁 `sleep` 轮询与完结前 `Claim-Receipt` 退码验真；多子任务采用 `TaskStatus x ResidencyState` 前沿 DAG，受 `maxResident` 配额门控并支持 `ESCALATE: deep-high` 升级。

---

## 3. 修复 ClawMobile 的五大生产缺口

| 缺口 | ClawMobile 风险 | Osmat 根治方案 |
| :--- | :--- | :--- |
| **1. 缺 Android 原生源码** | 无法自主编译审计权限与硬件密钥库 | 独立构建 `apps/android-edge`（`dev.tanner.osmat`），集成 StrongBox/TEE、Shizuku 与内置 Termux |
| **2. 回环免鉴权控制面** | 跨设备暴露即裸奔或无法远程连接 | Node 内置常量时间 `OSMAT_API_TOKEN` 与 `Origin`/`Host` 白名单；Android 回环强检 256-bit `X-Osmat-Token` |
| **3. 伪幂等 `clientRunId`** | 弱网重发重复派生并发控屏任务 | 建立 `(clientId, clientRunId) -> runId` 幂等索引（缺省 `anon-client`，附 SHA-256 载荷冲突校验），重试复用原实例 |
| **4. 审批与实时流悬空** | 仅靠轮询，缺人类实时拦截通道 | 原生提供 `GET /v1/events`、`POST /v1/runs/stream`、`GET /v1/runs/:runId/events` SSE 流与 `HardwareApprovalRequest` 挂起/唤醒闭环 |
| **5. 录制像素硬编码** | 跨分辨率副屏重放点击全部偏靶 | `MobileScreenAnchor` 强制 `[0, 1]` 归一化 `(xNorm, yNorm)` 叠加语义匹配与单次有界修复 |
