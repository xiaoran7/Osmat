# Osmat

![Osma — Osmat Mascot Icon](assets/brand/osma-icon.png)

**Osmat**（`dev.tanner.osmat`，专属形象 **Osma**）是面向 **Android + Windows + 自建 Web** 的高 DIY 自适应 Agent 工作台。项目由 **Tanner**（**Tangwg**）设计与维护，融合 `Pi` 极简主权与前缀缓存、`NousResearch/hermes-agent` 三层冻结提示词与定界记忆、`Oh My OpenAgent` 弱模型护栏与前沿 DAG 思想（SUL-1.0 净室重实现）、`RikkaApps/Shizuku` + 内置 `Termux` 端侧底座，以及 `@xiaoran7/agenthub-remote-core` 跨机工作站生态与 `onekb/OpenUU` 自建双路由远程桌面。

- **当前版本** `v2.9.8` · **开源许可** MIT · **维护者** Tanner
- **架构总览**：[docs/00-INDEX.md](docs/00-INDEX.md) · **变更记录**：[CHANGELOG.md](CHANGELOG.md) · **真实待办**：[TODO.md](TODO.md)

### 会话和更新

- 同一 AgentHub 账号的桌面和手机可同步工作站会话的归档与恢复，包括已关联的桌面本机会话。离线修改在重连后补发。网关需提供 `/v3/remote/archives`，旧网关的归档标记存放在本机。独立设备上的本地对话正文留在原设备。
- 在"设置 → 对话与交互 → Osmat 上下文"可选择由模型决定压缩时机，或设置 65%、78%、90% 的阈值及最近保留的轮数。输入 `/compact 保留接口约定和测试结果` 可直接保存检查点。点击输入框的上下文用量环，可查看服务商上报的上次运行缓存命中率。
- Osmat 可把任务交给指定工作站，读取新增答复并接着提问。远程读回需要网关提供 `/v3/remote/sessions/:runner/:hub/replies`。

