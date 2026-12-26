/**
 * Osmat — Bilingual (`zh` / `en`) Store Toast & Workspace File Error Catalog (`storeToastMessages.ts`).
 * Split from `messages.ts` to keep every source module well below the 800-line limit.
 * Also provides the shared active-locale resolver for non-React store modules.
 * Author: Tanner
 */
import { readStoredLocale, type DocumentLocale } from '../utils/useDocumentMetadata';

export const STORE_TOAST_MESSAGES_ZH = {
  // Run lifecycle & streaming actions
  toastAnotherRunActive: '另一条对话正在回复中，请先停止或等待完成后再发起新对话',
  toastReplyQueuedNext: '当前正在回复，已排入下一条自动发送',
  toastCreateSessionFailed: (detail?: string) =>
    detail ? `新建对话失败：${detail}` : '新建对话失败，请稍后重试',
  toastConnectionInterrupted: (detail: string) => `连接中断：${detail}`,
  toastDisconnectedBackgroundRunning: '连接已断开，任务仍在后台运行，恢复连接或切回页面后将自动续接',
  toastSteerKeptInQueue: '未能立即发送，消息已保留在队列中',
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
  toastSessionCopiedMarkdown: '已复制 Markdown 到剪贴板',
  toastSessionCopyFailed: '复制 Markdown 失败',
  toastExportRemoteOffline: '工作站离线且暂无本地缓存历史，无法导出该远端会话',
  toastExportRemoteEmpty: '暂无可导出的远端会话记录',
  toastExportRemoteOpenFirst: '请先打开该远端会话以加载历史记录后再导出',

  // Store bootstrap, gateway URL, checkpoints & settings
  toastBootstrapFallbackLocal: '初始化连接失败，已切换到本地模式',
  toastGatewayUrlSaved: '已保存服务地址并重新连接',
  toastGatewayUrlReset: '已恢复默认本机自动连接',
  toastRollbackFailed: '回滚失败',
  toastCheckpointRestored: (filePath: string) => `已恢复文件 ${filePath}`,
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
} as const;

export type StoreToastMessages = {
  [K in keyof typeof STORE_TOAST_MESSAGES_ZH]: (typeof STORE_TOAST_MESSAGES_ZH)[K] extends (
    ...args: infer A
  ) => string
    ? (...args: A) => string
    : string;
};

export const STORE_TOAST_MESSAGES_EN = {
  // Run lifecycle & streaming actions
  toastAnotherRunActive: 'Another conversation is still replying. Stop it or wait for it to finish before starting a new chat.',
  toastReplyQueuedNext: 'Reply in progress. Your message has been queued to send next.',
  toastCreateSessionFailed: (detail?: string) =>
    detail ? `Failed to create conversation: ${detail}` : 'Failed to create conversation. Please try again.',
  toastConnectionInterrupted: (detail: string) => `Connection interrupted: ${detail}`,
  toastDisconnectedBackgroundRunning: 'Connection lost. The task is still running in the background and will resume automatically when reconnected.',
  toastSteerKeptInQueue: 'Could not send immediately. Your message remains in the queue.',
  toastGenerationStopped: 'Generation stopped',
  toastGenerationStopUnconfirmed: 'Could not confirm the task stopped. Refresh the conversation to check.',
  toastRunAlreadyActive: 'A conversation is already running. Please wait or stop it first.',

  // Run stream processor
  toastContextCheckpointSaved: 'Context checkpoint saved',
  toastSteerApplied: 'Adjusted direction based on your follow-up',

  // Session CRUD & export actions
  toastRenameSessionFailed: 'Failed to rename conversation. Please check the service connection.',
  toastPinSessionFailed: 'Failed to update pin status. Please check the service connection.',
  toastArchiveSessionFailed: 'Failed to archive conversation. Please check the service connection.',
  toastRestoreSessionFailed: 'Failed to restore conversation. Please check the service connection.',
  toastSessionArchived: 'Conversation archived',
  toastUndoAction: 'Undo',
  toastSessionRestored: 'Conversation restored',
  toastDeleteSessionFailed: 'Failed to delete conversation. Local list restored.',
  toastSessionDeleted: 'Conversation deleted',
  toastExportSessionNotFound: 'No conversation found to export',
  toastExportSessionLoadFailed: 'Failed to load full conversation history. Please check the service connection and try again.',
  toastSessionExported: (filename: string) => `Exported ${filename}`,
  toastSessionCopiedMarkdown: 'Copied Markdown to clipboard',
  toastSessionCopyFailed: 'Failed to copy Markdown',
  toastExportRemoteOffline: 'Workstation is offline with no cached history; cannot export this remote session',
  toastExportRemoteEmpty: 'No remote transcript available to export',
  toastExportRemoteOpenFirst: 'Open this remote session first to load its history before exporting',

  // Store bootstrap, gateway URL, checkpoints & settings
  toastBootstrapFallbackLocal: 'Initial connection failed. Switched to local mode.',
  toastGatewayUrlSaved: 'Server URL saved. Reconnecting…',
  toastGatewayUrlReset: 'Restored default local auto-connect',
  toastRollbackFailed: 'Rollback failed',
  toastCheckpointRestored: (filePath: string) => `Restored file ${filePath}`,
  toastSettingsSaved: 'Settings saved',
  toastSettingsSaveFailed: 'Failed to save settings. Please check the service connection.',

  // Branch creation & leaf switching
  toastBranchCreateFailed: 'Unable to create branch from here',
  toastBranchCreated: 'Branch conversation created',
  toastBranchSwitchFailed: 'Failed to switch branch. Please try again.',

  // Skill mutations
  toastSkillUpdateFailed: 'Failed to update skill. Please check the service connection.',
  toastSkillSecurityCheckFailed: 'Skill content failed the security check',
  toastSkillAdded: (name: string) => `Added skill "${name}"`,
  toastSkillDeleteFailed: 'Failed to delete skill',
  toastSkillDeleted: 'Custom skill deleted',

  // Workspace selection
  toastWorkspaceCleared: 'Switched to no workspace',
  toastWorkspaceUnavailable: 'Directory is unavailable',
  toastWorkspaceCreatedAndSwitched: (label: string, gitBranch?: string) =>
    `Created and switched workspace: ${label}${gitBranch ? ` (${gitBranch})` : ''}`,
  toastWorkspaceSwitched: (label: string, gitBranch?: string) =>
    `Switched workspace: ${label}${gitBranch ? ` (${gitBranch})` : ''}`,

  // ContextWorkspaceFilesPanel errors & quote toast
  workspaceFilesRemoteDisconnected: 'Remote session is not connected',
  workspaceFilesMissingDirList: 'Workstation did not return a directory listing',
  workspaceFilesReadDirFailed: 'Unable to read directory',
  workspaceFilesMissingFileContent: 'Workstation did not return file contents',
  workspaceFilesReadFileFailed: 'Unable to read file',
  workspaceFilesQuoteToChat: 'Quote in chat',
  toastFileQuoted: (filePath: string) => `Quoted ${filePath}`,
} as const satisfies StoreToastMessages;

export function resolveActiveLocale(): DocumentLocale {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang?.toLowerCase() ?? '';
    if (lang.startsWith('en')) return 'en';
    if (lang.startsWith('zh')) return 'zh';
  }
  return readStoredLocale();
}

export function getActiveStoreMessages(getLocale?: () => DocumentLocale): StoreToastMessages {
  const locale = getLocale ? getLocale() : resolveActiveLocale();
  return locale === 'en' ? STORE_TOAST_MESSAGES_EN : STORE_TOAST_MESSAGES_ZH;
}
