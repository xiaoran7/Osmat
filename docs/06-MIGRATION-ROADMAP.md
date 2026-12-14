# 06 — Osmat 架构演进路线与核心里程碑纪要

- **作者**：Tanner · **演进脉络**：`hermes-mobile v0.1.29` -> `Osmat v0.1..v1.0`（四阶段基座定型）-> `v2.0..v2.5`（全栈产品化与跨端生态融合）

---

## 1. 存量隔离与双端守恒基线

1. **独立包名并存（`dev.tanner.osmat`）**：拥有独立沙箱目录、AndroidKeyStore 别名（`osmat.ec.p256.approval.v1` / `osmat.aes256.config.v1`）与通知通道，通过 `NotificationOwnerHandoff` 与 `SignedMigrationImporter`（原子 `.tmp -> rename` + 不可变 `local_only` 隐私戳）平滑承接旧数据。
2. **视图单源化与双端内核守恒**：终结多套重复原生 UI，统一复用 `@osmat/web`；Android 端死守 `OsmatKeepAliveService` 回环游标流、`BiometricGuard` EC P-256 验签与 `CashierHardFence` 收银台硬阻断；Windows 端死守按需销毁 WebView2、`FloorJobCage` 零孤儿进程笼与 `KeePassXC`/UAC/`SelfSet` 禁控门禁。

---

## 2. 演进阶段总览

| 阶段 / 版本 | 核心工程交付 | 关键验证结论 |
| :--- | :--- | :--- |
| **M0 (`v0.1–v0.3`)** | 建立同构四包（`protocol`/`harness`/`mobile-bridge`/`plugins`）、异步持久化控制面、标准 `stdio` ACP 插件与响应式 DIY 工作台 | 单向 DAG 零 `node:*`/DOM 耦合，JSONC 无效叶剪枝生效 |
| **M1 (`v0.4.0`)** | 落地三协议 SSE 客户端（Anthropic `/v1/messages`、OpenAI `/v1/responses` & `/v1/chat/completions`）、路径沙箱 `NodeWorkspaceOperations` 与 `quickjs-wasi`（64 MiB 堆 + 微任务原子中断） | 三协议前缀缓存 `cacheRead` 命中，同步与微任务死循环确定性中断 |
| **M2 (`v0.5.0`)** | 落地 Rust 2-Crate `apps/desktop-win`（`osmat-desktop` + `osmat-win-driver`）：`DWMWA_CLOAK` 防闪白、关闭窗口释放 WebView2、`FloorJobCage` 与免抢焦点 `UIA + PrintWindow` | 托盘态 `< 25 MB`、窗口态 `< 60 MB`，强杀父进程后孙进程零残留 |
| **M3–M4 (`v0.6–v1.0`)** | 建立 `apps/android-edge`（砍除 `+30.14 MB` Chaquopy，纯壳体 `< 1.2 MB`），打通 `:4391` 回环 FGS、StrongBox、Shizuku、`[0, 1]` 快路径单次有界修复与 Linux 沙箱全链路回归 | Android 16 `x86_64` 零 `berberis` 崩溃，跨站写请求 `403` 精确拦截 |
| **v2.0–v2.4** | 三层会话冻结提示词、`MEMORY.md`/`USER.md` 定界记忆、20 项生产工具、文件检查点回滚；Android 升级 `targetSdk = 28` 并集成裁剪至 `37.83 MB` 的内置 Termux bootstrap；生产容器化（非 root + `tini`） | 淘汰外部 `com.termux` IPC，Android 17 真机 AES-GCM 硬件随机 IV 实测通过 |
| **v2.5 (`v2.5.0–v2.5.9`)** | 原生 `node:sqlite` WAL + FTS5 + Brotli/ETag 100x 性能引擎；Osma 形象与"桂花之色"亚克力主题；接入 `@xiaoran7/agenthub-remote-core` SSOT、Magpie `:3425` 只读看板、Dovet Relay v2 一级工作台、`.Osmat` 主目录及 OpenUU 自建双路由远程桌面 | 全栈类型检查、Vitest、Rust Workspace 与 Android JUnit 门禁全绿 |
| **v2.6 (`v2.6.0`)** | 微信式非驻留通知、桌面端独立 `hub/osmat-hub.mjs` 捆绑与 CORS/PNA 修复、可搜索工作区选择器与实时 Git 状态胶囊、本机 Magpie/CCS 只读自动发现弹窗与零雾化通透侧栏 | 全栈 Vitest（47 套 225 项）、Rust（23 项）、Android JUnit 与独立桌面控制面冒烟全绿 |
