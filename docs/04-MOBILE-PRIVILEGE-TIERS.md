# 04 — Android 五级渐进提权、核心场景编排与硬件安全围栏

- **作者**：Tanner · **关联实现**：`packages/protocol/src/mobile.ts`、`packages/mobile-bridge/`、`apps/android-edge/`

---

## 1. 五级 Android 最小提权阶梯（`MobilePrivilegeStage`）

| 层级 (`stage`) | 原生机制 | 后台执行 | StrongBox 门禁 | 免无障碍风控 | 典型职责与边界 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `tier0_intent_media` | `MediaSessionManager` `TransportControls`、DeepLink、通知监听 | 支持 | 仅外发/改写时 | **是** | 锁屏 `< 50ms` 切歌暂停、URI 直达页面、本地通知分诊 |
| `tier1_assist_foreground` | 系统数字助理 `VoiceInteractionService`（`AssistStructure`） | 否（前台） | 否（只读） | **是** | 前台视图树按需识屏提取，零 `AccessibilityService` 银行风控 |
| `tier2_shizuku_vscreen` | `dev.rikka.shizuku` `UserService`（`uid=2000`）：Display `0` 紧凑 XML + 顶层 Activity 实时复核；`720x1280` `VirtualDisplay` 隔离投射 | **支持（解锁态）** | **强制（默认 `armed=false`）** | **是** | 后台搜歌点播、副屏播放课程、跨平台商品查价与加购 |
| `tier3_seccomp_python` | 协议兼容槽位：由服务端/同构 `< 650 KB` **QuickJS `codemode`** 沙箱承载（废弃 Chaquopy） | 支持 | 含外部动作时 | **是** | 多 SKU 凑单克重净价精确换算、批量 UI 过滤 |
| `tier4_termux_companion` | `targetSdk = 28` 应用内置裁剪版 Termux（`$PREFIX=/data/data/dev.tanner.osmat/files/usr`）+ `EmbeddedPosixShell` | 支持 | **高危写操作强制** | **是** | 手机本地 `bash`/`git`/`curl`/`ssh`/`pkg` 完整 POSIX 诊断 |

---

## 2. StrongBox 门禁与 `CashierHardFence` 双重硬阻断

- **Fail-Closed 硬件签名（`BiometricGuard.kt` / `ShizukuController.kt`）**：默认 `armed = false`（15 分钟空闲、锁屏、ADB 断开或通知栏急停立即原子撤防）；控屏与高危审批强验 AndroidKeyStore EC P-256（StrongBox 优先，TEE 回退）`SHA256withECDSA` 签名，新增指纹自动捕获 `KeyPermanentlyInvalidatedException` 轮换密钥；审批通知锁定 `VISIBILITY_PRIVATE` 且禁锁屏广播放行。
- **收银台硬围栏（`CashierHardFence.kt` / `ShizukuStepExecutor.kt`）**：Display `0` 每次抓树同步调 `queryTopComponentForDisplay(0)` 刷新真实顶层 Activity，UI Dump 失败以 `UNVERIFIED_MAIN_DISPLAY_SURFACE` 拒盲点；全宿主拦截支付宝/微信支付/云闪付/主流银行包、内嵌支付 SDK（`alipay.sdk`/`cashier`/`wallet`/`remittance`/`luckymoney`）、`password="true"`、安全键盘及带货币符号支付按钮，命中即阻断注入移交主屏；副屏遇测验/CAPTCHA/人脸核身即暂停，锁屏返回 `USER_UNLOCK_REQUIRED`。

---

## 3. `[0, 1]` 跨分辨率快路径归纳与单次有界修复

1. **坐标归一化**：将录制像素转换为 $x_{\text{norm}} = \text{centerX} / W,\ y_{\text{norm}} = \text{centerY} / H \in [0, 1]$，软键盘区域（$0.60 \le y_{\text{norm}} \le 0.90$）连续敲击自动折叠为参数化 `type_parameter` 步骤，映射目标屏幕像素时严格钳制在 `[0, targetDim - 1]`。
2. **单次有界修复（`repairBudgetMax = 1`）**：重放优先匹配语义标签与角色；若后置条件漂移，最多唤醒 1 次紧凑树重锚，二次漂移、包名失配或触碰 `checkout_handoff_fence` 立即 Fail-Closed 中止。
