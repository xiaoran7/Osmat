# 自建 OpenUU 双路由中继节点部署指南（Tailnet + 公网 443）

本目录提供与 Osmat 内置远程桌面配套的自建信令（`openuu-coord`）与加密中继（`iroh-relay`，锁定 `n0computer/iroh-relay:v1.6.0`）Compose 模板，基于 [onekb/OpenUU](https://github.com/onekb/OpenUU)（MIT），硬禁第三方公共中继与公共 STUN 兜底。

## 1. 双路由拓扑配置

1. **Tailnet 直连路由（低延迟优先）**：
   - 将 `.env` 中 `TAILNET_BIND_IP` 设为宿主机 Tailnet 接口地址；若 Osmat Web Hub 通过 HTTPS 访问，建议通过 Tailscale Serve 暴露 HTTPS 端口以避免浏览器 Mixed Content 拦截：
     - Tailnet 信令：`https://<your-node>.<tailnet>.ts.net:8787`
     - Tailnet 中继：`https://<your-node>.<tailnet>.ts.net:3340`
2. **公网 HTTPS 443 兜底路由**：
   - 在反向代理配置支持 WebSocket `Upgrade` 与速率限制的 443 站点：
     - `https://coord.example.com` -> `http://127.0.0.1:18787`
     - `https://relay.example.com` -> `http://127.0.0.1:13340`
   - `7842/udp`（QUIC 地址发现）默认仅绑定 `TAILNET_BIND_IP`；如需公网辅助打洞可显式配置 `QUIC_BIND_IP=0.0.0.0` 并配合防火墙限流。切勿将高带宽视频中继流量经由低月流量配额的中转节点转发。
   - Osmat 设为 `"自动（Tailnet 优先）"` 时先探测 Tailnet `/health`（1.8s 超时），不可达或握手失败时自动回退公网 443 WSS。

## 2. Windows 被控端接入

1. 在被控端 Windows 安装官方 [OpenUU v0.9.0+](https://github.com/onekb/OpenUU/releases/latest)，在 `"网络与日志"` 中填入与控制端一致的自建 `Coord URL` 与 `Relay URL`。
2. 本机 `osmat-win-driver` 仅只读探测 OpenUU 安装态与 9 位设备码（绝不读取或传输访问密码 PIN），在设备详情页一键填入探测值即可绑定。
