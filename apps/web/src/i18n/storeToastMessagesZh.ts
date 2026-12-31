/**
 * Core zh store toast messages (`storeToastMessagesZh.ts`).
 * Author: Tanner
 */
export const STORE_TOAST_MESSAGES_ZH = {
  // Run lifecycle & streaming actions
  toastAnotherRunActive: '另一条对话正在回复中，请先停止或等待完成后再发起新对话',
  toastReplyQueuedNext: '当前正在回复，已排入下一条自动发送',
  toastCreateSessionFailed: (detail?: string) =>
    detail ? `新建对话失败：${detail}` : '新建对话失败，请稍后重试',
  toastConnectionInterrupted: (detail: string) => `连接中断：${detail}`,
  toastDisconnectedBackgroundRunning: '连接已断开，任务仍在后台运行，恢复连接或切回页面后将自动续接',
  toastSteerKeptInQueue: '未能立即发送，消息已保留在队列中',
  toastPayloadTooLarge: '消息与附件合计超过 32 MiB 请求上限，请移除部分附件或精简内容后重试',
  toastSteerConfigChangedQueued: '当前回复的配置已变更，消息已排入队列，将在下一轮按新配置发送',
  toastGenerationStopped: '已停止当前生成',
  toastGenerationStopUnconfirmed: '未能确认任务已停止，请刷新会话核对',
  toastRunAlreadyActive: '当前已有对话正在运行，请稍候或先中止',

  // Run stream processor
  toastContextCheckpointSaved: '已保存上下文检查点',
  toastSteerApplied: '已按你的补充要求调整方向',

  // Session CRUD & export actions
  toastRenameSessionFailed: '重命名对话失败，请检查服务连接',
  toastPinSessionFailed: '更新置顶状态失败，请检查服务连接',
  toastArchiveSessionFailed: '归档对话失败，请检查服务连接',
  toastRestoreSessionFailed: '恢复对话失败，请检查服务连接',
  toastSessionArchived: '对话已移入归档',
  toastUndoAction: '撤销',
  toastSessionRestored: '已恢复对话',
  toastDeleteSessionFailed: '删除对话失败，已恢复本地列表',
  toastSessionDeleted: '已删除该对话',
  toastExportSessionNotFound: '未找到可导出的对话',
  toastExportSessionLoadFailed: '加载完整对话历史失败，请检查服务连接后重试',
  toastSessionExported: (filename: string) => `已导出 ${filename}`,
  toastSessionExportFailed: '导出会话失败，当前环境不支持该导出方式',
  toastSessionPrintUnavailable: '当前环境无法调用打印或导出 PDF',
  toastSessionPngUnavailable: '当前环境无法生成 PNG 图片',
  toastSessionCopiedMarkdown: '已复制 Markdown 到剪贴板',
  toastSessionCopyFailed: '复制 Markdown 失败',
  toastExportRemoteOffline: '工作站离线且暂无本地缓存历史，无法导出该远端会话',
  toastExportRemoteEmpty: '暂无可导出的远端会话记录',
  toastExportRemoteOpenFirst: '请先打开该远端会话以加载历史记录后再导出',

  // Store bootstrap, gateway URL, checkpoints & settings
  toastBootstrapFallbackLocal: '初始化连接失败，已切换到本地模式',
  toastLocalStorageQuotaExceeded: '浏览器本地存储空间已满，当前对话暂存于内存，请导出或删除旧对话以释放空间',
  toastGatewayUrlSaved: '已保存服务地址并重新连接',
  toastGatewayUrlReset: '已恢复默认本机自动连接',
  toastRollbackFailed: '回滚失败',
  toastCheckpointRestored: (filePath: string) => `已恢复文件 ${filePath}`,
  turnRestoreRequiresServerHub: '连接本机服务后方可执行按轮次恢复。',
  turnRestoreRequestFailed: '恢复请求失败',
  toastTurnRestoredConversation: '已恢复对话到所选节点',
  toastTurnRestoredFiles: (count: number) => `已恢复 ${count} 个文件变更`,
  toastTurnRestoredBoth: (count: number) => `已恢复对话与 ${count} 个文件变更`,
  toastSettingsSaved: '设置已保存',
  toastSettingsSaveFailed: '保存设置失败，请检查服务连接',

  // Branch creation & leaf switching
  toastBranchCreateFailed: '无法从此处创建分支',
  toastBranchCreated: '已创建分支对话',
  toastBranchSwitchFailed: '切换分支失败，请重试',

  // Skill mutations
  toastSkillUpdateFailed: '技能更新失败，请检查服务连接',
  toastSkillSecurityCheckFailed: '技能内容未通过安全检查',
  toastSkillAdded: (name: string) => `已添加技能 "${name}"`,
  toastSkillDeleteFailed: '删除失败',
  toastSkillDeleted: '已删除自定义技能',

  // Hook mutations
  toastHookCreated: (name: string) => `已创建钩子 ${name}`,
  toastHookDeleted: '已删除钩子',
  toastHookTrusted: '已信任该工作区钩子脚本',
  toastHookUntrusted: '已撤销该工作区钩子信任',

  // Workspace selection
  toastWorkspaceCleared: '已切换为不使用工作区',
  toastWorkspaceUnavailable: '目录不可用',
  toastWorkspaceCreatedAndSwitched: (label: string, gitBranch?: string) =>
    `已自动创建并切换工作区：${label}${gitBranch ? ` (${gitBranch})` : ''}`,
  toastWorkspaceSwitched: (label: string, gitBranch?: string) =>
    `已切换工作区：${label}${gitBranch ? ` (${gitBranch})` : ''}`,

  // ContextWorkspaceFilesPanel errors & quote toast
  workspaceFilesRemoteDisconnected: '远端会话尚未连接',
  workspaceFilesMissingDirList: '工作站未返回目录列表',
  workspaceFilesReadDirFailed: '无法读取目录',
  workspaceFilesMissingFileContent: '工作站未返回文件内容',
  workspaceFilesReadFileFailed: '无法读取文件',
  workspaceFilesQuoteToChat: '引用到对话',
  toastFileQuoted: (filePath: string) => `已引用 ${filePath}`,

  // Web Push & remote deep links
  toastRemoteDeepLinkUnavailable: '该通知对应的工作站或会话在当前工作区不可用，请检查工作区切换或设备列表',
} as const;

export type StoreToastMessages = {
  [K in keyof typeof STORE_TOAST_MESSAGES_ZH]: (typeof STORE_TOAST_MESSAGES_ZH)[K] extends (
    ...args: infer A
  ) => string
    ? (...args: A) => string
    : string;
};
