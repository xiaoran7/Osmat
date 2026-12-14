# 10 — 设备实时硬件遥测与内置自建双路由远程桌面

- **作者**：Tanner · **关联实现**：`packages/protocol/src/device-telemetry.ts`、`apps/desktop-win/crates/win-driver/src/system_telemetry.rs`、`apps/web/src/components/RemoteDesktopStage.tsx`

---

## 1. 按需硬件遥测双源契约（零 `ready` 帧膨胀）

- **不污染 AgentHub `ready` 帧**：所有硬件指标均按需采样，避免 `ready` 帧高频重发或超限断连。
- **本机控制面（`GET /v1/desktop/system-status[?force=1]`）**：Windows 优先调用原生 `osmat-win-driver.exe system-status`（纯 Win32 API 实时采集 OS Build、CPU 利用率、物理内存、磁盘容量、电源与用户空闲态，并只读探测本机 OpenUU 安装态与 9 位设备码，绝不读取或外传 PIN）；非 Windows 或无驱动时回退 Node `os` + `statfsSync` 真实采样（零模拟数据）。
- **跨机 AgentHub 扩展（`GET /v3/remote/runners/:runner/system[?force=1]`）**：复用 `insights_command` `action: "system"` 返回同构 `DeviceSystemSnapshot`，旧版 Runner 返回 `unsupported_insights_action` 时诚实提示升级。

---

## 2. 同源按需加载 OpenUU 引擎与自建双路由安全围栏

- **零首屏开销、单窗口/整屏双模**：基于 [onekb/OpenUU](https://github.com/onekb/OpenUU) `v0.9.0`（MIT，见 `apps/web/public/vendor/openuu/UPSTREAM.md`）同源 WASM + WebCodecs 运行时，仅在打开远程桌面时懒加载（零跨源 `<iframe>`）；手机端默认启用 Snug 单窗口就地适配与触控 Dock（免虚拟显卡驱动），支持切换整屏 DXGI（H.265 不可用自动降级 H.264）及外部 `moonlight://`/`rdp://`/`rustdesk://` URI 逃生舱。
- **硬禁公共中继与公共 STUN（零公网泄漏）**：
  - 硬锁 `enable_public_fallback: false`，前后端统一拦截 `1kb.ren`、`iroh.network`、`iroh.link`、`iroh.computer`、`n0.computer` 等第三方公共中继，移除硬编码第三方公共 STUN（默认 `iceServers: []`，Tailnet/LAN 零外泄直连）；
  - 支持 `auto`（先探 Tailnet `/health`，不可达或握手失败自动回退公网 HTTPS/WSS 443）、`tailnet` 与 `public` 三态；公网路由强制 `https://`/`wss://`，PIN 仅用于内存握手并在建连后立即清空，断线/切窗自动回收 `AudioContext`、`WindowVideoDecoder` 与未释放键盘修饰键。
