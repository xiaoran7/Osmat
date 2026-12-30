/**
 * Osmat — Bilingual (`zh` / `en`) Copy for CommandPaletteModal & CheckpointsModal.
 * Split from `messages.ts` to keep every source module well below the 800-line limit.
 * Author: Tanner
 */

export const MODAL_MESSAGES_ZH = {
  // Command Palette (Ctrl+K)
  cmdkTitle: '全局命令面板',
  cmdkPlaceholder: '搜索会话和消息',
  cmdkSearchAria: '搜索命令、模型、页面、会话或技能',
  cmdkClearSearchAria: '清空搜索',
  cmdkCloseAria: '关闭命令面板',
  cmdkResultsAria: '命令结果列表',
  cmdkEmptyResult: (query: string) => `未找到与 "${query}" 匹配的命令或会话`,
  cmdkSearchLoading: '正在检索历史消息…',
  cmdkSearchError: '历史消息检索失败，请重试',
  cmdkSearchRetry: '重试',

  cmdkGroupAgentHub: 'AgentHub',
  cmdkGroupWorkstation: '工作站',
  cmdkGroupPages: '页面',
  cmdkGroupActions: '操作',
  cmdkGroupModels: '模型与服务商',
  cmdkGroupSessions: '会话',
  cmdkGroupMessages: '消息匹配',
  cmdkGroupSkills: '技能',

  cmdkOpenAllChats: '打开全部对话',
  cmdkOpenUsageInsights: '查看多机用量统计与能力洞察（设置）',
  cmdkOpenLocalRunner: '管理本机 osmat-runner 执行器状态（设置）',

  cmdkOpenSkillsMemory: '在侧栏打开：技能与长期记忆',
  cmdkSkillsCountBadge: (count: number) => `${count} 技能`,
  cmdkOpenDevices: '在侧栏打开：电脑工作站与设备协同 (AgentHub)',

  cmdkNewBlankChat: '新建空白对话（直接聚焦输入框）',
  cmdkSwitchTierPi: '切换为：强模型 · Pi 极简分层',
  cmdkSwitchTierOmo: '切换为：弱模型 · OMO 护栏分层',
  cmdkOpenCheckpoints: '查看文件检查点与一键回滚',
  cmdkCompactContext: '压缩当前会话上下文 (/compact)',
  cmdkToggleThemeLabel: (theme: 'dark' | 'light') =>
    `切换明暗主题（当前：${theme === 'dark' ? '深色' : '浅色'}）`,
  cmdkRefreshGateway: '刷新工作站与会话状态',
  cmdkRefreshLocal: '重新同步控制面与端侧状态',
  cmdkOpenSettings: '打开系统与网关设置',
  cmdkKeyboardShortcuts: '查看快捷键列表',
  cmdkFindInChat: '在当前对话中搜索关键词',
  cmdkForkCurrentSession: '分支当前会话（选择轮次或完整会话）',
  cmdkExportMarkdown: '导出当前会话为 Markdown (.md)',
  cmdkExportJson: '导出当前会话为 JSON (.json)',
  cmdkCopyMarkdown: '复制当前会话为 Markdown',
  cmdkExportHtml: '导出当前会话为 HTML (.html)',
  cmdkExportPrintPdf: '打印当前会话或另存为 PDF',
  cmdkExportPng: '导出当前会话为 PNG 长图 (.png)',

  cmdkBadgeArchived: '已归档',
  cmdkBadgePinned: '已置顶',
  cmdkBadgeEnabled: '已启用',
  cmdkBadgeDisabled: '已停用',
  cmdkBadgeCurrent: '当前',
  cmdkBadgeProvider: '服务商',
  cmdkSwitchModelLabel: (name: string) => `切换模型：${name}`,
  cmdkSwitchProfileLabel: (name: string) => `切换服务商：${name}`,
  cmdkToggleSkillLabel: (enabled: boolean, name: string) =>
    `${enabled ? '停用技能' : '启用技能'}：${name}`,

  // File Checkpoints Modal
  checkpointsTitle: '文件检查点与回滚',
  checkpointsSubtitle: '每次修改工作区文件前自动生成的快照备份，支持对比补丁并一键无损还原',
  checkpointsCloseAria: '关闭文件检查点窗口',
  checkpointsScopeSession: (count: number) => `当前会话 (${count})`,
  checkpointsScopeAll: (count: number) => `全部检查点 (${count})`,
  checkpointsDiffLoading: '正在加载文件差异…',
  checkpointsDiffRetry: '差异加载失败，点击重试',
  checkpointsEmptyTitle: '暂无可回滚的文件检查点',
  checkpointsEmptyDesc: '当智能体执行文件写入或编辑工具时，修改前快照与差异补丁会自动记录在此处。',
  checkpointsRolledBack: '已回滚',
  checkpointsRestored: '已还原',
  checkpointsRollingBack: '回滚中…',
  checkpointsRollbackBtn: '一键回滚文件',

  // Keyboard Shortcuts Modal (Ctrl/Cmd+/)
  shortcutsTitle: '快捷键',
  shortcutsSearchPlaceholder: '搜索快捷键、功能或按键（支持中英文）…',
  shortcutsSearchAria: '搜索快捷键',
  shortcutsClearSearchAria: '清除搜索',
  shortcutsCloseAria: '关闭快捷键窗口',
  shortcutsListAria: '快捷键列表',
  shortcutsEmptyResult: (query: string) => `未找到与 "${query}" 匹配的快捷键`,
  shortcutsResetAll: '恢复默认',
  shortcutsResetRowAria: (label: string) => `恢复「${label}」为默认快捷键`,
  shortcutsRecordingPrompt: '请按下新快捷键（Esc 取消）',
  shortcutsRecordAria: (label: string, binding: string) => `自定义「${label}」快捷键，当前为 ${binding}`,
  shortcutsToggleAria: (label: string, enabled: boolean) => `${enabled ? '停用' : '启用'}「${label}」快捷键`,
  shortcutsDisabledBadge: '已停用',
  shortcutsConflictAlert: (combo: string, existingLabel: string) =>
    `${combo} 已被「${existingLabel}」占用，请换一个组合键`,
  shortcutsConflictActionAlert: (combo: string, existingLabel: string) =>
    `${combo} 已被「${existingLabel}」占用，请先修改或停用冲突项`,
  shortcutsInvalidCombo: '请包含修饰键（Ctrl/Cmd/Alt）或使用功能键（F1–F12）',
} as const;

