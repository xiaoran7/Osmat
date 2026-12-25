# Changelog

本文件记录 **Osmat**（`dev.tanner.osmat`）的版本演进与可验证交付事实。版本号遵循语义化版本规范，公开署名统一为 **Tanner**。

---

## [Unreleased]

- 修复 AgentHub 远端审批在跨轮次/工作站重启复用 `approvalId` 及重试失败后的状态错乱问题：新增复合尝试键 `approvalAttemptKey`（含 `runnerId`、`hubSessionId`、`approvalId`、`hostGeneration`、`turnId`）、本地发送尝试元数据记录（`rememberApprovalCommandAttempt` / `clearApprovalCommandAttempts`）与带代次/轮次围栏的 `removeApproval`，同步接入流帧回执/事件清理、`mergeGlobalPendingApprovals` 指令合并（对缺失 `turn`/`host_generation` 的历史成功回执与 SSE `receipt` 均采用一致的 `isFenceConfirmed` 确认规则，不可确认时不删当前轮次待审批、以权威快照为准）、`useVisibleApprovals`、`useAgentHubActions`（幂等锁、指令 ID、尝试记录与移除）及 `AgentHubMainStage`/`AgentHubApprovalCard`（兼容省略 `turn_id`/`host_generation` 的旧版 Runner 帧，无 `hub_session_id` 时仅清理唯一匹配）；为审批 `decision` 附带 `clientCmdId` 并改用值与指令 ID 比较，消除快照刷新将重试等待态误重置回失败态的问题，补充 `apps/web/test/approval-attempt-fencing.test.ts` 回归测试。

