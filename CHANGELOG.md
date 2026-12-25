# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- **SQLite 损坏隔离与服务端启动恢复加固**：在 `ProductSqliteEngine` 与 `ProductStore` 启动阶段对 `SQLITE_CORRUPT`（11）与 `SQLITE_NOTADB`（26）执行单次隔离，将受损 `osmat-product.db` 及现存 `-wal`/`-shm` 伴随文件重命名为带时间戳的 `.corrupt.<ts>` 备份并重建干净库；`initProductSqliteSchema` 明确拒绝高于支持版本的 `user_version` 且为 `ROLLBACK` 补齐异常保护以保留根因错误；`ProductStore` 启动读取失败时始终关闭 SQLite 句柄防泄漏；CLI 入口为 `hub.start()` 补齐 `.catch()`，在端口占用（`EADDRINUSE`）等绑定失败时记录错误、执行 `hub.shutdown()` 并以退出码 1 退出。

### 2026-12-25 · 合并审查批次
