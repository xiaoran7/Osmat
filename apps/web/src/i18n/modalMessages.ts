/**
 * Osmat — Bilingual (`zh` / `en`) Copy for CommandPaletteModal & CheckpointsModal.
 * Split from `messages.ts` to keep every source module well below the 800-line limit.
 * Author: Tanner
 */

export const MODAL_MESSAGES_ZH = {
  // Command Palette (Ctrl+K)
  cmdkTitle: '全局命令面板',
  cmdkPlaceholder: '跳转页面、检索会话、启停技能或执行操作…',
  cmdkSearchAria: '搜索命令、页面、会话或技能',
  cmdkCloseAria: '关闭命令面板',
  cmdkResultsAria: '命令结果列表',
  cmdkEmptyResult: (query: string) => `未找到与 "${query}" 匹配的命令或会话`,

  cmdkGroupAgentHub: 'AgentHub',
  cmdkGroupWorkstation: '工作站',
  cmdkGroupPages: '页面',
  cmdkGroupActions: '操作',
  cmdkGroupSessions: '会话',
  cmdkGroupMessages: '消息匹配',
  cmdkGroupSkills: '技能',

  cmdkOpenAllChats: '打开全部对话',
  cmdkOpenUsageInsights: '查看多机用量统计与能力洞察（设置）',
  cmdkOpenLocalRunner: '管理本机 osmat-runner 执行器状态（设置）',
  cmdkRemoteSessionLabel: (title: string) => `远端会话：${title}`,

  cmdkOverviewGateway: '打开右侧概览栏 (文件 / 变更 / 工作站远控)',
  cmdkOverviewMobile: '打开右侧概览栏 (变更 / 文件 / 电脑与设备)',
  cmdkOverviewDesktop: '打开右侧概览栏 (文件 / 变更 / 技能与记忆)',
  cmdkOpenSkillsMemory: '在侧栏打开：技能与长期记忆',
  cmdkSkillsCountBadge: (count: number) => `${count} 技能`,
  cmdkOpenDevices: '在侧栏打开：电脑工作站与设备协同 (AgentHub)',

  cmdkNewBlankChat: '新建空白对话（直接聚焦输入框）',
  cmdkSwitchTierPi: '切换为：强模型 · Pi 极简分层',
  cmdkSwitchTierOmo: '切换为：弱模型 · OMO 护栏分层',
  cmdkOpenCheckpoints: '查看文件检查点与一键回滚',
  cmdkToggleThemeLabel: (theme: 'dark' | 'light') =>
    `切换明暗主题（当前：${theme === 'dark' ? '深色' : '浅色'}）`,
  cmdkRefreshGateway: '刷新工作站与会话状态',
  cmdkRefreshLocal: '重新同步控制面与端侧状态',
  cmdkOpenSettings: '打开系统与网关设置',
  cmdkKeyboardShortcuts: '查看快捷键列表',
  cmdkFindInChat: '在当前对话中搜索关键词',
  cmdkExportMarkdown: '导出当前会话为 Markdown (.md)',
  cmdkExportJson: '导出当前会话为 JSON (.json)',
  cmdkCopyMarkdown: '复制当前会话为 Markdown',
  exportMenuAria: '导出会话',
  exportJson: '导出 JSON',
  copyAsMarkdown: '复制为 Markdown',

  cmdkBadgeArchived: '已归档',
  cmdkBadgePinned: '已置顶',
  cmdkBadgeEnabled: '已启用',
  cmdkBadgeDisabled: '已停用',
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
} as const;

export const MODAL_MESSAGES_EN = {
  // Command Palette (Ctrl+K)
  cmdkTitle: 'Command Palette',
  cmdkPlaceholder: 'Jump to a page, search sessions, toggle skills, or run actions…',
  cmdkSearchAria: 'Search commands, pages, sessions, or skills',
  cmdkCloseAria: 'Close command palette',
  cmdkResultsAria: 'Command results',
  cmdkEmptyResult: (query: string) => `No commands or sessions matching "${query}"`,

  cmdkGroupAgentHub: 'AgentHub',
  cmdkGroupWorkstation: 'Workstations',
  cmdkGroupPages: 'Pages',
  cmdkGroupActions: 'Actions',
  cmdkGroupSessions: 'Sessions',
  cmdkGroupMessages: 'Message matches',
  cmdkGroupSkills: 'Skills',

  cmdkOpenAllChats: 'Open all conversations',
  cmdkOpenUsageInsights: 'View multi-host usage & insights (Settings)',
  cmdkOpenLocalRunner: 'Manage local osmat-runner status (Settings)',
  cmdkRemoteSessionLabel: (title: string) => `Remote session: ${title}`,

  cmdkOverviewGateway: 'Open context panel (Files / Changes / Workstation Remote)',
  cmdkOverviewMobile: 'Open context panel (Changes / Files / PC & Devices)',
  cmdkOverviewDesktop: 'Open context panel (Files / Changes / Skills & Memory)',
  cmdkOpenSkillsMemory: 'Open in sidebar: Skills & Long-Term Memory',
  cmdkSkillsCountBadge: (count: number) => `${count} ${count === 1 ? 'skill' : 'skills'}`,
  cmdkOpenDevices: 'Open in sidebar: Workstations & Device Synergy (AgentHub)',

  cmdkNewBlankChat: 'New blank conversation (focus composer)',
  cmdkSwitchTierPi: 'Switch to: Strong Model · Minimal Pi Tier',
  cmdkSwitchTierOmo: 'Switch to: Lightweight Model · Guarded OMO Tier',
  cmdkOpenCheckpoints: 'View file checkpoints & one-click rollback',
  cmdkToggleThemeLabel: (theme: 'dark' | 'light') =>
    `Toggle light/dark theme (Current: ${theme === 'dark' ? 'Dark' : 'Light'})`,
  cmdkRefreshGateway: 'Refresh workstation & session status',
  cmdkRefreshLocal: 'Resync control plane & device status',
  cmdkOpenSettings: 'Open system & gateway settings',
  cmdkKeyboardShortcuts: 'Keyboard Shortcuts',
  cmdkFindInChat: 'Find in current conversation',
  cmdkExportMarkdown: 'Export current session as Markdown (.md)',
  cmdkExportJson: 'Export current session as JSON (.json)',
  cmdkCopyMarkdown: 'Copy current session as Markdown',
  exportMenuAria: 'Export session',
  exportJson: 'Export JSON',
  copyAsMarkdown: 'Copy as Markdown',

  cmdkBadgeArchived: 'Archived',
  cmdkBadgePinned: 'Pinned',
  cmdkBadgeEnabled: 'Enabled',
  cmdkBadgeDisabled: 'Disabled',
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
} as const;
