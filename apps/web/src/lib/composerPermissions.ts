import {
  normalizeAutoApproveSettings,
  type AutoApproveCategory,
  type AutoApproveSettings,
  type HarnessMode,
} from '@osmat/protocol';

const strictPermission = {
  id: 'strict', harnessMode: 'omo-guarded', zh: '严格模式', en: 'Strict Mode', shortEn: 'Strict',
  descZh: '所有写入、删除与命令执行前均需确认', descEn: 'Require confirmation before edits, deletes, and shell commands',
} as const;

const autoPermission = {
  id: 'auto', harnessMode: 'auto', zh: '自动模式', en: 'Auto Mode', shortEn: 'Auto Mode',
  descZh: '按下方分类开关自动放行，高风险操作始终询问', descEn: 'Auto-approve enabled categories; always ask on high-risk actions',
} as const;

export const COMPOSER_PERMISSIONS = [
  strictPermission,
  autoPermission,
  {
    id: 'bypassPermissions', harnessMode: 'pi-sovereign', zh: '跳过审批', en: 'Bypass Permissions', shortEn: 'Bypass',
    descZh: '直接执行命令和修改文件，仅用于可信环境', descEn: 'Run commands and edits without asking. Use only in trusted environments.',
  },
] as const;

export type ComposerPermission = typeof COMPOSER_PERMISSIONS[number]['id'];

export interface AutoApproveCategoryItem {
  key: AutoApproveCategory;
  zh: string;
  en: string;
  helpZh: string;
  helpEn: string;
}

export const AUTO_APPROVE_CATEGORIES: ReadonlyArray<AutoApproveCategoryItem> = [
  {
    key: 'readOnlyFiles',
    zh: '只读文件',
    en: 'Read-only files',
    helpZh: '自动放行读取、列目录、搜索与代码大纲等只读文件工具。',
    helpEn: 'Auto-approve file reads, listings, search, and code outline tools.',
  },
  {
    key: 'workspaceEdits',
    zh: '工作区编辑',
    en: 'Workspace edits',
    helpZh: '自动放行 write_file 与 edit_file；删除文件仍需确认。',
    helpEn: 'Auto-approve write_file and edit_file; file deletions still require confirmation.',
  },
  {
    key: 'safeShellCommands',
    zh: '安全命令',
    en: 'Safe shell commands',
    helpZh: '自动放行常规测试与构建命令；高风险及灾难性命令始终需确认。',
    helpEn: 'Auto-approve routine shell commands; high-risk and catastrophic commands always prompt.',
  },
  {
    key: 'webAccess',
    zh: '联网访问',
    en: 'Web access',
    helpZh: '自动放行 web_search 与 web_fetch 网页检索与抓取。',
    helpEn: 'Auto-approve web_search and web_fetch requests.',
  },
  {
    key: 'mcpTools',
    zh: 'MCP 工具',
    en: 'MCP tools',
    helpZh: '自动放行本地与 Magpie MCP 服务器工具调用。',
    helpEn: 'Auto-approve local and Magpie MCP server tool calls.',
  },
];

export function countEnabledAutoApprove(raw?: Partial<AutoApproveSettings> | null): number {
  const normalized = normalizeAutoApproveSettings(raw);
  return AUTO_APPROVE_CATEGORIES.reduce((count, item) => count + (normalized[item.key] ? 1 : 0), 0);
}

export interface RemoteComposerChoice {
  model: string;
  effort: string;
  permissionMode: ComposerPermission;
  custom?: boolean;
}
export type SharedComposer = Partial<RemoteComposerChoice> & { revision: number };

export const DEFAULT_PERMISSION = 'bypassPermissions' satisfies ComposerPermission;

export function composerPermission(mode: unknown) {
  return COMPOSER_PERMISSIONS.find(item => item.id === (mode || DEFAULT_PERMISSION)) ?? autoPermission;
}

export function localComposerPermission(mode: HarnessMode) {
  return COMPOSER_PERMISSIONS.find(item => item.harnessMode === mode) ?? autoPermission;
}

export function remotePermissionSettings(mode: ComposerPermission = DEFAULT_PERMISSION) {
  if (mode === 'bypassPermissions') {
    return { permission_mode: 'bypassPermissions', sandbox: 'danger-full-access', approval_policy: 'never' };
  }
  if (mode === 'strict') {
    return { permission_mode: 'default', sandbox: 'workspace-write', approval_policy: 'untrusted' };
  }
  return { permission_mode: 'acceptEdits', sandbox: 'workspace-write', approval_policy: 'on-request' };
}
