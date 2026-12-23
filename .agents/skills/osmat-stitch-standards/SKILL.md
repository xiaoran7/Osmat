---
name: osmat-stitch-standards
description: Engineering, architecture, UI/UX, and PR quality standards for Osmat (dev.tanner.osmat). Load before investigating, implementing, refactoring, or opening pull requests on Osmat so changes match maintainer preferences, product invariants, and verification gates.
---

# Osmat 开发与 PR 交付规范（Stitch / 外部协作专用）

本技能沉淀 **Osmat**（`dev.tanner.osmat`，作者 **Tanner** / 品牌 **Tangwg**）的工程取舍、产品不变量、界面偏好与高频审查避坑清单。动工与提交 PR 前逐条核对。

---

## 1. 编码纪律：Karpathy 四原则与两步减法法

1. **Think Before Coding**：改代码前先核对现有仓库最新 `main` 实现与既有调用方，明确假设、取舍与 Non-goals；仓库已有等价或更优机制时直接复用，禁止平行再造轮子。
2. **Simplicity First & 奥卡姆剃刀**：优先满足当前真实痛点的最简实现，**Fail Fast**。严禁为极低概率竞态或假想未来私加抽象层、跨进程锁、重复墓碑状态机、copy-only 爆盘备份、新旧双轨兼容、静默兜底或无调用方空壳。
3. **Surgical Changes**：只改与问题直接相关的代码；替换旧逻辑后删除死代码与被遮蔽的死路由，同步更新对应守卫脚本，禁止为过检留空壳。
4. **提交前二次减法 Pass**：功能与测试跑通后，必须专门复审一遍完整 `git diff`，主动砍掉过度防御、重复 helper、多余导出与无操作价值的提示横幅，再开 PR。

---

## 2. 不可违背的产品与架构不变量

| 红线 | 具体约束 |
| :--- | :--- |
| **单文件 800 行硬门禁** | `npm run check:lines` 对全仓 `.ts/.tsx/.js/.mjs/.css/.md/.html/.rs/.kt/.kts`（**含测试与文档**）强制 `<= 800` 行并警告 CRLF。改动前先查目标文件当前行数；接近 800 行时应将纯逻辑下沉至高内聚子模块，**严禁把多条语句强压成单行凑数**。 |
| **单向依赖 DAG** | `@osmat/protocol`（零依赖）← `@osmat/{harness,mobile-bridge,plugins}`（同构 TS ESM，**禁引 `node:*` 与 DOM**）← `@osmat/{server,web}`。 |
| **`vendor/agenthub` 单一事实源** | **严禁**在 PR 中手工修改 `vendor/agenthub`；协议与 Runner 升级仅通过 `npm run sync:agenthub` 锁定上游提交。 |
| **Android 微信式通知默认态** | 默认 `DEFAULT_PERSISTENT_KEEPALIVE = false`（零常驻通知栏图标）、高优先级横幅/铃声渠道 `osmat_alerts_v3`、`notifyReplies = true`；**严禁**为后台保活将常驻通知默认翻回 `true`。 |
| **Magpie 与远控安全边界** | Magpie 插件严守只读边界（禁触 `:3430` 控制面或重启服务），凭据严格绑定 origin；远程操控后端 URL 校验硬禁公共中继与公共 STUN；Windows `win-driver` 硬禁控 `KeePassXC`/UAC/`SelfSet`；Android `CashierHardFence` 硬阻断支付/收银台/密码页并移交主屏。 |
| **零模拟与诚实指标** | 生产路径严禁造假数据、伪造非零默认指标或静默回退模拟轨迹；缺失指标用可空语义诚实展示，未实现能力统一返回 `501`/`503`。 |
| **隐私与净室边界** | 设置页尊重各 Agent 记忆私密性（提供名称、简短说明与按需打开源文件入口，**默认不展开其他 Agent 记忆正文**）；`Oh My OpenAgent`（SUL-1.0）仅借鉴公开机制，严禁拷贝源码或提示词；公开仓库禁留内网/Tailscale IP、私有域名、个人本机路径或凭据。 |
| **署名与文件编码** | 公开代码、文档与提交署名统一为 **Tanner**；文档用中文、半角双引号 `""`、UTF-8 无 BOM + 纯 LF（`.bat`/`.cmd` 例外）。 |

---

## 3. UI / 排版 / 交互偏好

- **双轨对齐**：前端显示与交互偏好（如 `showReasoning`、`showToolActivity`、`mergeAdjacentTools`、`showTimestamps`、按钮热区、复制与触感）必须同步覆盖 **Osmat 原生** 与 **AgentHub 远端** 两套组件。
- **极简信息面**：删掉重复标题、无操作价值的灰色小字、装饰性副标题与提示条；配置区的长说明统一收进**行内问号帮助提示**（嵌套浮层内禁用 teleport，就近挂载）。
- **稳定布局与视觉基线**：
  - 严禁使用彩色原生 Emoji，统一用项目 SVG 图标或清晰文字；
  - 字重仅用 `400 / 500 / 600`，正文与控件对比度 `>= 4.5:1`（覆盖浅/深色、玻璃材质与全部强调色）；
  - 多 Tab 面板固定容器高度（flex 纵排 + 内容区撑开 + 底部动作 `mt-auto`），加载骨架与成品同尺寸；
  - 顶栏全宽、常驻工具放外侧，滚动区设 `scrollbar-gutter: stable` 防横向跳动；
  - `overscroll-behavior: contain` 仅用于独立滚动区或浮层；焦点边框四边贴合控件真实圆角与边界；
  - **禁止**在 `apps/web/src/main.tsx` 末尾按版本号继续追加 `ux-v2*.css` 补丁文件；全仓 CSS `!important` 人工审查上限 `<= 90`（仅限无障碍/工具类）；现代 CSS 动效原语（`@starting-style`、`overlay`、`transition-behavior: allow-discrete`、`interpolate-size`、`light-dark()`）按 Chromium/WebView2 渐进增强并遵守 `prefers-reduced-motion`。
