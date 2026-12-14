# 05 — 解耦插件生态（Magpie / AgentHub / Dovet / Hermes）与 JSONC 容错配置

- **作者**：Tanner · **关联实现**：`packages/protocol/src/plugin.ts`、`packages/plugins/`、`apps/{server,android-edge,web}`

---

## 1. 插件矩阵与安全边界

| 插件标识 | 类别 | 核心交互协议 | 生产安全与隔离红线 |
| :--- | :--- | :--- | :--- |
| `magpie` | `gateway` | 云端 `:3425` HTTP / SSE / Streamable HTTP MCP（`/v1/models`、`/v1/magpie/*`） | **严格只读客户端**：显式硬拦截 `:3430` 控制面端口与 `3xx` 重定向；自动降级 `403 gateway_key_held`，跨源换址自动清空旧密钥 |
| `agenthub` | `workstation-fleet` | `@xiaoran7/agenthub-remote-core` Remote v3（`/v3/remote/*`）+ 官方 `agenthub-runner` Sidecar + `stdio` ACP | 代理转发前强制剥离本机 `osmat_token`，禁走公网明文 HTTP；桌面 Sidecar 探测 `:4200` 只读复用已有外部 Runner 绝不双开 |
| `dovet` | `artifact-bridge` | Dovet Relay Protocol v2（`?room=osmat`、2 MiB 分片 `<= 256 MB`、SSE `/push`、REST `/messages` & `/channels`） | 默认关闭零残留；公网强制 `https://`；出站硬拦 `.env`/`*.env`/私钥/NTFS ADS/软链越界与非成品校验杂项；入站工作区拉取强检 `realpath` 与 `.git`/`dataDir` 禁区 |
| `hermes-cloud` | `cloud-runtime` | HTTPS + `herald-push/v1` 免 GMS `ntfy` 唤醒 | 云端日程与通知分诊提议仅入待确认队列，未经本地人类确认绝不落盘 |
| `mobile-edge` | `mobile-edge` | `127.0.0.1:4391` 回环 FGS + StrongBox 签名 | 默认 `armed = false`，收银台硬阻断，技能分享强制经 `SkillPiiScrubber` 脱敏 |
| `mcp-memory-artifacts` | `mcp-capability` | 标准 MCP Streamable HTTP / 本地定界记忆 | 受 `Kibitzer` 纯陈述句门禁（`<= 200` 行上限、拦截第二人称与多行祈使句、人类 `AGENTS.md` 硬只读）约束 |

---

## 2. 核心连接器要点

1. **Magpie 5 维自动分级与缓存亲和**：综合模型族代数、原生推理档位（`high`/`xhigh`）、上下文与输出上限、Token 定价梯度及用户 `tierOverrides` 计算 `tierScore (0–100)` 归入 `frontier / workhorse / fast_weak`；会话固定携带 `X-Magpie-Session`（可选 `X-Magpie-Account` 仅作用于 Osmat 直连轮次）；MCP `tools/call` 严格校验 `enabledMcpServers` 白名单与 `result.isError`。
2. **AgentHub 单一事实源（SSOT）**：Web 与 Server 直接消费 `@xiaoran7/agenthub-remote-core`（含 `followContentStream` Web Locks、28s 看门狗、`reviveContentStreams`、`onResync`、`x-agenthub-replay-epoch` 透传、Top-10 会话 LRU 预热、按 `runnerId + hubSessionId` 隔离的 rAF 事件折叠及 `normalizeLatexDelimiters`）；通过 `npm run sync:agenthub` 与 `agenthub-compat.json` 双端契约单测锁死兼容性。
3. **Dovet 一级互传工作台与按需工具**：开启后挂载 `Alt+3` `DovetStage`、输入框 `+` 收件箱直拉及 `dovet_deliver` / `dovet_inbox` / `dovet_pull` / `dovet_rooms` 四项工具；双端（Node `0600` 文件 + Android AES-256-GCM `SecureConfigStore`）采用流式有界传输防止大文件 OOM。

---

## 3. JSONC 无效叶节点剪枝器（Invalid-Leaf Pruner）

`parseAndPruneDiyJsonc` 支持带 `//`、`/* */` 注释与尾逗号的手写配置（未闭合块注释诚实报错、拒绝 `__proto__` 原型键）：逐叶独立校验枚举与数值区间，仅将非法叶节点回退至安全默认值并输出精确到字段路径的 `DiyConfigDiagnostic`，确保其余合法自定义项 100% 存活生效。
