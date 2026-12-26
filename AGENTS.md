# Osmat 本地工程规范 (AGENTS.md)

**Osmat**（`dev.tanner.osmat`，专属形象 **Osma**，品牌源图 `assets/brand/`）是面向 **Android + Windows + 自建 Web** 的自适应 Agent 平台。

## 工作约定
1. **署名与编码**：统一署名 **Tanner**（品牌 **Tangwg**）；文档用中文、半角双引号 `""`、UTF-8 无 BOM + 纯 LF，禁留内网/Tailscale IP 或私有路径。
2. **许可证净室**：`Pi`、`ClawMobile`、`hermes-mobile`、`AgentHub` 按 MIT 归属；`Oh My OpenAgent`（SUL-1.0）仅借鉴公开机制，禁拷源码或提示词。
3. **零模拟铁律**：生产路径禁造假数据或静默回退模拟轨迹；未实现或缺依赖须诚实返回 `501`/`503` 错误码并登记 [TODO.md](TODO.md)。
4. **留痕与门禁**：改动须同步更新 [CHANGELOG.md](CHANGELOG.md)。全仓常驻必跑门禁为 `npm run verify`（对应 `.github/workflows/ci.yml` 的 `verify-node`，含 `check:lines` 单文件 `<= 800` 行与严格 LF/禁 CRLF 校验、`check:css` 全仓 CSS `!important <= 90` 自动门禁、`check:versions`、`verify:agenthub-compat`、`typecheck`、`test`、`build`）；本地可通过 `npm run hooks:install` 启用 `.githooks/pre-commit` 提交前快速门禁；按改动路径触发的原生门禁为：涉及 `apps/android-edge/**`、`packages/protocol/**` 或 CI 工作流时在 `apps/android-edge` 执行 `./gradlew :app:testArm64DebugUnitTest --no-daemon`（`test-android-jvm`），涉及 `apps/desktop-win/**`、`apps/server/**`、`packages/protocol/**`、`vendor/agenthub/**`、`scripts/bundle-desktop-hub.mjs`、`package.json`、`package-lock.json` 或 CI 工作流时在 `apps/desktop-win` 执行 `npm run test:rust`（`test-desktop-rust`，Windows 原生环境；干净检出需先执行 `npm run build`、`cargo build -p osmat-win-driver` 与 `OSMAT_ALLOW_DEBUG_DRIVER=1 npm run build:hub` 以准备 `apps/web/dist` 与 `src-tauri/resources/hub/`）；合入 `main` 时上述三项全部无条件执行并由 `ci-gate` 汇总放行。
5. **共享单一事实源**：AgentHub Rust Runner 与 `@xiaoran7/agenthub-remote-core` 统一通过仓内 `vendor/agenthub`（npm workspace）与 `agenthub-compat.json` 锁定同提交源码（禁手工散拷分叉），升级走 `npm run sync:agenthub -- <40位提交哈希>`。
6. **UI 基线**：遵循 `ui-design` 与 `product-typography`——禁彩色原生 Emoji，字重仅 `400/500/600`，对比度 `>= 4.5:1`，`100dvh` 锁高零跳动，启用 CSS `light-dark()` 与 `<dialog>`；现代动效原语（`@starting-style`、`overlay`、`transition-behavior: allow-discrete`、`interpolate-size: allow-keywords`、`startViewTransition`）按 Chromium/WebView2/Android WebView 渐进增强使用，其余引擎无 polyfill 优雅退化为即时或短淡入淡出。
7. **Karpathy 四原则、奥卡姆剃刀与两步减法法**：动工前亮明假设、取舍与 Non-goals（**Think Before Coding**）；优先满足当前真实需求的最简实现、Fail Fast，禁为极低概率竞态或假想未来私自加抽象层、静默兜底、跨进程锁、墓碑状态机或无必要的同仓双轨兼容（**Simplicity First & 奥卡姆剃刀**）；只改直接相关代码，替换架构后删死代码并同步更新守卫脚本（**Surgical Changes**）；过商定门禁即停，不指望 one-pass 写出极简代码，大改动做通后对 `git diff` 专门跑一轮去冗余防御的减法审查（**Bounded Verification + 二次减法 Pass**）。

