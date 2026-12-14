# Osmat 本地工程规范 (AGENTS.md)

**Osmat**（`dev.tanner.osmat`，专属形象 **Osma**，品牌源图 `assets/brand/`）是面向 **Android + Windows + 自建 Web** 的自适应 Agent 平台。

## 工作约定
1. **署名与编码**：统一署名 **Tanner**（品牌 **Tangwg**）；文档用中文、半角双引号 `""`、UTF-8 无 BOM + 纯 LF，禁留内网/Tailscale IP 或私有路径。
2. **许可证净室**：`Pi`、`ClawMobile`、`hermes-mobile`、`AgentHub`、`onekb/OpenUU` 按 MIT 归属；`Oh My OpenAgent`（SUL-1.0）仅借鉴公开机制，禁拷源码或提示词。
3. **零模拟铁律**：生产路径禁造假数据或静默回退模拟轨迹；未实现或缺依赖须诚实返回 `501`/`503` 错误码并登记 [TODO.md](TODO.md)。
4. **留痕与门禁**：改动须同步更新 [CHANGELOG.md](CHANGELOG.md)，并通过 `npm run verify`（含 `check:lines` 单文件 `<= 800` 行、`check:versions` 全仓版本号一致与纯 LF 门禁）。
5. **共享单一事实源**：AgentHub Remote v3 逻辑统一消费 `@xiaoran7/agenthub-remote-core`（禁手拷分叉），升级走 `npm run sync:agenthub`。
6. **UI 基线**：遵循 `ui-design` 与 `product-typography`——禁彩色原生 Emoji，字重仅 `400/500/600`，对比度 `>= 4.5:1`，`100dvh` 锁高零跳动，启用 CSS `light-dark()` 与 `<dialog>`。
7. **Karpathy 四原则、奥卡姆剃刀与两步减法法**：动工前亮明假设、取舍与 Non-goals（**Think Before Coding**）；优先满足当前真实需求的最简实现、Fail Fast，禁为极低概率竞态或假想未来私自加抽象层、静默兜底、跨进程锁、墓碑状态机或无必要的同仓双轨兼容（**Simplicity First & 奥卡姆剃刀**）；只改直接相关代码，替换架构后删死代码并同步更新守卫脚本（**Surgical Changes**）；过商定门禁即停，不指望 one-pass 写出极简代码，大改动做通后对 `git diff` 专门跑一轮去冗余防御的减法审查（**Bounded Verification + 二次减法 Pass**）。

## 产品不变量与防回归红线（严禁静默翻转）
1. **微信式通知默认态**：Android 通知默认 `DEFAULT_PERSISTENT_KEEPALIVE = false`（零常驻通知栏图标）、高优先级横幅与铃声渠道 `osmat_alerts_v3`、`notifyReplies = true`；严禁因后台保活需求把常驻通知默认翻回 `true`。
2. **CSS 零叠罗汉与 `!important` 上限**：禁止继续按版本号在 `apps/web/src/main.tsx` 末尾新增 `ux-v2xx.css` 补丁文件，全仓 CSS `!important` 总量上限锁死 `<= 90`（仅限无障碍 `forced-colors`/`prefers-reduced-motion`/工具类）；改动样式后运行 `npm run smoke:viewport` 在真浏览器 `1440x900` + `390x844` 浅/深色四场景实测防遮挡与对比度。
3. **双轨对齐与一键发版同步**：前端交互/显示偏好（如 `showReasoning`、`showToolActivity`、`mergeAdjacentTools`、按钮尺寸）须同步覆盖 Osmat 原生与 AgentHub 远端双套组件；发版统一走 `node scripts/release-sync.mjs --bump <X.Y.Z>` + `--verify-all` + `--build-all`（经 `check:versions` 校验与 Android `WEB_ASSET_STAMP` 缓存戳/新鲜度阻断）。
4. **多 Agent 工作区隔离**：并行会话须使用独立 `git worktree` 或分时提交，严禁多会话共享同一工作目录并发写盘或执行 `git reset`。

## 项目边界
- **单向依赖 DAG**：`@osmat/protocol`（零依赖）<- `@osmat/{harness,mobile-bridge,plugins}`（同构 TS ESM，零 `node:*`/DOM）<- `@osmat/{server,web}`。
- **Android 端（`apps/android-edge`）**：`targetSdk = 28` 内置 Termux、`:4391` 回环 `OsmatKeepAliveService` 防息屏冻结、StrongBox EC P-256 逐次验签、`CashierHardFence` 收银台硬阻断移交主屏。
- **Windows 端（`apps/desktop-win`）**：Tauri v2 关闭窗口即释放 WebView2、Win32 `FloorJobCage` 零孤儿笼（`windowsHide: true`），硬禁控 `KeePassXC`/UAC/`SelfSet`。
- **网关与远控红线**：`Magpie` 插件严守只读边界（禁触 `:3430` 控制面）；内置 OpenUU 远控硬禁公共中继与公共 STUN。架构分册见 [docs/00-INDEX.md](docs/00-INDEX.md)。
