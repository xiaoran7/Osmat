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

---

## 3. `Kibitzer` 只读旁路记忆与定界存储门禁

- **会话期前缀冻结**：`DeclarativeMemoryStore` 限定 `MEMORY.md <= 2,200` 字符、`USER.md <= 1,375` 字符（自动脱敏密钥并安全处理 `$` 替换字面量），会话中途写入不改写当轮根 System Prompt，待压缩边界统一刷新。
- **纯陈述句与行数门禁（`evaluateKibitzerMemoryNudge`）**：校验 `injectedLinesCount <= 200 && nudgeOwnLines <= 200` 上限，拦截第二人称（`you/your/yours/请你/你必须`）与祈使命令词（`must/always/never/do not/必须/严禁`），并对人类规则文件（`AGENTS.md` / `CLAUDE.md`）实施物理硬只读。
