# Osmat

[English](README.md) | 简体中文 | [下载安装](https://github.com/xiaoran7/Osmat/releases/latest)

![Osma — Osmat Mascot Icon](assets/brand/osma-icon.png)

**Osmat**（`dev.tanner.osmat`，专属形象 **Osma**）是面向 **Android + Windows + 自建 Web** 的高 DIY 自适应 Agent 工作台。项目由 **Tanner**（**Tangwg**）设计与维护，融合 `Pi` 极简主权与前缀缓存、`NousResearch/hermes-agent` 三层冻结提示词与定界记忆、`Oh My OpenAgent` 弱模型护栏与前沿 DAG 思想（SUL-1.0 净室重实现）、`RikkaApps/Shizuku` + 内置 `Termux` 端侧底座、`@xiaoran7/agenthub-remote-core` 跨机工作站生态，以及经 `osmat-runner` 隧道的远程操控。

- **最新发布版**：[GitHub Releases](https://github.com/xiaoran7/Osmat/releases) · **开源许可** MIT · **维护者** Tanner
- **架构总览**：[docs/00-INDEX.md](docs/00-INDEX.md) · **变更记录**：[CHANGELOG.md](CHANGELOG.md) · **真实待办**：[TODO.md](TODO.md)

### 会话和更新

- 同一 AgentHub 账号的桌面和手机可同步工作站会话的归档与恢复，包括已关联的桌面本机会话。离线修改在重连后补发。网关需提供 `/v3/remote/archives`，旧网关的归档标记存放在本机。独立设备上的本地对话正文留在原设备。
- 在"设置 → 对话与交互 → Osmat 上下文"可选择由模型决定压缩时机，或设置 65%、78%、90% 的阈值及最近保留的轮数。输入 `/compact 保留接口约定和测试结果` 可直接保存检查点。点击输入框的上下文用量环，可查看服务商上报的上次运行缓存命中率。
- Osmat 可把任务交给指定工作站，读取新增答复并接着提问。远程读回需要网关提供 `/v3/remote/sessions/:runner/:hub/replies`。

- 远程队列和跨设备设置需要支持相应接口的 AgentHub 网关（2.8.77）。排队成功后可以关闭客户端，工作站恢复在线并完成上一轮后会继续处理。队列按会话保存，最多 24 条、合计 16 MiB。遇到审批或发送失败时，请先处理对应消息。仅在本机运行的对话需要保持客户端运行。
- 在"设置 → 对话与交互 → 对话与发送"可开启远程文字草稿同步。默认仅保存在本机，未发送的附件不会上传。关闭同步不会删除已经保存到网关的文字。
- 拍照或选图按大小限制。本机每张最多 5 MiB，合计最多 20 MiB。工作站每个文件最多 6 MiB，编码后连同文字与指令合计最多 10 MiB。发送超过 16 张小图需要 AgentHub 网关和工作站 2.8.78 或更新版本。
- Android 悬浮窗点会话进入完整对话，返回任务列表或转到全屏。点麦克风会在前台听写。点对勾把文字写入草稿，点取消会丢弃本次听写。
- Android 简体中文使用 [Vosk](https://github.com/alphacep/vosk-api) 和 [vosk-model-small-cn-0.22](https://alphacephei.com/vosk/models)（Apache-2.0）离线识别普通话。首次使用会解压模型，音频仅在内存中处理。其他地区和语言依赖系统语音服务。首次构建时 Gradle 下载并校验模型，离线构建可提前将同名 ZIP 放到 Gradle 用户目录下的 `caches/osmat/`。
- 在"设置 → 桌面与关于"或"设备与关于"选择"检查更新"，默认读取同源 `/releases/osmat/latest.json`；构建前可通过 HTTPS 环境变量 `VITE_OSMAT_RELEASE_BASE` 指定独立更新目录（见 `apps/web/src/lib/clientRelease.ts`）。

---

## 架构拓扑

```
[UI 工作台 @osmat/web]   自建 Web (:5190) | Windows Tauri v2 无边框壳 (<60MB) | Android WebView 沉浸壳
          |               AgentHub 主舞台 (@xiaoran7/agenthub-remote-core) · Dovet 互传台 · Runner 隧道远程操控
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
4. **双端安全硬围栏与远程操控**：Android 端通过 `:4391` `OsmatKeepAliveService`（默认关闭常驻通知，可选前台保活）应对息屏冻结，内置 `37.83 MiB` Termux，绑定 StrongBox/TEE EC P-256 验签并由 `CashierHardFence` 硬阻断支付/密码页；Windows 端启用 `FloorJobCage` 零孤儿笼、禁控 `KeePassXC`/UAC/`SelfSet`，远程操控复用已鉴权 `osmat-runner` 隧道传输 H.264 推流（旧版 Runner 回退至 JPEG 增量帧；后端路由校验禁止公共中继与公共 STUN）。

---

## 快速起步（Quick Start）

环境要求：**Node.js 22.13+**、**npm 10+**（可选：Rust 稳定版与 MSVC 工具链构建 `apps/desktop-win`，JDK 21 + Android SDK 构建 `apps/android-edge`）。

公开版不预设托管服务地址。使用远程工作站或文件中转前，在设置中填写自己的 AgentHub 网关或 Dovet 中转地址。示例域名仅用于说明和测试。Android Termux 引导包和推送配置需单独准备。手动检查更新默认读取同源 `/releases/osmat/latest.json`。桌面与移动端可在构建前设置 `VITE_OSMAT_RELEASE_BASE`，指向自建的 HTTPS 更新目录，清单和安装包放在同一目录。

`mobile-bridge` 中的分享封装与迁移流程用于本地模拟。默认密钥仅在当前进程内有效，跨进程校验分享包需要显式传入同一密钥。封装内容可读，请勿用它传输机密或认证外部迁移包。

```bash
npm ci               # 按锁文件安装工作区依赖
npm run build        # 生成控制面和 Web 构建产物
npm run dev          # 启动 HTTP + SSE 控制面（默认 http://127.0.0.1:4390）
npm run dev:web      # 启动前端开发工作台（http://127.0.0.1:5190，代理 /v1 至 :4390）
npm run acp          # 启动标准 AgentHub Runner ACP stdio JSON-RPC 2.0 插件
```

开发提交前另运行 `npm run verify` 检查版本、源码锁、类型、测试和构建。

Windows 桌面版在仓库根目录运行 `npm --workspace @osmat/desktop-win run build:host`。构建会编译 Web、Hub、驱动和工作站 Runner，把 Node.js 及许可文件放在桌面程序旁。首次构建需要下载 Cargo 依赖，若 Node.js 安装目录缺少 LICENSE，还会获取相同版本的许可文件。运行 `apps/desktop-win/target/release/osmat-desktop.exe` 即可使用本机工作站。托盘模式也会运行 Hub，Runner 启动选项可在设置中调整。

Windows 工作站与 Web、Server 共用仓内的 [AgentHub 2.8.81 源码](vendor/agenthub)，上游为 [xiaoran7/agenthub](https://github.com/xiaoran7/agenthub)，遵循 [MIT 许可](vendor/agenthub/LICENSE)。[源码锁](agenthub-compat.json) 记录上游提交和集成后的内容摘要。

Windows 的内置 Runner 可为本机 Codex 会话加载桌面和隔离浏览器工具。在"设置 → 插件与工作站 → 本机执行器"点击"检测连接"，可查看本机组件和选中会话的工具状态。点击"为 CLI 启用"后，新开的普通 Codex CLI 也会加载这组工具。组件随 Windows 端升级，可在同一处修复或移除注册。手机接入该工作站后可让 Codex 调用 `control_status`。锁屏时隔离浏览器可继续工作，桌面操作需先解锁。浏览器由 [Microsoft Playwright](https://github.com/microsoft/playwright) 的 `playwright-core`（Apache-2.0）驱动本机 Chrome 或 Edge，每个控制进程使用独立的临时配置。

CLI 配置编辑使用 [toml_edit](https://github.com/toml-rs/toml)，组件安装使用 [tempfile](https://github.com/Stebalien/tempfile) 和 [semver](https://github.com/dtolnay/semver) 管理临时文件和版本。

常用校验命令与环境变量：

| 命令 / 环境变量 | 说明 |
| :--- | :--- |
| `npm run check:lines` | 校验全仓源码与文档单文件 `<= 800` 行，并对 CRLF 换行输出警告 |
| `npm run sync:agenthub -- <上游提交哈希>` | 审核并更新仓内上游源码后，刷新版本、SHA-256 和依赖锁，运行全量校验 |
| `npm --workspace @osmat/desktop-win run test:rust` | 测试桌面宿主、驱动和内置 Runner |
| `npm test` | 运行工作区测试和 Remote Core 契约测试 |
| `OSMAT_API_TOKEN` / `OSMAT_REQUIRE_AUTH=1` | 控制面常量时间 Bearer / `X-Osmat-Token` 访问令牌与强制鉴权开关（Docker 镜像默认开启） |
| `OSMAT_ALLOWED_HOSTS` | 允许跨域访问控制面的受控域名/主机白名单（逗号分隔） |
| `OSMAT_DATA_DIR` / `OSMAT_WORKSPACE_DIR` | 指定 SQLite/持久化状态目录（默认 `OSMAT_HOME` 或 `~/.Osmat`）与默认受控工作区目录（默认 `.osmat-workspace`） |
| `VITE_OSMAT_RELEASE_BASE` | 前端构建期独立更新目录（仅允许无凭据/查询串/片段的 `https://`，默认 `/releases/osmat/`；支持写入已 gitignore 的 `apps/web/.env.local` 或 Docker `--build-arg`） |
| `OSMAT_DOVET_CONFIG_PATH` / `DOVET_CONFIG_PATH` | Dovet 桌面端 `config.json` 只读自动发现路径（未设时回退 `~/.config/dovet/config.json` 或设置页手动配置） |

---

## Monorepo 包与目录结构

| 包名 / 目录 | 运行环境 | 核心职责 |
| :--- | :--- | :--- |
| `@osmat/protocol` (`packages/protocol`) | 同构 TS ESM | 零依赖契约：模型分级、Harness、会话树、移动提权、插件与硬件遥测类型 |
| `@osmat/harness` (`packages/harness`) | 同构 TS ESM | 模型自主执行、按需工具、记忆、会话检查点与可选 OMO 编排 |
| `@osmat/mobile-bridge` (`packages/mobile-bridge`) | 同构 TS ESM | Android `Tier 0..4` 选型、`[0, 1]` 快路径归纳、`SkillPiiScrubber` 与 Win32 门禁 |
| `@osmat/plugins` (`packages/plugins`) | 同构 TS ESM | 四协议流式客户端、Magpie 5 维分级与 `:3425` 只读客户端、Dovet Relay v2 与 JSONC 剪枝 |
| `@osmat/server` (`apps/server`) | Node.js 22+ | HTTP/SSE 控制面、SQLite WAL/FTS5、`quickjs-wasi` 沙箱、SSRF 防护、三插件代理与 ACP |
| `@osmat/web` (`apps/web`) | Web / WebView | React 19 工作台（默认纯色不透明画布 `solid`，可选亚克力/液态玻璃与壁纸）、AgentHub 主舞台、LaTeX 流式缓存与 Runner 隧道远控台 |
| `apps/desktop-win` | Windows x64 | Rust + Tauri v2 无边框托盘壳 `osmat-desktop`（按需释放 WebView2）与 `osmat-win-driver` |
| `apps/android-edge` | Android 8.0–17 | `dev.tanner.osmat`：`:4391` 回环 FGS、StrongBox P-256、Shizuku、`CashierHardFence` 与内置 Termux |
| `deploy/` | Docker | 非 root + `tini` 控制面镜像 `hub.Dockerfile` |

## Documentation

模块化技术规范、威胁模型与跨端深水区设计详见 **[docs/00-INDEX.md](docs/00-INDEX.md)**（`01` 至 `12` 分册）。

## 开源溯源与许可证

本项目基于 **MIT License** 开源（Author: **Tanner**）。致谢并遵循上游开源项目许可归属：`earendil-works/pi`（MIT）、`NousResearch/hermes-agent`（MIT）、`xiaoran7/agenthub` & `@xiaoran7/agenthub-remote-core`（MIT）、`ClawMobile`（MIT）、`RikkaApps/Shizuku-API`（Apache-2.0）与 `termux/termux-packages`；`Oh My OpenAgent`（SUL-1.0）仅参考公开架构思想，本仓代码与提示词均为独立净室实现。

界面图标使用 [Lucide React](https://github.com/lucide-icons/lucide)（ISC，含源自 Feather 的 MIT 图标）。
