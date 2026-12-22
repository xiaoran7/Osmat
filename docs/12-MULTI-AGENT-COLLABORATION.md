# 12 — 多 Agent 并行协作、双轨防撞仲裁与 Worktree 顺序合并架构

- **作者**：Tanner · **架构基线**：`v2.7.5+`（对齐 [AGENTS.md](../AGENTS.md) 第 4 条"多 Agent 工作区隔离"红线）
- **核心目标**：从运行时底层彻底消灭多会话/多 Agent 并行改动同一项目时的**静默覆写、旧上下文写回、语义乒乓回滚、测试互相污染与脏树误删**。

---

## 1. 为什么并行改同一项目会"改了又被改回去"

仅靠提示词约定或传统单瞬文件锁，无法根治并发写仓的四类根因：

1. **旧上下文覆写（Stale Read）**：会话 A 读了文件 V1 -> 会话 B 改写 V2 并释放锁 -> 会话 A 持旧记忆 V1 写入，静默抹掉 B 的改动。
2. **语义乒乓（Semantic Ping-Pong）**：会话 A 故意重构了接口或配置；会话 B 跑编译/测试报错，不知情下把 A 的代码当成 Bug "修"回原状；A 再改回来，陷入死循环。
3. **脏树与共享测试互相污染**：多写者共享同一工作目录时，未提交代码混杂导致 `tsc`/`vitest`/`cargo` 报错归属混乱，且任一 Agent 执行 `git checkout --` / `git reset` / `git stash` 会掀翻他人进度。
4. **公共热点文件撞车**：`packages/protocol/*`、`package.json`、`CHANGELOG.md`、`App.tsx` 等 5% 公共文件被多个独立任务同时触碰。

---

## 2. 五条运行时硬铁律（绝不靠 Prompt 祈祷）

### 铁律 1：双轨智能分流 + 写入契约（Dispatch Mode）
所有经 Osmat 派发或纳管的任务必须显式持有以下三种模式之一：

| 模式 | 适用场景 | 核心约束 |
| :--- | :--- | :--- |
| `readonly` | 探索、检索、代码审查 | 硬禁所有写工具与破坏性 Shell 命令，无限并发 |
| `scoped_shared` | 同仓非重叠模块的轻量快改（0 拷贝、0 重编译） | 必须声明排他 `writeScope`（glob 白名单）；与其他活跃写租约有交集时拒绝同树并发（自动建议升格 `isolated_worktree`）；命中热点文件 `protectedHotspots` 时拒绝直写 |
| `isolated_worktree` | **双轨默认并行策略**：检测到同仓已有活跃写任务时自动选用，或重重构手动开启 | 独立 `git worktree` + `osmat/slot/<slug>-<shortId>` 分支；Worker 永无权直接修改主工作树或 `merge main` |

### 铁律 2：带意图的乐观锁（Intent-CAS）与决策账本
在 [workspace-ops.ts](../apps/server/src/workspace-ops.ts) 原有 `computeContentReadToken` 与 `LINE#HASH|` 基础上，建立单仓 SQLite WAL 仲裁内核 `RepoArbiter`：

- **`write_leases`**：记录每个活跃 `runId` 在某 `repoKey` 下的 `mode`、`writeScope`、`protectedHotspots`、工作目录与任务意图 `intentSummary`。
- **`file_change_ledger`**：记录每次落盘的 `(repoKey, relPath, prevHash, nextHash, authorRunId, authorLabel, intentSummary, changedSummary, createdAt)`。
- **`workspace_decisions`**：记录已确认或已合入的 `doNotRevert` 架构/契约决策，新任务开工或 Rebase 时经尾部 `system_delta` 注入（严守 [03-ADAPTIVE-HARNESS.md](03-ADAPTIVE-HARNESS.md) 前缀 KV 缓存单调追加不变量）。
- **三步写前硬校验**：
  1. **Scope Check**：越出 `writeScope` 或命中 `protectedHotspots` -> 拒绝并返回 `OUT_OF_SCOPE` / `HOTSPOT_PROTECTED`；
  2. **CAS Check**：即使当前无人持锁，只要 `actualDiskHash !== lastReadHashByRun` -> 硬拒 `STALE_READ_CONFLICT`；
  3. **Intent Injection**：拒绝信息自动附带最近改写者的任务名与意图摘要，明确指令"重读最新文件并在保留队友改动的前提下合入，严禁回滚"。