export const MODAL_MESSAGES_EN = {
  // Command Palette (Ctrl+K)
  cmdkTitle: 'Command Palette',
  cmdkPlaceholder: 'Search chats and messages',
  cmdkSearchAria: 'Search commands, models, pages, sessions, or skills',
  cmdkClearSearchAria: 'Clear search',
  cmdkCloseAria: 'Close command palette',
  cmdkResultsAria: 'Command results',
  cmdkEmptyResult: (query: string) => `No commands or sessions matching "${query}"`,
  cmdkSearchLoading: 'Searching messages…',
  cmdkSearchError: 'Failed to search messages. Try again.',
  cmdkSearchRetry: 'Retry',

  cmdkGroupAgentHub: 'AgentHub',
  cmdkGroupWorkstation: 'Workstations',
  cmdkGroupPages: 'Pages',
  cmdkGroupActions: 'Actions',
  cmdkGroupModels: 'Models & Providers',
  cmdkGroupSessions: 'Sessions',
  cmdkGroupMessages: 'Message matches',
  cmdkGroupSkills: 'Skills',

  cmdkOpenAllChats: 'Open all conversations',
  cmdkOpenUsageInsights: 'View multi-host usage & insights (Settings)',
  cmdkOpenLocalRunner: 'Manage local osmat-runner status (Settings)',

  cmdkOpenSkillsMemory: 'Open in sidebar: Skills & Long-Term Memory',
  cmdkSkillsCountBadge: (count: number) => `${count} ${count === 1 ? 'skill' : 'skills'}`,
  cmdkOpenDevices: 'Open in sidebar: Workstations & Device Synergy (AgentHub)',

  cmdkNewBlankChat: 'New blank conversation (focus composer)',
  cmdkSwitchTierPi: 'Switch to: Strong Model · Minimal Pi Tier',
  cmdkSwitchTierOmo: 'Switch to: Lightweight Model · Guarded OMO Tier',
  cmdkOpenCheckpoints: 'View file checkpoints & one-click rollback',
  cmdkCompactContext: 'Compact conversation context (/compact)',
  cmdkToggleThemeLabel: (theme: 'dark' | 'light') =>
    `Toggle light/dark theme (Current: ${theme === 'dark' ? 'Dark' : 'Light'})`,
  cmdkRefreshGateway: 'Refresh workstation & session status',
  cmdkRefreshLocal: 'Resync control plane & device status',
  cmdkOpenSettings: 'Open system & gateway settings',
  cmdkKeyboardShortcuts: 'Keyboard Shortcuts',
  cmdkFindInChat: 'Find in current conversation',
  cmdkForkCurrentSession: 'Fork current session',
  cmdkExportMarkdown: 'Export current session as Markdown (.md)',
  cmdkExportJson: 'Export current session as JSON (.json)',
  cmdkCopyMarkdown: 'Copy current session as Markdown',
  cmdkExportHtml: 'Export current session as HTML (.html)',
  cmdkExportPrintPdf: 'Print current session or save as PDF',
  cmdkExportPng: 'Export current session as PNG image (.png)',

  cmdkBadgeArchived: 'Archived',
  cmdkBadgePinned: 'Pinned',
  cmdkBadgeEnabled: 'Enabled',
  cmdkBadgeDisabled: 'Disabled',
  cmdkBadgeCurrent: 'Current',
  cmdkBadgeProvider: 'Provider',
  cmdkSwitchModelLabel: (name: string) => `Switch model: ${name}`,
  cmdkSwitchProfileLabel: (name: string) => `Switch provider: ${name}`,
  cmdkToggleSkillLabel: (enabled: boolean, name: string) =>
    `${enabled ? 'Disable skill' : 'Enable skill'}: ${name}`,

  // File Checkpoints Modal
  checkpointsTitle: 'File Checkpoints & Rollback',
  checkpointsSubtitle: 'Automatic snapshots taken before workspace file edits, with diff preview and lossless one-click restore',
  checkpointsCloseAria: 'Close file checkpoints dialog',
  checkpointsScopeSession: (count: number) => `Current session (${count})`,
  checkpointsScopeAll: (count: number) => `All checkpoints (${count})`,
  checkpointsDiffLoading: 'Loading file diffs…',
  checkpointsDiffRetry: 'Failed to load diffs. Click to retry.',
  checkpointsEmptyTitle: 'No file checkpoints available',
  checkpointsEmptyDesc: 'When an agent writes or edits files, pre-edit snapshots and diff patches are recorded here automatically.',
  checkpointsRolledBack: 'Rolled back',
  checkpointsRestored: 'Restored',
  checkpointsRollingBack: 'Rolling back…',
  checkpointsRollbackBtn: 'Rollback file',

  // Keyboard Shortcuts Modal (Ctrl/Cmd+/)
  shortcutsTitle: 'Keyboard Shortcuts',
  shortcutsSearchPlaceholder: 'Search shortcuts, actions, or keys (EN / 中文)…',
  shortcutsSearchAria: 'Search keyboard shortcuts',
  shortcutsClearSearchAria: 'Clear search',
  shortcutsCloseAria: 'Close keyboard shortcuts dialog',
  shortcutsListAria: 'Keyboard shortcuts list',
  shortcutsEmptyResult: (query: string) => `No shortcuts matching "${query}"`,
  shortcutsResetAll: 'Reset all',
  shortcutsResetRowAria: (label: string) => `Reset "${label}" to default shortcut`,
  shortcutsRecordingPrompt: 'Press new shortcut (Esc to cancel)',
  shortcutsRecordAria: (label: string, binding: string) => `Customize "${label}" shortcut, current: ${binding}`,
  shortcutsToggleAria: (label: string, enabled: boolean) => `${enabled ? 'Disable' : 'Enable'} "${label}" shortcut`,
  shortcutsDisabledBadge: 'Disabled',
  shortcutsConflictAlert: (combo: string, existingLabel: string) =>
    `${combo} is already assigned to "${existingLabel}". Press another combination.`,
  shortcutsConflictActionAlert: (combo: string, existingLabel: string) =>
    `${combo} is already assigned to "${existingLabel}". Rebind or disable it first.`,
  shortcutsInvalidCombo: 'Include a modifier (Ctrl/Cmd/Alt) or use a function key (F1–F12).',
} as const;
