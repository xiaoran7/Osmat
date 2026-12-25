# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- 修复 `archivedSessionsStore`（`apps/web/src/state/archivedSessionsStore.ts`）在同账号作用域（`scope`）下切换网关源（`activeGatewayOrigin`）且旧网关归档补丁仍在途时，因 `sending` 锁按裸 `scope` 键控导致新网关冲刷被阻塞并返回 `noop`、待同步归档滞留本地的问题：改为按 `capKey`（`origin::scope`）键控在途锁，防止同作用域旧源迟到响应误删新源待发队列，并在旧请求释锁后自动排空当前活跃源待发项（补充网关切换、快速回切 `A -> B -> A` 与旧源失败隔离回归测试）。

