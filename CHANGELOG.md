# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- 修复 Windows 桌面端退出期重启丢实例与退出过程误开窗/显窗竞态：`SingleInstanceServer` 新增 `shutdown()`，在 `request_app_quit()` 开头（及 `ExitRequested`/`Exit` 兜底）同步关闭 `127.0.0.1:4392` 监听并拒绝继续回复 `OSMAT_ACK`（释放全局单实例锁后再执行 `shutdown()`/`join()` 避免与 `QUIT` 回调循环等待）；`open_or_focus_main_window`、1200ms 兜底定时器与 `osmat_first_frame_ready` 在 `QUIT_REQUESTED` 置位后立即短路不再建窗或显窗，并补齐 `PENDING_RESTORE_MAXIMIZED` 事件守卫回归测试。

