# 08 — Windows 免抢焦点桌面引擎、`FloorJobCage` 零孤儿笼与旁路记忆门禁

- **作者**：Tanner · **关联实现**：`apps/desktop-win/`、`packages/mobile-bridge/src/windows-guard.ts`、`packages/plugins/src/memory-kibitzer.ts`

---

## 1. Windows 免抢焦点三级投递路由与 11 级安全门禁

Windows 交互桌面（`WinSta0\Default`）共享单一硬件光标与 Raw Input Thread (RIT) 队列。`osmat-win-driver` 启动即锁定 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2` 统一物理像素坐标，并前置校验目标 `TokenIntegrityLevel`（拦截高完整性 UIPI 静默丢包）：

1. **L0 — CDP 结构化控制（浏览器/Electron，零焦点干扰）**：通过调试端口提取可见交互 DOM 选择器与 `bbox`。
2. **L1 — Win32 UI Automation + `PrintWindow`（原生应用，零焦点干扰）**：使用多线程 COM 遍历 `IUIAutomation` 树（瞬态消失子节点 `UIA_E_ELEMENTNOTAVAILABLE` 局部跳过不崩整窗，外部 STA 线程不残留线程级缓存 COM 指针），配合 `PrintWindow(PW_RENDERFULLCONTENT)` 后台抓图（上限 `256 MiB` 并自动 LRU 清理 `captures/`）。
3. **L2 — 两跳投递屏障 `SendInput`**：对 Chromium/WinUI 3/WPF/Windows Terminal 等吞后台点击窗口及所有 `Ctrl/Alt/Shift/Win` 组合键，禁止后台 `PostMessageW`（防修饰键丢失退化为裸字符）；瞬时前台投递须经 RIT 路由确认与 `1x1` `InvalidateRect` + `GetUpdateRect == 0` 排空确认后才归还焦点。

### 桌面硬禁控红线（Fail-Closed）
- **凭据库与系统安全界面黑名单**：Rust 驱动 `PROTECTED_VAULT_BLACKLIST`（`safety_gate.rs`）硬阻断 `keepassxc.exe`、`keepass.exe`、`1password.exe`、`bitwarden.exe`、`enpass.exe`、`dashlane.exe`、`nordpass.exe`、`protonpass.exe`、`roboform.exe`、`keeper.exe`、`consent.exe` (UAC)、`credentialuibroker.exe`、`smartscreen.exe`、`logonui.exe`、`bioiso.exe`、`ngciso.exe`、`pinentry*.exe`、`git-credential-manager.exe`、`ssh-askpass.exe`、`msmpeng.exe`、`securityhealthui.exe`、`securityhealthsystray.exe`（TS 策略层 `windows-guard.ts` 另包含 `lsass.exe` 等系统敏感项）；无条件禁止 `read_password` 读取密码明文，UIA 检视自动将 `isPassword` 控件脱敏为 `[REDACTED_PASSWORD_FIELD]`，截图输出路径全父链禁 NTFS 重解析点（Junction/Symlink）。
- **动态 `SelfSet` 防自控注入**：通过 `Toolhelp32` 进程树快照（结合 `OSMAT_HOST_PID` 穿透 `cmd.exe` 包装层）将 Osmat 自身、子进程及关联终端纳入禁控集，阻断屏幕 Prompt Injection 自点击审批或自敲终端。

---

## 2. `FloorJobCage` 零孤儿进程内核笼

所有派生的本地服务（内嵌 `node.exe`、`osmat-runner.exe`）与外部命令统一绑定无 `BREAKAWAY_OK` 的 Win32 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 作业对象并强制 `CREATE_NO_WINDOW` / `windowsHide: true`（启动即在锁内纳管，关闭句柄后同步等待内核 APC 整树回收），死守 `15.3G RAM` 零进程泄漏。

### 最小化、关窗与后台内存

- 最小化时隐藏 WebView2 控制器，并在支持 `ICoreWebView2_19` 的运行时请求低内存目标；还原时重新显示并恢复正常目标。不挂起脚本。关窗到托盘仍先刷新状态再销毁窗口，保留 Hub、Runner 和正在执行的任务。
- 仅桌面宿主启动的 Node Hub 使用 `--max-semi-space-size=2 --heap-growing-percent=10`，限制新生代半空间和堆增长幅度，不为整进程关闭速度优化。评估时分开记录单次读取、并发读取与关窗后的私有内存。Windows `stage:runner` 需要 Windows SDK 的 `mt.exe`，在计算 SHA-256 前合并上游应用清单与 `runner-heap.manifest`。
- Runner 全量扫描复用只读索引，线程页压缩后缓存，目录宿主空闲 20 秒后释放派生表；下次发现需要重新读取。验证时对同一工作区的 `/api/discover` 比较候选数量、顺序和内容，不能只测空目录或缓存命中。
- Git 差异只需要工作站授权目录。注册表未命中时先核对真实路径和受保护目录，再从会话快照读取工作区标签，不触发 `/api/discover` 或 `/api/models`。评估内存时分开测这个路径和真正的全量发现。普通目录与会话读取只共享同账号、同 Runner 身份和同代的在途请求，不能复用到实时接管。
- WebView2 从本地资源按操作加载次级面板，不在空闲时批量预热。若开窗时 Hub 尚未就绪，独立模式只为记忆和技能加载对应子模块。本机预览先显示轻量快照，延后 100 毫秒补 `/hello`，正式快照先到则取消这次补读。慢网下仍可读本机目录；切换连接或卸载后不再补读。开窗占用需合计 GPU、渲染器及其他 WebView2 子进程，避免只看宿主或 JS 堆。
- `--self-test-out` 的 `postReleaseTrayPrivateMb` 是宿主自己的私有内存（MiB），`remainingWebviewChildrenAfterClose` 只计 WebView2 后代进程。验收整机时按宿主 PID 递归采样子进程，分别记录开窗、最小化、还原、关窗后 5 秒及 65 秒的 Private Bytes 和工作集，核对后台服务响应与重开。工作集包含共享页；下降不能等同于释放私有提交量。

---

## 3. `Kibitzer` 只读旁路记忆与定界存储门禁

- **会话期前缀冻结**：`DeclarativeMemoryStore` 限定 `MEMORY.md <= 2,200` 字符、`USER.md <= 1,375` 字符（自动脱敏密钥并安全处理 `$` 替换字面量），会话中途写入不改写当轮根 System Prompt，待压缩边界统一刷新。
- **纯陈述句与行数门禁（`evaluateKibitzerMemoryNudge`）**：校验 `injectedLinesCount <= 200 && nudgeOwnLines <= 200` 上限，拦截第二人称（`you/your/yours/请你/你必须`）与祈使命令词（`must/always/never/do not/必须/严禁`），并对人类规则文件（`AGENTS.md` / `CLAUDE.md`）实施物理硬只读。
