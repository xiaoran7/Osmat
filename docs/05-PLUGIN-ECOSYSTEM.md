# 05 — 解耦插件生态（Magpie / AgentHub / Dovet / Hermes）与 JSONC 容错配置

- **作者**：Tanner · **关联实现**：`packages/protocol/src/plugin.ts`、`packages/plugins/`、`apps/{server,android-edge,web}`

---

## 1. 插件矩阵与安全边界

| 插件标识 | 类别 | 核心交互协议 | 生产安全与隔离红线 |
| :--- | :--- | :--- | :--- |
| `magpie` | `gateway` | 云端 `:3425` HTTP / SSE / Streamable HTTP MCP（`/v1/models`、`/v1/magpie/*`） | **严格只读客户端**：显式硬拦截 `:3430` 控制面端口与 `3xx` 重定向；自动降级 `403 gateway_key_held`，跨源换址自动清空旧密钥 |
| `agenthub` | `workstation-fleet` | `@xiaoran7/agenthub-remote-core` Remote v3（`/v3/remote/*`）+ 内置 `osmat-runner` + `stdio` ACP | 代理转发前强制剥离本机 `osmat_token`，禁走公网明文 HTTP；桌面 Sidecar 探测 `:4200` 只读复用已有外部 Runner 绝不双开 |
| `dovet` | `artifact-bridge` | Dovet Relay Protocol v2（默认 `?room=osmat`、2 MiB 分片、协议上限 `256 MiB`；Node 代理上传 `/v1/plugins/dovet/upload` 上限 `64 MiB`，Android 回环上传上限 `32 MiB`） | 默认关闭零残留；公网强制 `https://`；出站硬拦 `.env`/`*.env`/私钥/NTFS ADS/软链越界与非成品校验杂项；入站工作区拉取强检 `realpath` 与 `.git`/`dataDir` 禁区 |
| `hermes-cloud` | `cloud-runtime` | 当前仅注册插件清单（`packages/plugins/src/hermes-plugin.ts`，默认 `endpoint: http://127.0.0.1:8095/v1`）与设置页/Android 独立可选 `ntfy` 推送 | 尚未在 `apps/` 接入独立的 `hermes-cloud` 运行时客户端或 `herald-push/v1` 协议；后续接入须维持云端提议待确认队列边界 |
| `mobile-edge` | `mobile-edge` | `127.0.0.1:4391` 回环服务（默认关闭常驻通知，可选前台保活）+ StrongBox/TEE 签名 | 默认 `armed = false`，收银台硬阻断，技能分享强制经 `SkillPiiScrubber` 脱敏 |
| `mcp-memory-artifacts` | `mcp-capability` | 插件清单声明（`hermes-plugin.ts`）；实际 MCP Streamable HTTP 经 Magpie 插件路由调用，本地定界记忆由 `DeclarativeMemoryStore` 管理 | 受 `Kibitzer` 纯陈述句门禁（`<= 200` 行上限、拦截第二人称与祈使句、人类 `AGENTS.md`/`CLAUDE.md` 硬只读）约束 |

---

## 2. 核心连接器要点

1. **Magpie 5 维自动分级与缓存亲和**：综合模型族代数、原生推理档位（`high`/`xhigh`）、上下文与输出上限、Token 定价梯度及用户 `tierOverrides` 计算 `tierScore (0–100)` 归入 `frontier / workhorse / fast_weak`；会话固定携带 `X-Magpie-Session`（可选 `X-Magpie-Account` 仅作用于 Osmat 直连轮次）；MCP `tools/call` 严格校验 `enabledMcpServers` 白名单与 `result.isError`。
2. **AgentHub 共享核心**。Web 和 Server 直接消费 `@xiaoran7/agenthub-remote-core`。客户端预热最近 3 个会话，按 `runnerId + hubSessionId` 隔离事件和游标。桌面端用本机目录打开已有的 Osmat 会话。共享 CLI 由同机 Runner 持有执行权，先读取本机快照，再后台校准网关历史。网关仍负责跨设备队列和同步。
   - `vendor/agenthub` 保存同一上游提交的 Rust Runner、Remote Core 工作区、契约和许可。Windows 构建使用 `cargo build --locked --no-default-features`，由 Osmat 托盘管理服务。Web 和 Server 通过 npm 工作区引用同一个核心。
   - 升级时从 [AgentHub](https://github.com/xiaoran7/agenthub) 更新对应目录，保留嵌入配置和输出合并逻辑，审核脱敏差异后运行 `npm run sync:agenthub -- <40 位上游提交哈希>`。`agenthub-compat.json` 记录上游版本及仓内源码 SHA-256。桌面构建还会校验放入资源目录的 Runner 与编译产物一致。
   - 联动升级时先部署取消图片张数限制的 AgentHub 网关，再升级 Runner 和客户端。旧网关会拒绝单条预览超过 6 张的事件。缩略图的字节预算独立于发送原图的字节预算。
3. **Dovet 一级互传工作台与按需工具**：开启后挂载 `Alt+3` `DovetStage`、输入框 `+` 收件箱直拉及 `dovet_deliver` / `dovet_inbox` / `dovet_pull` / `dovet_rooms` 四项工具；双端（Node `0600` 文件 + Android AES-256-GCM `SecureConfigStore`）采用流式有界传输防止大文件 OOM。

---

## 3. JSONC 无效叶节点剪枝器（Invalid-Leaf Pruner）

`parseAndPruneDiyJsonc` 支持带 `//`、`/* */` 注释与尾逗号的手写配置（未闭合块注释诚实报错、拒绝 `__proto__` 原型键）：逐叶独立校验枚举与数值区间，仅将非法叶节点回退至安全默认值并输出精确到字段路径的 `DiyConfigDiagnostic`，确保其余合法自定义项 100% 存活生效。