### 铁律 3：并行态禁破坏性 Git + 单一顺序合并台（Single Integrator）
- 同树并行态下，`detectDestructiveGitCommand` 硬拦截 `git reset --hard`、`git checkout --`、`git restore`、`git stash`、`git clean -fd`、`git add -A` 等全树破坏性命令。
- 隔离 Worktree 槽位收尾统一进入 **Osmat 单一顺序合并队列**：
  1. 校验主分支工作区干净与槽位变更摘要；
  2. 将槽位分支在槽位内 `git rebase <baseBranch>`（若撞冲突立即 `rebase --abort` 并回传冲突文件清单与双方意图，绝不静默丢代码）；
  3. 仅在无冲突时以 `git merge --no-ff` 合回主分支（保留清晰任务边界），默认把本次任务写入 `workspace_decisions`；
  4. 原子回收该槽位下挂进程并执行 `git worktree remove` + 清理临时分支。

### 铁律 4：Windows 友好型 Worktree 生命周期 + 跨树冲突雷达 + 命名资源锁
针对 Windows（15.3G RAM + Node/Rust/Android 混合仓）真实痛点，由 `WorktreeSlotManager` 全自动托管：
- **本地未追踪配置同步**：支持仓库根目录 `.worktreeinclude`（或安全默认白名单 `.env`, `.env.local`），建槽时仅复制受控相对路径，绝不越界逃逸或回写主目录。
- **重依赖复用与端口偏移**：当槽位与主目录 `package-lock.json` 哈希一致且主目录存在 `node_modules` 时，在 Windows 上以无需管理员权限的 NTFS Junction（`fs.symlink(..., 'junction')`）挂载复用，避免每个槽位重装依赖（合并提交与删除前自动先 `unlink`）；支持通过 `OSMAT_WORKTREES_DIR` 指定槽位根目录。`WorktreeSlotManager` 为每个槽位分配并持久化整型 `portOffset`（默认从 `10` 起步、步长 `10`，供 UI `+{slot.portOffset}` 展示）；**当前代码不会自动向子进程注入 `OSMAT_PORT_OFFSET`、`CARGO_TARGET_DIR` 或 `GRADLE_USER_HOME` 环境变量**。
- **跨树实时冲突雷达**：扫描主工作树及全部活跃槽位的 `git status --porcelain` / `git diff --name-only <baseBranch>...HEAD`，任意两个活跃工作面触碰同一文件立即生成 `OverlapConflictAlert` 红灯预警。
- **命名资源锁**：同仓下 `cargo_build`、`vitest`、`gradle_build`、`dev_server` 等昂贵资源经 `resource_locks` 排队互斥，带 TTL 与持有者心跳防死锁。

### 铁律 5：内外 Agent 共用同一套仲裁接口与 OSC 7501 状态模型
- **内部 Agent（`@osmat/harness`）**：通过 `ArbiterWorkspaceOps` 装饰器包装 `NodeWorkspaceOperations`（不膨胀 `workspace-ops.ts` 主体），所有 `readFile` / `writeFile` / `editFile` / `deleteFile` / `execShell` 均经同一套 `RepoArbiter` 门禁。
- **外部 CLI（`osmat-runner` 派发的 Claude Code / Codex / Antigravity）**：派发到槽位时自动注册槽位目录至 `RegisteredWorkspaceBrowser`；服务端暴露 `/v1/arbiter/{read,check,record,shell}` 供外部 `PreToolUse` / `PostToolUse` 钩子复用同一仲裁内核；状态模型统一对齐 Mitchell Hashimoto **OSC 7501**（`idle | working | blocked(permission|question|auth) | done | error | clear` + 层级 `id`）。

---

## 3. 模块落点与六大不变量对齐

严格遵守 [00-INDEX.md](00-INDEX.md) 单向依赖 DAG（`@osmat/protocol` <- `@osmat/harness` <- `@osmat/{server,web}`）与单文件 `<= 800` 行红线：