- 远程队列和会话偏好同步需要支持对应接口的 AgentHub 网关（2.8.77）。网关确认入队后可以关闭客户端，执行仍需要工作站在线。每个会话最多 24 条、合计 16 MiB。审批和失败会暂停后续任务。本机对话需要保持客户端运行。
- 远程文字草稿默认仅留在本机。在"设置 → 对话与交互 → 对话与发送"开启同步后，文字会保存到已连接的网关，未发送的附件不会上传。关闭同步不会删除已保存的文字。
- 本机图片每张最多 5 MiB，合计最多 20 MiB。工作站每个文件最多 6 MiB，编码后连同文字和指令合计最多 10 MiB。发送超过 16 张小图需要 AgentHub 网关和工作站 2.8.78 或更新版本。
- 在 Android 悬浮窗里点按会话就能查看完整对话，支持返回任务列表、全屏、图片预览和输入。点麦克风会打开同一会话全屏听写。
- Android 简体中文使用 [Vosk](https://github.com/alphacep/vosk-api) 和 [vosk-model-small-cn-0.22](https://alphacephei.com/vosk/models)（Apache-2.0）离线识别普通话。首次使用会解压模型，音频仅在内存中处理。其他地区和语言依赖系统语音服务。首次构建时 Gradle 下载并校验模型，离线构建可提前将同名 ZIP 放到 Gradle 用户目录下的 `caches/osmat/`。
- "检查更新"仅在手动点击时访问官网下载清单，不传递工作站凭据。自建版本如需使用独立下载站，请修改 `apps/web/src/lib/clientRelease.ts` 中的下载地址。

---

## 架构拓扑

```
[UI 工作台 @osmat/web]   自建 Web (:5190) | Windows Tauri v2 无边框壳 (<60MB) | Android WebView 沉浸壳
          |               AgentHub 主舞台 (@xiaoran7/agenthub-remote-core) · Dovet 互传台 · OpenUU 远程桌面
[同构核心 packages/*]    @osmat/protocol <- @osmat/harness | @osmat/mobile-bridge | @osmat/plugins (零 node:*/DOM)
          |
[原生宿主与边缘驱动]     @osmat/server (:4390, Node 22+ SQLite WAL/FTS5 + quickjs-wasi 64MiB + ACP stdio)
                         apps/android-edge (:4391 回环 FGS + StrongBox P-256 + Shizuku + CashierHardFence + 内置 Termux)
                         apps/desktop-win (Rust Win32 托盘按需释放 WebView2 + FloorJobCage 零孤儿笼 + 免抢焦点 UIA)
```

---

## 核心特性

1. **Osmat Agent** 默认由模型选择工作步骤和结束时机。桌面端先提供文件读写、编辑、命令、记忆、上下文与工具搜索，手机端另提供启动应用、读屏和操作。其他工具按需加载，可手动选择 OMO 护栏或 DAG 编排。详见[运行与上下文](docs/03-ADAPTIVE-HARNESS.md)。
2. **原生 SQLite WAL/FTS5 引擎与 `~/.Osmat` 主目录**：基于 `node:sqlite` 构建 WAL + CJK FTS5 检索、压缩检查点回滚与 Brotli/ETag/304 缓存；自动维护 `~/.Osmat/`（非密 `config.json`、`memory/{MEMORY,USER}.md`、`skills/`）。
3. **AgentHub 一等主舞台、Magpie 只读看板与 Dovet 互传**：消费 `@xiaoran7/agenthub-remote-core` SSOT 对接远端工作站（含 Windows 内置 Runner、已有外部实例复用、韧性 SSE、跨机审批与洞察）；内置只读 Magpie `:3425` 插件（硬禁 `:3430`）与可选 Dovet Relay v2 工作台。
4. **双端安全硬围栏与自建双路由远程桌面**：Android 端以 `:4391` `OsmatKeepAliveService` 破除息屏冻结，内置 `37.83 MB` Termux，绑定 StrongBox EC P-256 验签并由 `CashierHardFence` 硬阻断支付/密码页；Windows 端启用 `FloorJobCage` 零孤儿笼、禁控 `KeePassXC`/UAC/`SelfSet`，并按需懒加载 OpenUU 远程桌面（硬禁公共中继与公共 STUN，仅走 Tailnet/公网 443 自建双路由）。

---

## 快速起步（Quick Start）

环境要求：**Node.js 22.13+**、**npm 10+**（可选：Rust 稳定版与 MSVC 工具链构建 `apps/desktop-win`，JDK 21 + Android SDK 构建 `apps/android-edge`）。

公开版不预设托管服务地址。使用远程工作站或文件中转前，在设置中填写自己的 AgentHub 网关或 Dovet 中转地址。示例域名仅用于说明和测试。Android Termux 引导包和推送配置需单独准备。手动检查更新默认读取同源 `/releases/osmat/latest.json`。桌面与移动端可在构建前设置 `VITE_OSMAT_RELEASE_BASE`，指向自建的 HTTPS 更新目录，清单和安装包放在同一目录。

`mobile-bridge` 中的分享封装与迁移流程用于本地模拟。默认密钥仅在当前进程内有效，跨进程校验分享包需要显式传入同一密钥。封装内容可读，请勿用它传输机密或认证外部迁移包。

```bash
npm ci               # 按锁文件安装工作区依赖
npm run verify       # 检查版本、源码锁、类型、测试和构建
npm run dev          # 启动 HTTP + SSE 控制面（默认 http://127.0.0.1:4390）
npm run dev:web      # 启动前端开发工作台（http://127.0.0.1:5190，代理 /v1 至 :4390）
npm run acp          # 启动标准 AgentHub Runner ACP stdio JSON-RPC 2.0 插件
```

Windows 桌面版在仓库根目录运行 `npm --workspace @osmat/desktop-win run build:host`。构建会编译 Web、Hub、驱动和工作站 Runner，把 Node.js 及许可文件放在桌面程序旁。首次构建需要下载 Cargo 依赖，若 Node.js 安装目录缺少 LICENSE，还会获取相同版本的许可文件。运行 `apps/desktop-win/target/release/osmat-desktop.exe` 即可使用本机工作站。托盘模式也会运行 Hub，Runner 启动选项可在设置中调整。

Windows 工作站与 Web、Server 共用仓内的 [AgentHub 2.8.79 源码](vendor/agenthub)，上游为 [xiaoran7/agenthub](https://github.com/xiaoran7/agenthub)，遵循 [MIT 许可](vendor/agenthub/LICENSE)。[源码锁](agenthub-compat.json) 记录上游提交和集成后的内容摘要。

常用校验命令与环境变量：

| 命令 / 环境变量 | 说明 |
| :--- | :--- |
| `npm run check:lines` | 校验全仓源码与文档单文件 `<= 800` 行及纯 LF 换行 |
| `npm run sync:agenthub -- <上游提交哈希>` | 审核并更新仓内上游源码后，刷新版本、SHA-256 和依赖锁，运行全量校验 |
| `npm --workspace @osmat/desktop-win run test:rust` | 测试桌面宿主、驱动和内置 Runner |
| `npm test` | 运行工作区测试和 Remote Core 契约测试 |
| `OSMAT_API_TOKEN` / `OSMAT_REQUIRE_AUTH=1` | 控制面常量时间 Bearer / `X-Osmat-Token` 访问令牌与强制鉴权开关（Docker 镜像默认开启） |
| `OSMAT_ALLOWED_HOSTS` | 允许跨域访问控制面的受控域名/主机白名单（逗号分隔） |
| `OSMAT_DATA_DIR` / `OSMAT_WORKSPACE_DIR` | 指定 SQLite/持久化状态目录（默认 `.osmat-data`）与默认受控工作区目录（默认 `.osmat-workspace`） |

---

## Monorepo 包与目录结构

| 包名 / 目录 | 运行环境 | 核心职责 |
| :--- | :--- | :--- |
| `@osmat/protocol` (`packages/protocol`) | 同构 TS ESM | 零依赖契约：模型分级、Harness、会话树、移动提权、插件与硬件遥测类型 |
| `@osmat/harness` (`packages/harness`) | 同构 TS ESM | 模型自主执行、按需工具、记忆、会话检查点与可选 OMO 编排 |
| `@osmat/mobile-bridge` (`packages/mobile-bridge`) | 同构 TS ESM | Android `Tier 0..4` 选型、`[0, 1]` 快路径归纳、`SkillPiiScrubber` 与 Win32 门禁 |
| `@osmat/plugins` (`packages/plugins`) | 同构 TS ESM | 四协议流式客户端、Magpie 5 维分级与 `:3425` 只读客户端、Dovet Relay v2 与 JSONC 剪枝 |
| `@osmat/server` (`apps/server`) | Node.js 22+ | HTTP/SSE 控制面、SQLite WAL/FTS5、`quickjs-wasi` 沙箱、SSRF 防护、三插件代理与 ACP |
| `@osmat/web` (`apps/web`) | Web / WebView | React 19 "桂花之色"亚克力工作台、AgentHub 主舞台、LaTeX 流式缓存与 OpenUU 远控台 |
| `apps/desktop-win` | Windows x64 | Rust + Tauri v2 无边框托盘壳 `osmat-desktop`（按需释放 WebView2）与 `osmat-win-driver` |
| `apps/android-edge` | Android 8.0–17 | `dev.tanner.osmat`：`:4391` 回环 FGS、StrongBox P-256、Shizuku、`CashierHardFence` 与内置 Termux |
| `deploy/` | Docker | 非 root + `tini` 控制面镜像 `hub.Dockerfile` 与自建 OpenUU 信令/中继模板 `openuu-relay/` |

## Documentation

模块化技术规范、威胁模型与跨端深水区设计详见 **[docs/00-INDEX.md](docs/00-INDEX.md)**（`01` 至 `10` 分册）与自建远控中继指南 **[deploy/openuu-relay/README.md](deploy/openuu-relay/README.md)**。

## 开源溯源与许可证

本项目基于 **MIT License** 开源（Author: **Tanner**）。致谢并遵循上游开源项目许可归属：`earendil-works/pi`（MIT）、`NousResearch/hermes-agent`（MIT）、`xiaoran7/agenthub` & `@xiaoran7/agenthub-remote-core`（MIT）、`ClawMobile`（MIT）、`RikkaApps/Shizuku-API`（Apache-2.0）、`termux/termux-packages` 及 `onekb/OpenUU v0.9.0`（MIT，见 [UPSTREAM.md](apps/web/public/vendor/openuu/UPSTREAM.md)）；`Oh My OpenAgent`（SUL-1.0）仅参考公开架构思想，本仓代码与提示词均为独立净室实现。

界面图标使用 [Lucide React](https://github.com/lucide-icons/lucide)（ISC，含源自 Feather 的 MIT 图标）。
