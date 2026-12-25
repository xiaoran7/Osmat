# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- 修复草稿持久化外部写入与卸载未刷盘导致的草稿复活、重输丢失及切页丢字问题（`apps/web/src/utils/experienceContinuity.ts`、`apps/web/src/components/AgentHubComposerDock.tsx`、`apps/web/src/lib/platformCacheReset.ts`）：在 `experienceContinuity.ts` 维护模块级 `persistedDraftMirror` 与作用域修订号，在 `readSessionDraft`、`writeSessionDraft` 与 `migrateSessionDraft` 每次调用时同步镜像，监听跨标签页 `storage` 事件即时同步或失效镜像，并在登出/切工作区缓存清理时同步失效内存镜像；更新 `useDraftPersistence` 改为对比共享镜像（保持 180 ms 防抖且键入期零同步 `localStorage` 读），并在所有刷盘入口（卸载、切作用域、`pagehide`、`visibilitychange`、pre-release 与在途防抖）统一校验外部修订号与本地新编辑，移除 `AgentHubComposerDock` 中冗余的手工卸载 `useEffect`（保留 `draftHandoffRef.markMigrated` 安全交接），并补充行为回归测试 `apps/web/test/draft-persistence-cache-sync.test.ts`。

### 2026-12-25 · 文档归档与索引同步
