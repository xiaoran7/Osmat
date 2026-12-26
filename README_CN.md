<p align="center">
  <img src="assets/brand/osma-icon.png" width="100" height="100" alt="Osma">
</p>
<h1 align="center">Osmat</h1>
<p align="center">
  <strong>在手机和电脑上运行 AI Agent</strong><br>
  用自己的模型处理本机文件，也能从手机接着做电脑上的编程任务。
</p>
<p align="center">
  <a href="https://github.com/xiaoran7/Osmat/releases/latest"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/xiaoran7/Osmat?label=Download&amp;color=e7ae5b&amp;labelColor=252430"></a>
  <a href="https://github.com/xiaoran7/Osmat/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/xiaoran7/Osmat/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-a9cdb9?labelColor=252430"></a>
</p>
<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b> · <a href="https://github.com/xiaoran7/Osmat/releases/latest">下载</a> · <a href="#快速上手">快速上手</a> · <a href="docs/00-INDEX.md">文档</a> · <a href="#参与贡献">参与贡献</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/osmat-desktop-dark.webp">
    <img src="docs/images/osmat-desktop.webp" width="76%" alt="Osmat 桌面工作台">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/osmat-mobile-dark.webp">
    <img src="docs/images/osmat-mobile.webp" width="22%" alt="Osmat 手机工作台">
  </picture>
</p>

## 快速上手

