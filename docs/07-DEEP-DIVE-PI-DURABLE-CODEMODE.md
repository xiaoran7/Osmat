# 07 — 桌面防闪白机制、`Durable` 持久挂起与 QuickJS `Codemode` 沙箱

- **作者**：Tanner · **关联实现**：`@osmat/harness`、`apps/server/src/quickjs-runner.ts`、`apps/desktop-win/`

---

## 1. 本地控制面与 Windows WebView2 壳层四条硬准则

1. **彻底禁用 `127.0.0.1` Cookie 鉴权**：浏览器 Cookie 不按端口隔离，同机多服务并行（`:4200` / `:4390` / `:5190`）易串号。Osmat 严格剥离入站 `Cookie`，统一采用按 `origin` 隔离的 `Authorization: Bearer` / `X-Osmat-Token` 常量时间鉴权与 `Sec-Fetch-Site: cross-site` 拦截。
2. **WebView2 冷启动防闪白三重锁**：① 子类化拦截 `WM_ERASEBKGND` 预刷主题底色；② 创建期挂载 `DWMWA_CLOAK` 激活前隐身；③ 待前端首帧渲染双 `requestAnimationFrame` 上报 `osmat_first_frame_ready` 后揭开遮罩。
3. **无边框顶栏命中区动态栅栏**：前端实时上报顶栏交互控件矩形（全屏远控或模态 `<dialog>` 打开时临时置零防吞点击），Rust `WM_NCHITTEST` 按 `DPI * zoom` 精确计算拖拽区。
4. **`RecoveryBudget` 单次恢复熔断**：首帧前渲染异常最多自动恢复 `1` 次，再次失败记录 `crash.log` 干净退出，杜绝后台死循环耗尽内存。

---

## 2. `ToolPark` 零内存挂起与 `Chord` 缺口滑动重连

- **零内存审批挂起（`parkRunOnSignal` / `resumeParkedRunWithSignal`）**：遇 StrongBox 签名或收银台人工接管时，将挂起票据与唤醒键落盘（`activeMemoryBytes: 0`），显式标注 `replaySafety: 'safe' | 'unsafe'`，并拒绝已 `resumed` 或 `expired` 票据的二次重放唤醒。
- **缺口感知重连（`sliceTranscriptWithGap`）**：断网重连超出滑动窗口时返回最新窗口条目并插入类型化 `gap` 占位符，按需分段回填，避免弱网积压拖慢多端视图。

---

## 3. QuickJS `Codemode`（`quickjs-wasi` `~622.5 KiB` WASM）批处理沙箱

1. **`.d.ts` 工具签名压缩**：`compileToolsToTypeDeclarations` 将 JSON Schema 编译为紧凑 TypeScript 声明（超出预算显式标注 `+N more` 防工具缺失幻觉）。
2. **硬隔离执行与死循环秒断**：服务端通过 `quickjs-wasi` 独立实例运行，强制 `64 MiB` 堆上限、冻结内置原型、Levenshtein `<= 3` 工具名拼写纠错 `Proxy`、工具调用配额默认 `24` / 上限 `64`（`quickjs-runner.ts`），以及**零 Atomics 中断回调**（每 `64` 次字节码轮询采样 `performance.now()`、指令计数上限 `50_000_000`、`AbortSignal` 与 `setTimeout` 看门狗，默认超时 `3_000 ms` / 上限 `15_000 ms`）+ 每 `50` 微任务（`JOBS_PER_POLL = 50`）检查；同构预览沙箱同步遮蔽宏/微任务定时器并做锁内序列化。
3. **硬件门禁零绕过与崩溃重放**：沙箱无直接宿主 I/O，每次 `await tools.*` 均经宿主路径沙箱、硬件签名与收银台硬围栏校验，并由 `CodemodeJournal` 支持幂等日志重放。
