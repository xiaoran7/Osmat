# 02 — 第一性原理技术栈推导与三层同构架构

- **作者**：Tanner · **关联工作区**：`packages/*`、`apps/{server,web,desktop-win,android-edge}`

---

## 1. 四项刚性工程约束与跨端选型对比

1. **C1 自建 Web 一等公民**：现代浏览器打开即用，原生 DOM 无损检索、零编译实时调整 JSONC 策略与亚克力/桂花主题。
2. **C2 Windows 严苛内存预算（`< 60MB`）**：拒绝 Electron 动辄 `400MB–900MB` 的提交内存，守护 `15.3G RAM` 主力机流畅度。
3. **C3 手机离线直连与自建中心同构**：`phone-direct-api` 与 `cloud-hub` 共享同一套协议契约与自适应调度思想，消除多端重复 UI 债务。
4. **C4 原生硬件与系统隔离**：Android Shizuku/StrongBox/内置 Termux 与 Windows UIA/FloorJob 均由极薄原生 Kotlin/Rust 层承载。

| 评估维度 | KMP + Compose Web | Flutter | React Native | Electron + React | **Osmat 三层同构栈** |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **自建 Web 体验** | Canvas 自绘，包重 | CanvasKit 非原生 DOM | Web 桌面多栏笨重 | Web 佳，桌面壳重 | **原生 DOM + CSS `light-dark()`，首屏极轻** |
| **Windows 内存** | JVM `220–450MB` | `100–180MB` | 插件兼容链长 | `400–900MB+`（出局） | **Tauri v2 按需释放 WebView2，托盘 `< 25MB` / 窗口 `< 60MB`** |
| **同构 Agent 核心** | Node 生态割裂 | Dart 与 MCP 割裂 | Metro ESM 约束多 | Node 易渗入前端 | **零耦合 TS ESM 核心，Web/Node 字节级同构** |
| **原生边缘驱动** | Android 强 | 桥接胶水繁重 | JSI 胶水繁重 | 不支持 Android | **Kotlin FGS 回环边缘端 + Rust Win32 驱动** |

---

## 2. 三层同构拓扑

```
[Layer 1: UI 工作台 @osmat/web]  自建 Web 站点 | Windows Tauri v2 无边框壳 | Android WebView 沉浸壳
                 |  HTTP / SSE（远程操控经 Runner 隧道 JPEG 增量流）
[Layer 2: 纯同构核心 packages/*]  protocol (零依赖契约) <- harness | mobile-bridge | plugins (*Operations + WireStreamFn)
                 |
[Layer 3: 原生边缘驱动 apps/*]    @osmat/server (Node 22+ SQLite WAL/FTS5 :4390)
                                 osmat-android-edge (Kotlin 127.0.0.1:4391 FGS + StrongBox + Shizuku + 内置 Termux)
                                 osmat-desktop / win-driver (Rust Win32 托盘 + FloorJobCage + 免抢焦点 UIA)
```

- **Layer 1（`@osmat/web`）**：React 19 + TypeScript 5.7 + Vite 6，默认纯色不透明画布（`surfaceStyle: 'solid'`、`background.mode: 'none'`、桂花主题色 `accent: 'osmanthus'`，可选亚克力/液态玻璃与壁纸；WCAG AA `>= 4.5:1`），`useSyncExternalStore` 流式隔离，按需懒加载 KaTeX 与 `RemoteDesktopStage`。
- **Layer 2（`packages/*`）**：严禁引用 `node:*` 或 `window`/`document`，网络仅依赖标准 `fetch` / `ReadableStream` / `AbortSignal`。
- **Layer 3（原生宿主）**：Android 端由 `OsmatKeepAliveService`（默认关闭常驻通知 `DEFAULT_PERSISTENT_KEEPALIVE = false`，可选前台保活）应对 WebView 息屏冻结；Windows 端关闭主窗口即彻底销毁释放 `msedgewebview2.exe` 子进程，外部命令统一套入 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 内核作业笼。