| 平台 | 选择安装包 | 第一步 |
| --- | --- | --- |
| Android 8 及以上 | [手机选 ARM64 APK](https://github.com/xiaoran7/Osmat/releases/latest)，兼容的模拟器选 x86_64 APK | [配置模型和设备权限](docs/android.md) |
| Windows 10 / 11 | [Windows x64 ZIP](https://github.com/xiaoran7/Osmat/releases/latest) | 完整解压后启动桌面应用，包内已带本地 Hub 和工作站执行器 |
| 自建 Web | [从源码运行](#从源码运行) | 启动 Hub，在浏览器里打开工作台 |

**先在本机试一次。** 打开"设置 → 连接与模型"，填入模型服务地址和 API 密钥。新建 Osmat 会话，选好模型和项目目录，试试这句话。

> 读一下 README 和项目脚本，告诉我怎么跑测试。先列出命令，等我确认后再执行。

**出门后用手机接着做。** 将 Windows 内置执行器和手机连到同一个 [AgentHub](https://github.com/xiaoran7/agenthub) 网关。在手机上选中在线的工作站，打开已有的 Codex 或 Claude Code 会话，就能追问、看输出、处理审批。命令在工作站上执行。

## 任务在哪里运行？

- **Android** 可以直接用手机里的文件和 Termux 终端。需要操作其他应用时，按需授权 Shizuku。遇到支付或密码输入页面，操作交还给你。[设备权限](docs/04-MOBILE-PRIVILEGE-TIERS.md)
- **Windows** 可以读项目、改文件、执行命令。长对话里输入 `/compact 保留接口约定和测试结果`，下次接着检查。[工具与上下文](docs/03-ADAPTIVE-HARNESS.md)
- **自建 Web** 由 Hub 将会话存入 SQLite，浏览器实时显示回复。开放网络访问前请先配置鉴权。[部署文件](deploy/)

本机会话保存在执行任务的设备上。推理时，Osmat 会把必要的上下文发送给你选择的模型服务。远程文字草稿同步默认关闭。

<details>
<summary><strong>跨设备归档、排队、附件、语音和更新</strong></summary>

- 同一 AgentHub 账号的桌面和手机可同步工作站会话的归档与恢复，包括已关联的桌面本机会话。离线修改在重连后补发。网关需提供 `/v3/remote/archives`，旧网关的归档标记存放在本机。独立设备上的本地对话正文留在原设备。
- 在"设置 → 对话与交互 → Osmat 上下文"可选择由模型决定压缩时机，或设置 65%、78%、90% 的阈值及最近保留的轮数。输入 `/compact 保留接口约定和测试结果` 可直接保存检查点。点击输入框的上下文用量环，可查看服务商上报的上次运行缓存命中率。
- Osmat 可把任务交给指定工作站，读取新增答复并接着提问。远程读回需要网关提供 `/v3/remote/sessions/:runner/:hub/replies`。
- 远程队列和跨设备设置需要支持相应接口的 AgentHub 网关（2.8.77）。排队成功后可以关闭客户端，工作站恢复在线并完成上一轮后会继续处理。队列按会话保存，最多 24 条、合计 16 MiB。遇到审批或发送失败时，请先处理对应消息。仅在本机运行的对话需要保持客户端运行。
- 在"设置 → 对话与交互 → 对话与发送"可开启远程文字草稿同步。默认仅保存在本机，未发送的附件不会上传。关闭同步不会删除已经保存到网关的文字。
- 拍照或选图按大小限制。本机每张最多 5 MiB，合计最多 20 MiB。工作站每个文件最多 6 MiB，编码后连同文字与指令合计最多 10 MiB。发送超过 16 张小图需要 AgentHub 网关和工作站 2.8.78 或更新版本。
- Android 悬浮窗点会话进入完整对话，返回任务列表或转到全屏。点麦克风会在前台听写。点对勾把文字写入草稿，点取消会丢弃本次听写。
- Android 简体中文使用 [Vosk](https://github.com/alphacep/vosk-api) 和 [vosk-model-small-cn-0.22](https://alphacephei.com/vosk/models)（Apache-2.0）离线识别普通话。首次使用会解压模型，音频仅在内存中处理。其他地区和语言依赖系统语音服务。首次构建时 Gradle 下载并校验模型，离线构建可提前将同名 ZIP 放到 Gradle 用户目录下的 `caches/osmat/`。
- 在"设置 → 桌面与关于"或"设备与关于"选择"检查更新"，默认读取同源 `/releases/osmat/latest.json`；构建前可通过 HTTPS 环境变量 `VITE_OSMAT_RELEASE_BASE` 指定独立更新目录（见 `apps/web/src/lib/clientRelease.ts`）。

</details>

## 从源码运行

需要 Node.js 22.13+ 和 npm 10+。在仓库根目录启动 Hub。

```bash
npm ci
npm run build
npm run dev
```

另开一个终端执行 `npm run dev:web`，打开 Vite 输出的地址。Hub 默认监听 `127.0.0.1:4390`。需要 ACP 接入时，用 `npm run acp` 启动 stdio 服务。

<a id="快速起步quick-start"></a>
<details>
<summary><strong>Windows 与 Android 构建、工作站配置和环境变量</strong></summary>

环境要求：**Node.js 22.13+**、**npm 10+**（可选：Rust 稳定版与 MSVC 工具链构建 `apps/desktop-win`，JDK 21 + Android SDK 构建 `apps/android-edge`）。

公开版不预设托管服务地址。使用远程工作站或文件中转前，在设置中填写自己的 AgentHub 网关或 Dovet 中转地址。示例域名仅用于说明和测试。Android Termux 引导包和推送配置需单独准备。手动检查更新默认读取同源 `/releases/osmat/latest.json`。桌面与移动端可在构建前设置 `VITE_OSMAT_RELEASE_BASE`，指向自建的 HTTPS 更新目录，清单和安装包放在同一目录。

`mobile-bridge` 中的分享封装与迁移流程用于本地模拟。默认密钥仅在当前进程内有效，跨进程校验分享包需要显式传入同一密钥。封装内容可读，请勿用它传输机密或认证外部迁移包。

Windows 桌面版在仓库根目录运行 `npm --workspace @osmat/desktop-win run build:host`。构建会编译 Web、Hub、驱动和工作站 Runner，把 Node.js 及许可文件放在桌面程序旁。首次构建需要下载 Cargo 依赖，若 Node.js 安装目录缺少 LICENSE，还会获取相同版本的许可文件。运行 `apps/desktop-win/target/release/osmat-desktop.exe` 即可使用本机工作站。托盘模式也会运行 Hub，Runner 启动选项可在设置中调整。

Windows 工作站与 Web、Server 共用仓内的 [AgentHub 2.8.81 源码](vendor/agenthub)，上游为 [xiaoran7/agenthub](https://github.com/xiaoran7/agenthub)，遵循 [MIT 许可](vendor/agenthub/LICENSE)。[源码锁](agenthub-compat.json) 记录上游提交和集成后的内容摘要。

Windows 的内置 Runner 可为本机 Codex 会话加载桌面和隔离浏览器工具。在"设置 → 插件与工作站 → 本机执行器"点击"检测连接"，可查看本机组件和选中会话的工具状态。点击"为 CLI 启用"后，新开的普通 Codex CLI 也会加载这组工具。组件随 Windows 端升级，可在同一处修复或移除注册。手机接入该工作站后可让 Codex 调用 `control_status`。锁屏时隔离浏览器可继续工作，桌面操作需先解锁。浏览器由 [Microsoft Playwright](https://github.com/microsoft/playwright) 的 `playwright-core`（Apache-2.0）驱动本机 Chrome 或 Edge，每个控制进程使用独立的临时配置。

CLI 配置编辑使用 [toml_edit](https://github.com/toml-rs/toml)，组件安装使用 [tempfile](https://github.com/Stebalien/tempfile) 和 [semver](https://github.com/dtolnay/semver) 管理临时文件和版本。

常用校验命令与环境变量：

| 命令 / 环境变量 | 说明 |
| :

</details>

<details>
<summary><strong>工作台架构与仓库目录</strong></summary>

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

</details>

[架构文档](docs/00-INDEX.md) · [变更记录](CHANGELOG.md) · [已知限制与待办](TODO.md)

## 参与贡献

[反馈故障](https://github.com/xiaoran7/Osmat/issues/new?template=bug_report.yml) · [建议功能](https://github.com/xiaoran7/Osmat/issues/new?template=feature_request.yml) · [纠正文档](https://github.com/xiaoran7/Osmat/issues/new?template=documentation.yml)

中英文均可。提交 PR 时请写明改动前后的操作结果，更新变更记录并运行 `npm run verify`。附上复验步骤和实际测试环境，上传截图或日志前请遮挡私人信息。[PR 模板](.github/pull_request_template.md)

## 开源溯源与许可证

本项目基于 **MIT License** 开源（Author: **Tanner**）。致谢并遵循上游开源项目许可归属：`earendil-works/pi`（MIT）、`NousResearch/hermes-agent`（MIT）、`xiaoran7/agenthub` & `@xiaoran7/agenthub-remote-core`（MIT）、`ClawMobile`（MIT）、`RikkaApps/Shizuku-API`（Apache-2.0）与 `termux/termux-packages`；`Oh My OpenAgent`（SUL-1.0）仅参考公开架构思想，本仓代码与提示词均为独立净室实现。

界面图标使用 [Lucide React](https://github.com/lucide-icons/lucide)（ISC，含源自 Feather 的 MIT 图标）。