| 层级 | 文件 | 职责 |
| :--- | :--- | :--- |
| `@osmat/protocol` | `packages/protocol/src/collaboration.ts` | 纯 TS 契约：模式、领地、Intent-CAS 校验结果、变更账本、决策记录、槽位、冲突雷达、资源锁、OSC 7501 状态 |
| `@osmat/harness` | `packages/harness/src/collab-guards.ts` | 零 `node:*` 纯函数：glob 领地匹配、热点判定、破坏性 Git 检测、防回滚提示词生成、尾部 `system_delta` 决策块、OSC 7501 帧解析 |
| `@osmat/server` | `apps/server/src/repo-arbiter.ts` | SQLite WAL 单仓仲裁内核 + `ArbiterWorkspaceOps` 装饰器（零侵入包装 `NodeWorkspaceOperations`） |
| `@osmat/server` | `apps/server/src/worktree-slot-manager.ts` | Worktree 建槽、`.worktreeinclude`、NTFS Junction 依赖复用、跨树重叠雷达、单一顺序 Rebase & Merge 队列、安全删树 |
| `@osmat/server` | `apps/server/src/routes-collab.ts` | `/v1/collab/*` 与 `/v1/arbiter/*` 完整 HTTP 路由 |
| `@osmat/web` | `apps/web/src/components/ContextCollabPanel.tsx` | 右侧辅助栏"并行协作"面板：当前策略提示、一键建隔离槽位、冲突红灯告警、Diff 预览与一键顺序合并清理 |

---

## 4. API 契约速查

- `GET /v1/collab/overview?workspacePath=...`：单仓全貌（推荐分流模式、活跃租约、Worktree 槽位、跨树冲突雷达、近期防回滚决策、变更账本、资源锁）
- `GET /v1/collab/slots` / `POST /v1/collab/slots`：列出或创建隔离 Worktree 槽位（自动同步 `.worktreeinclude`、挂载 Junction、登记为合法工作区）
- `GET /v1/collab/slots/:slotId/diff`：查看槽位相对基准分支的改动文件与 Diff 补丁
- `POST /v1/collab/slots/:slotId/merge`：进入单一顺序合并队列执行 Rebase & `merge --no-ff`，合入后写入决策并自动清理槽位
- `DELETE /v1/collab/slots/:slotId`：放弃并安全清理槽位与临时分支
- `GET /v1/collab/leases` / `POST /v1/collab/leases` / `DELETE /v1/collab/leases/:runId`：列出、签发或释放写入领地租约（检测交集冲突）
- `POST /v1/collab/decisions` / `DELETE /v1/collab/decisions/:decisionId`：登记/撤销 `doNotRevert` 项目级决策
- `POST /v1/collab/resources/acquire` / `POST /v1/collab/resources/release`：命名资源锁申请与释放
- `POST /v1/arbiter/read` / `POST /v1/arbiter/check` / `POST /v1/arbiter/record` / `POST /v1/arbiter/shell`：统一供内部与外部 CLI Hook 接入的 CAS 读快照、写前门禁、写后落账与破坏性 Shell 校验接口

---

## 5. 分阶段验收里程碑

1. **Phase 1 + Phase 2（当前落地）**：`docs/12-MULTI-AGENT-COLLABORATION.md` + `packages/protocol/src/collaboration.ts` + `packages/harness/src/collab-guards.ts` + `apps/server/src/{repo-arbiter,worktree-slot-manager,routes-collab}.ts` + `apps/server/src/routes-product-runtime.ts` 自动接入双轨仲裁 + 右侧栏 `apps/web/src/components/ContextCollabPanel.tsx`。
2. **Phase 3（后续演进）**：在设置页提供显式一键开关，按需把本机 Antigravity `~/.gemini/config/hooks.json` 与 Claude Code `~/.claude/settings.json` 桥接到 `/v1/arbiter/*`；将 `omo-dag` 升级为自动划分不重叠 `writeScope` 并行派发可写 Worker + 异构 Reviewer 审 Diff 进合并台。
