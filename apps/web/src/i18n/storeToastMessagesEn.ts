/**
 * Core en store toast messages (`storeToastMessagesEn.ts`).
 * Author: Tanner
 */
import type { StoreToastMessages } from './storeToastMessagesZh';

export const STORE_TOAST_MESSAGES_EN = {
  // Run lifecycle & streaming actions
  toastAnotherRunActive: 'Another conversation is still replying. Stop it or wait for it to finish before starting a new chat.',
  toastReplyQueuedNext: 'Reply in progress. Your message has been queued to send next.',
  toastCreateSessionFailed: (detail?: string) =>
    detail ? `Failed to create conversation: ${detail}` : 'Failed to create conversation. Please try again.',
  toastConnectionInterrupted: (detail: string) => `Connection interrupted: ${detail}`,
  toastDisconnectedBackgroundRunning: 'Connection lost. The task is still running in the background and will resume automatically when reconnected.',
  toastSteerKeptInQueue: 'Could not send immediately. Your message remains in the queue.',
  toastPayloadTooLarge: 'Message and attachments exceed the 32 MiB request limit. Remove some attachments or shorten your message and try again.',
  toastSteerConfigChangedQueued: 'Settings changed for this run. Your message has been queued to run next with the new settings.',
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
  toastSessionExportFailed: 'Failed to export session in this environment',
  toastSessionPrintUnavailable: 'Printing or saving as PDF is unavailable in this environment',
  toastSessionPngUnavailable: 'PNG image export is unavailable in this environment',
  toastSessionCopiedMarkdown: 'Copied Markdown to clipboard',
  toastSessionCopyFailed: 'Failed to copy Markdown',
  toastExportRemoteOffline: 'Workstation is offline with no cached history; cannot export this remote session',
  toastExportRemoteEmpty: 'No remote transcript available to export',
  toastExportRemoteOpenFirst: 'Open this remote session first to load its history before exporting',

  // Store bootstrap, gateway URL, checkpoints & settings
  toastBootstrapFallbackLocal: 'Initial connection failed. Switched to local mode.',
  toastLocalStorageQuotaExceeded: 'Browser local storage is full. The active chat is kept in memory—export or delete older chats to free space.',
  toastGatewayUrlSaved: 'Server URL saved. Reconnecting…',
  toastGatewayUrlReset: 'Restored default local auto-connect',
  toastRollbackFailed: 'Rollback failed',
  toastCheckpointRestored: (filePath: string) => `Restored file ${filePath}`,
  turnRestoreRequiresServerHub: 'Connect to the local server hub to restore by turn.',
  turnRestoreRequestFailed: 'Restore request failed',
  toastTurnRestoredConversation: 'Restored conversation to the selected step',
  toastTurnRestoredFiles: (count: number) => `Restored ${count} file ${count === 1 ? 'change' : 'changes'}`,
  toastTurnRestoredBoth: (count: number) => `Restored conversation and ${count} file ${count === 1 ? 'change' : 'changes'}`,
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

  // Hook mutations
  toastHookCreated: (name: string) => `Created hook ${name}`,
  toastHookDeleted: 'Hook deleted',
  toastHookTrusted: 'Workspace hook script trusted',
  toastHookUntrusted: 'Workspace hook trust revoked',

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

  // Web Push & remote deep links
  toastRemoteDeepLinkUnavailable: 'The workstation or session from this notification is unavailable in the current workspace. Check the workspace switcher or devices list.',
} as const satisfies StoreToastMessages;