## 产品不变量与防回归红线（严禁静默翻转）
1. **微信式通知默认态**：Android 通知默认 `DEFAULT_PERSISTENT_KEEPALIVE = false`（零常驻通知栏图标）、高优先级横幅与铃声渠道 `osmat_alerts_v3`、`notifyReplies = true`；严禁因后台保活需求把常驻通知默认翻回 `true`。
2. **CSS 零叠罗汉与 `!important` 上限**：禁止继续按版本号在 `apps/web/src/main.tsx` 末尾新增 `ux-v2xx.css` 补丁文件，全仓 CSS `!important` 总量上限 `<= 90`（仅限无障碍 `forced-colors`/`prefers-reduced-motion`/工具类，由 `npm run check:css` 自动门禁并接入 `npm run verify` 与 `.githooks/pre-commit`）；改动样式后运行 `npm run smoke:viewport` 在真浏览器 `1440x900` + `390x844` 浅/深色四场景实测防遮挡与对比度。
3. **双轨对齐、版本公式与发包交付**：前端交互/显示偏好（如 `showReasoning`、`showToolActivity`、`mergeAdjacentTools`、按钮尺寸）须同步覆盖 Osmat 原生与 AgentHub 远端双套组件；发版统一走 `node scripts/release-sync.mjs --bump <X.Y.Z>` + `--verify-all` + `--build-all`（串行构建 Rust 与 Gradle，`--build-all` 启动前校验 `VITE_OSMAT_RELEASE_BASE` 或 `apps/web/.env.local` 须为合法 `https://` 更新目录，除非显式传 `--allow-relative-release-base`；`check:versions` 强制 `patch <= 9`，Android `versionCode = major*10000 + minor*100 + patch*10`，`x86_64` 为 `+1`；Android 打包校验 `WEB_ASSET_STAMP` 与前端产物新鲜度）。归档阶段在清理旧版 `Osmat-v*` 产物前原子写入 `latest.json` 与 GNU coreutils 排序格式（UTF-8 LF）的 `Osmat-v<X.Y.Z>-SHA256.txt`（`--windows-only` 保留已校验的同版本 Android 条目），本地可通过 `node scripts/release-sync.mjs --verify-checksums` 核对校验清单、`latest.json` 与磁盘产物一致性；GitHub Release 发布或手动触发 `.github/workflows/release-checksums.yml` 时自动校验已上传的 `Osmat-v<X.Y.Z>-SHA256.txt`（缺失则按发布资产生成并补传，不伪造 SLSA 证明）。用户要求 Osmat "发包" 时，默认须将已校验的 Android ARM64 正式 APK 单独发到 Dovet `"Osmat"` 会话（`--room osmat`，禁夹带 `Osmat-v<X.Y.Z>-SHA256.txt` 等校验文件或日志）并核对发送回执；仅归档、官网链接或替换本机不能替代（当次另有指定除外）。
4. **多 Agent 工作区隔离**：并行会话须使用独立 `git worktree` 或分时提交，严禁多会话共享同一工作目录并发写盘或执行 `git reset`。

## 项目边界
- **单向依赖 DAG**：`@osmat/protocol`（零依赖）<- `@osmat/{harness,mobile-bridge,plugins}`（同构 TS ESM，零 `node:*`/DOM）<- `@osmat/{server,web}`。
- **Android 端（`apps/android-edge`）**：`targetSdk = 28` 内置 Termux、`:4391` 回环 `OsmatKeepAliveService`（默认关闭常驻通知，可选前台保活防息屏冻结）、StrongBox EC P-256 逐次验签、`CashierHardFence` 收银台硬阻断移交主屏。
- **Windows 端（`apps/desktop-win`）**：Tauri v2 关闭窗口即释放 WebView2、Win32 `FloorJobCage` 零孤儿笼（`windowsHide: true`），硬禁控 `KeePassXC`/UAC/`SelfSet`。
- **网关与远控红线**：`Magpie` 插件严守只读边界（禁触 `:3430` 控制面）；当前 `RemoteDesktopStage` 经已鉴权 `osmat-runner` 隧道传输 H.264 推流（`GET /v3/remote/runners/:id/desktop/stream`），旧版 runner 使用 JPEG 增量帧（`POST /v3/remote/runners/:id/desktop`），后端远控 URL 校验硬禁公共中继与公共 STUN。架构分册见 [docs/00-INDEX.md](docs/00-INDEX.md)。
