# Osmat 真实待办清单 (TODO.md)

本文件遵循**零模拟、零硬编码、未做即明示**原则：尚未真实落地的能力在生产路径统一返回 `501 NOT_IMPLEMENTED` 或 `503` 明确错误码，绝不返回伪造数据或模拟轨迹。

---

## P0 — 真机与实网闭环验收

### 1. `dev.tanner.osmat` 内置 Termux 真机冷启验收与可选 `x86_64` 构建
- **现状**：Android 端锁定 `targetSdk = 28` 并移除外部 `com.termux` IPC，内置 `bootstrap-aarch64.zip` 已裁剪至 `37.83 MB`（95 个运行时包，408 个 ELF64 `DT_NEEDED` 零缺失，`RUNPATH` 指向 `/data/data/dev.tanner.osmat/files/usr/lib`）。
- **待办**：在未装外部 Termux 的 ARM64 真机全新安装 `arm64` APK，验收首次自动解压 `$PREFIX` 并跑通 `bash`/`pkg`/`git`/`curl`/`ssh`；模拟器按需执行 `build-osmat-termux-bootstrap.ps1 -Arch x86_64`。

### 2. AgentHub Remote v3 实网联调与 Windows Sidecar 安装包捆绑
- **现状**：Server、Android 与 Web 统一消费 `@xiaoran7/agenthub-remote-core@2.8.55` SSOT（`/v1/auth/login`、`/v3/remote/*`、`fs_guard` 目录启动、审批/提问与控制权围栏），桌面端支持 `AgentHubRunnerSidecarManager`（只读复用已有 `:4200` 实例，防误杀 `409 EXTERNAL_RUNNER_PROTECTED`）。
- **待办**：在真机与 PC 实测多机洞察、SSE 自愈、跨端审批与 Sidecar 启停；在 Windows Release 打包管线自动封装 `agenthub-runner.exe` 与 `osmat-win-driver.exe`。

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
- **现状**：`apps/desktop-win/package.json`（`build:driver` / `build:hub` / `build:host`）与 `scripts/bundle-desktop-hub.mjs`、`scripts/stage-agenthub-runner.mjs` 已自动化编译并封装 `osmat-win-driver.exe`（连同 `osmat-hub.mjs`、`quickjs.wasm` 至 `src-tauri/resources/hub/`）及带 SHA-256 校验的 `osmat-runner`（至 `src-tauri/resources/runner/`）；独立开发态未检测到二进制时仍诚实返回 `DRIVER_BINARY_NOT_FOUND` / `RUNNER_BINARY_NOT_FOUND`。
