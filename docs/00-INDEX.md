# Osmat 架构规范总索引与不变量

- **项目标识**：Osmat（`dev.tanner.osmat`，作者：Tanner / Tangwg）
- **当前架构基线**：`v2.11.2`（同构核心四包 + Node 22+ 控制面 + React 19 工作台 + Windows Tauri v2/Win32 宿主、随包 `node.exe`/`osmat-hub.mjs` 与 `vendor/agenthub` 锁定的 `osmat-runner` + Android 内置 Termux 边缘端）

---

## 1. 模块化架构分册导航

| 分册 | 核心主题 | 关联模块 | 关键契约与工程产出 |
| :--- | :--- | :--- | :--- |
| [01-BENCHMARK-SYNTHESIS.md](01-BENCHMARK-SYNTHESIS.md) | 四大基线对标与净室综合 | `packages/protocol` | `Pi` 前缀缓存、`Oh My OpenAgent`（SUL-1.0 净室）护栏、`ClawMobile` 5 缺口根治、`hermes-mobile` 原生基座 |
| [02-FIRST-PRINCIPLES-STACK.md](02-FIRST-PRINCIPLES-STACK.md) | 第一性原理与三层同构栈 | `packages/*`、`apps/*` | Web/Tauri (`< 60MB`) + 零耦合 TS ESM 核心 + 极薄 Kotlin/Rust 原生边缘驱动 |
| [03-ADAPTIVE-HARNESS.md](03-ADAPTIVE-HARNESS.md) | Osmat Agent 与上下文管理 | `@osmat/harness` | 自主执行、按需工具、记忆、检查点、缓存统计与跨设备委派 |
| [04-MOBILE-PRIVILEGE-TIERS.md](04-MOBILE-PRIVILEGE-TIERS.md) | Android 五级提权与收银台围栏 | `@osmat/mobile-bridge`、`android-edge` | `Tier 0..4` 阶梯、StrongBox EC P-256 验签、`CashierHardFence` 硬阻断、`[0, 1]` 归一化快路径 |
| [05-PLUGIN-ECOSYSTEM.md](05-PLUGIN-ECOSYSTEM.md) | 解耦插件生态与 JSONC 剪枝 | `@osmat/plugins` | Magpie `:3425` 只读分级、`@xiaoran7/agenthub-remote-core` SSOT、Dovet Relay v2、Hermes/ntfy、无效叶剪枝 |
| [06-MIGRATION-ROADMAP.md](06-MIGRATION-ROADMAP.md) | `M1..M4` 里程碑与演进纪要 | 全栈工作区 | `v0.3 -> v1.0` 双端闭环及 `v2.0..v2.9` 内置 Termux、SQLite WAL/FTS5、`vendor/agenthub` 与协作演进 |
| [07-DEEP-DIVE-PI-DURABLE-CODEMODE.md](07-DEEP-DIVE-PI-DURABLE-CODEMODE.md) | 桌面防闪白、Durable 与 QuickJS | `@osmat/harness`、`@osmat/server` | `127.0.0.1` 禁 Cookie、`DWMWA_CLOAK` 首帧锁、`ToolPark` 零内存挂起、`quickjs-wasi` 64 MiB 沙箱 |
| [08-DEEP-DIVE-WINDOWS-DESKTOP-AND-MEMORY.md](08-DEEP-DIVE-WINDOWS-DESKTOP-AND-MEMORY.md) | Win32 免抢焦点、Floor Job 与记忆 | `apps/desktop-win`、`@osmat/plugins` | `CDP -> UIA/PrintWindow -> 两跳 SendInput`、`KeePassXC`/UAC/`SelfSet` 禁控、`FloorJobCage`、`Kibitzer` 门禁 |
| [09-DEEP-DIVE-ANDROID-APK-TERMUX-AND-PII.md](09-DEEP-DIVE-ANDROID-APK-TERMUX-AND-PII.md) | Android 回环、内置 Termux 与脱敏 | `apps/android-edge`、`@osmat/mobile-bridge` | 砍除 Chaquopy、回环 FGS 防息屏冻结、vivo `fast_freezer` 引导、内置 Termux、`SkillPiiScrubber` |
| [10-DEVICE-TELEMETRY-AND-REMOTE-DESKTOP.md](10-DEVICE-TELEMETRY-AND-REMOTE-DESKTOP.md) | 硬件遥测与远程操控 | `@osmat/web`、`win-driver`、`@osmat/server` | 按需硬件快照（零 `ready` 膨胀）、Runner 隧道 H.264 推流远控（旧端 JPEG 增量回退）与后端公共中继校验 |
| [11-OSMAT-RUNNER-AND-SUPERSET-ROADMAP.md](11-OSMAT-RUNNER-AND-SUPERSET-ROADMAP.md) | Osmat 超集演进与 `osmat-runner` 集成 | `desktop-win`、`server`、`android-edge` | PC/手机单应用闭环、8 大实测缺口、P0–P4 随启内置 `osmat-runner` 与平滑替代 AgentHub 路线 |
| [12-MULTI-AGENT-COLLABORATION.md](12-MULTI-AGENT-COLLABORATION.md) | 多 Agent 并行协作与双轨防撞仲裁 | `protocol`、`harness`、`server`、`web` | 双轨智能分流、WriteScope 领地、Intent-CAS 防回滚、Worktree 槽位/冲突雷达与顺序合并台 |

---

## 2. 六大跨层架构不变量（Architectural Invariants）

1. **SUL-1.0 净室隔离**：对 `Oh My OpenAgent` 仅研究公开控制流规律，仓库内零源码片段或提示词文本引用。
2. **核心层纯同构零耦合**：`@osmat/{protocol,harness,mobile-bridge,plugins}` 严禁引用 `node:*` 或 `window`/`document`，一切宿主 I/O 与模型流经 `*Operations` 与 `WireStreamFn` 注入。
3. **前缀 KV 缓存单调追加**：单次压缩纪元内根系统提示词保持只读冻结，模式移交与增量状态仅追加尾部条目，压缩边界才刷新根前缀。
4. **Magpie 只读与 AgentHub SSOT**：Magpie 插件严禁触碰 `:3430` 控制面或重启宿主服务；AgentHub Remote v3 与 Rust Runner 统一通过仓内 `vendor/agenthub`（npm workspace）与 `agenthub-compat.json` 锁定。
5. **移动端最小提权与支付硬阻断**：默认 `armed = false`，高危操作强制绑定 StrongBox/TEE EC P-256 签名；命中收银台、内嵌支付 SDK 或密码输入页时在驱动层无条件阻断自动注入并移交物理主屏。
6. **配置局部容错与单文件行数红线**：JSONC 配置单叶错误仅剪枝回退该字段并输出 `DiyConfigDiagnostic`，绝不致白屏或拒启；`check:lines` 强制全仓单文件 `<= 800` 行并执行严格 LF（禁 CRLF）门禁。
