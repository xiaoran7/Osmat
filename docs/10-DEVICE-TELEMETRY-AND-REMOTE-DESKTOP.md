# 10 — 设备实时硬件遥测与内置远程操控

- **作者**：Tanner · **关联实现**：`packages/protocol/src/device-telemetry.ts`、`apps/desktop-win/crates/win-driver/src/system_telemetry.rs`、`apps/web/src/components/RemoteDesktopStage.tsx`

---

## 1. 按需硬件遥测双源契约（零 `ready` 帧膨胀）

- **不污染 AgentHub `ready` 帧**：所有硬件指标均按需采样，避免 `ready` 帧高频重发或超限断连。
- **本机控制面（`GET /v1/desktop/system-status[?force=1]`）**：Windows 优先调用原生 `osmat-win-driver.exe system-status`（纯 Win32 API 实时采集 OS Build、CPU 利用率、物理内存、磁盘容量、电源与用户空闲态，并只读探测本机 OpenUU 安装态与 9 位设备码，绝不读取或外传 PIN）；非 Windows 或无驱动时回退 Node `os` + `statfsSync` 真实采样（零模拟数据）。
- **跨机 AgentHub 扩展（`GET /v3/remote/runners/:runner/system[?force=1]`）**：复用 `insights_command` `action: "system"` 返回同构 `DeviceSystemSnapshot`，旧版 Runner 返回 `unsupported_insights_action` 时诚实提示升级。

---

## 2. 零配置 Runner 隧道远程操控与远控端点校验

- **当前实现（Runner 隧道，无独立端口/设备码/PIN）**：`RemoteDesktopOverlayHost.tsx` 按需懒加载 `RemoteDesktopStage.tsx`，经 `remoteDesktopClient.ts` 复用已鉴权 `osmat-runner` 网关通道（`POST /v3/remote/runners/:id/desktop`）。画面优先由 `remoteDesktopStream.ts` 经 `GET /v3/remote/runners/:id/desktop/stream` 接收 H.264 推流并用 WebCodecs 解码，断线自动重连；runner 未声明 `desktop_stream` 或浏览器不支持时改用自适应 JPEG 增量帧（`lastHash` 跳过未变帧）。支持全屏与单窗口切换、鼠标/滚轮/键盘/中文 IME 输入、剪贴板读写、在工作站打开本地网页与移动端触控 Dock（`RemoteDesktopStageChrome.tsx`）。`useRemoteDesktopStore.ts` 仅维护当前打开的设备详情与远控浮层目标，不持久化第三方路由或 PIN。
- **后端只读探测与公共中继拦截**：未引用的 OpenUU 静态运行时（`apps/web/public/vendor/openuu/`）与中继模板（`deploy/openuu-relay/`）已移除。`system_telemetry.rs` 仍保留对 OpenUU 安装态/9 位设备码、`sunshine.exe` 与 `rdp_enabled` 的只读探测；`cross-device-bridge.ts`、`CrossDeviceUrlSanitizer.kt` 与 `osmat-runner/src/remote_control.rs` 校验远控端点时统一拦截 `1kb.ren`、`openuu.org`、`iroh.network`、`iroh.link`、`iroh.computer`、`n0.computer`、`stun.l.google.com` 与 `stun.cloudflare.com`（不含外部 `moonlight://` / `rdp://` / `rustdesk://` URI 拉起实现）。