- **中英文排版**：保留 URL、代码、ID 与用户原文的精确字节；动态数字用等宽数字（`tabular-nums`）或预留宽度防抖动；移动端窄屏优先短索引 + 下钻页/底部抽屉。

---

## 4. 高频缺陷避坑红线（实战自查表）

合入前逐条核查是否踩中以下高频反模式：

1. **禁止将业务 404 当成“不支持的旧网关”**：网关返回 `404` 可能是 `session_not_found` / `device_not_found`，切勿据此永久拉黑整站偏好同步或草稿同步。
2. **`indeterminate` 回执绝不返回 `ok: true`**：不确定回执必须返回 `ok: false`（附 `error: "indeterminate"` 及 `receipt` / `commandId`），防止调用方误判已受理。
3. **禁止跨时钟比较**：服务端/远端工作站的 `lastActivityAtMs` 不可与客户端 `Date.now()` 直接比大小（时钟偏斜会误拒真实完成快照）；比较状态新鲜度须统一同一端时钟或单调游标/代次。
4. **禁止用 UA 架构字样拦截现代 Android 浏览器**：Chrome/Edge UA Reduction 后 Android UA 默认为 `Linux; Android 10; K` 不含 `arm64`，识别下载目标时不可因此拒绝检查更新（仅明确拒绝 32 位 ABI）。
5. **发送清草稿与触感反馈的时机**：清本地草稿与触发确认触感应发生在**服务端受理/入队当刻**，绝不可 `await` 整轮 SSE 流式回复结束后再执行，也不可在未受理前提前清空导致失败丢字。
6. **并发去重与共享 AbortSignal**：多请求复用同一 `inFlight` Promise 做幂等去重时，**严禁**将共享上游请求绑定到首个调用方的 `AbortSignal`（否则首个请求断连会连坐杀掉后续重试请求）。
7. **禁止在 React render 期或 UI 线程做副作用/写盘**：切勿在组件/Hook 渲染体内同步调用全局 store setter；Windows Tauri 窗口移动/缩放事件中切勿在 Win32 UI 线程高频同步写盘。
8. **跨端/跨 crate 改结构体必全量编译**：修改 `packages/protocol`、Rust `win-driver` 或 Android/TS 共享协议字段时，必须同步更新所有消费端（如 `osmat-runner`、Android Kotlin 与 Web 客户端）并验证编译。
9. **绝不回退已有保护或篡改回归断言**：修改已有测试前必须确认原断言保护的用户契约；严禁删除快速中断、底边内层滚动暂停、离线/不可用目标保留、同构深比较等既有回归保护。
10. **非幂等操作禁盲重试**：对未知执行结果的远端指令、MCP `tools/call` 或 Dovet 投递，必须先按 `clientCmdId` / `clientMessageId` 查单对账，严禁对 `400` 或不明结果盲目生成新 ID 重放。

---

## 5. 核心产品体验验收基准

- **远程会话连续性**：发完立即退出再返回，消息接续且仅显示一次；两条会话同时工作各自显示真实状态，不抢用户选中态，结束后立即清除工作态；手机切后台返回补齐中间输出并保住阅读位置；贴底自动跟随，上翻或在内层工具/代码块滚动时守住阅读行。
- **跨设备委派与多账号**：委派保持单调游标与完整 `commandId`，支持取消穿透；切账号/切工作区/登出时凭据互斥、彻底清缓存与待办，零跨账号串台。
- **Dovet 互传**：拖拽文件、剪贴板粘贴图片、短时间连点发送或断线重试，收件侧只出现一份；确认送达后再清草稿。

---

## 6. 测试策略与 PR 交付清单

- **按贡献度写测试**：每条新增测试必须明确对应一个真实用户行为、协议契约或回归故障；避免只用 `readFileSync` 匹配源码字面量的脆弱测试。
- **本地验证门禁（按改动范围执行，如实报告）**：
  - 通用必跑：`npm run verify`（含 `check:lines`、`check:versions`、`verify:agenthub-compat`、`typecheck`、`test`、`build`）；
  - 涉及样式/布局：`npm run smoke:viewport`（`1440x900` + `390x844` 浅/深色四场景，零横向溢出与遮挡）；
  - 涉及 Android：`apps/android-edge` 下 `./gradlew :app:testArm64DebugUnitTest --no-daemon`；
  - 涉及 Windows Rust：`apps/desktop-win` 下 `cargo test -p <变动 crate>`（注意同时检查依赖该 crate 的同 workspace crate）。
- **PR 描述要求（中文，务实可核验）**：写清（1）用户可见问题与基线复现；（2）最小改动方案与取舍/Non-goals；（3）实际执行的命令、环境与结果（明确区分已跑、未跑及阻塞原因，严禁虚报）；（4）风险点、回滚方式与对 `CHANGELOG.md` 的简短增量说明（不改不相关的历史条目）。
