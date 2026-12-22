# 09 — Android 包体演进、回环保活守护、内置 Termux 与技能脱敏

- **作者**：Tanner · **关联实现**：`apps/android-edge/`、`packages/mobile-bridge/src/doctor-and-pii.ts`

---

## 1. 包体治理与内置 Termux 演进

- **砍除 Chaquopy 与终结多端重复 UI**：彻底废弃旧版占 `+30.14 MB` 的 4-ABI Chaquopy CPython（轻量计算收口至 `< 650 KB` QuickJS `codemode`，纯原生边缘壳体 `< 1.2 MB`），并淘汰多套重复原生界面，统一由 `apps/android-edge` 承载同源 `@osmat/web` 工作台。
- **内置裁剪版 Termux 发行包（`targetSdk = 28`）**：解除 Android 10+ `filesDir` W^X `execve` 限制并彻底移除外部 `com.termux` IPC；通过 `apps/android-edge/scripts/prune-termux-bootstrap.py` 将 `bootstrap-aarch64.zip` 裁剪至 `37.83 MiB`（`39,663,767` 字节，95 个 dpkg 运行时包，`RUNPATH` 指向 `/data/data/dev.tanner.osmat/files/usr/lib`）。解压期执行 `SHA256SUMS` 校验与全祖先链非软链（防多跳父目录软链逃逸）沙箱校验。

---

## 2. 本机回环守护（防息屏冻结）与真机物理边界

1. **`OsmatKeepAliveService`（`127.0.0.1:4391`）**：Android 息屏后会挂起 WebView JS 定时器与 `fetch`。Osmat 将端侧推理流（`PhoneDirectWireClient` / `OnDeviceAgentRunner`）与插件代理置于 `specialUse` 服务（含 `KeepAliveStateLatch` 三态锁与有界 10 分钟 `PARTIAL_WAKE_LOCK`；默认 `DEFAULT_PERSISTENT_KEEPALIVE = false`，仅在用户开启常驻保活时维持前台通知与原生上游保活流），暴露校验 `Host`/`Origin`/`Sec-Fetch-Site`、256-bit `X-Osmat-Token` 与负载上限（常规 `1 MiB`、运行流 `28 MiB`、上传 `32 MiB`、远端指令/队列 `10 MiB`，超限返回 `413`）的回环 HTTP/SSE 服务；亮屏后前端凭游标补齐状态，转发外部网关前自动剥离 `osmat_token`。
2. **OriginOS / vivo Android 17 真机适配**：`VivoPowerGuide` 直跳 `com.iqoo.powersaving` 引导开启"允许后台耗电"防 `fast_freezer` 冻结；`SecureConfigStore` 采用 AndroidKeyStore 原生随机 IV 兼容硬件 `randomizedEncryptionRequired`；`VirtualDisplay`（`displayId != 0`）禁调 `uiautomator` 且锁屏态诚实返回 `USER_UNLOCK_REQUIRED`；复用 Shizuku 检测并提示放宽 Android 12+ `max_phantom_processes`（32 子进程 `signal 9` 限制）。

---

## 3. `SkillPiiScrubber` 归纳技能导出四维脱敏

针对技能分享包中的隐私泄漏点，`scrubSkillForSharing` 在导出前执行确定性清洗与高危阻断：

| 风险维度 | 确定性清洗与阻断规则 |
| :--- | :--- |
| `entryTexts` 界面可见文本 | 仅白名单通用导航词放行，其余备注名、群名等一律剥离为 `[STRIPPED_ENTRY_TEXT]`，内嵌私钥同步触发高危阻断 |
| 密钥、凭据与高危私钥 | 擦除 URL Basic Auth、查询/JSON 键值（`token/key/secret/auth/password/cookie/session`）、`Bearer`/`sk-`/`ghp_`/`AIza`/`AKIA` 令牌；命中私钥块或助记词/支付密码时置 `blockedHighRisk = true` 并掩码正文 |
| 手机号、邮箱、证件与地址 | 线性时间 `O(N)` 扫描擦除邮箱，正则脱敏含空格/短横线手机号、18 位身份证号与省市区街道门牌收货地址 |
| 应用包名与传输信封 | 私有/内网包名映射为 `category:private_app`，强制 `canRunImmediately: false`；`packages/mobile-bridge/src/closed-loop-pipeline.ts` 中的 `sealSkillShareBundle` 当前为本地模拟签名封装（`osmat-nip44-sim-hmac-sha256-v1`，Base64 可读载荷 + 键控 MAC，默认使用进程内随机盐值，跨进程校验需显式传入同一 `secretSalt`，**非真实端到端加密**） |
