export const COMPOSER_PERMISSIONS = [
  {
    id: 'auto', zh: '自动模式', en: 'Auto Mode', shortEn: 'Auto Mode',
    descZh: '常规操作自动执行，需要授权时询问', descEn: 'Run routine actions and ask when authorization is needed',
  },
  {
    id: 'bypassPermissions', zh: '跳过审批', en: 'Bypass Permissions', shortEn: 'Bypass',
    descZh: '直接执行命令和修改文件，仅用于可信环境', descEn: 'Run commands and edits without asking. Use only in trusted environments.',
  },
] as const;

export type ComposerPermission = typeof COMPOSER_PERMISSIONS[number]['id'];

export function composerPermission(mode: ComposerPermission) {
  return COMPOSER_PERMISSIONS[mode === 'bypassPermissions' ? 1 : 0];
}

export function remotePermissionSettings(mode: ComposerPermission = 'auto') {
  return mode === 'bypassPermissions'
    ? { permission_mode: 'bypassPermissions', sandbox: 'danger-full-access', approval_policy: 'never' }
    : { permission_mode: 'acceptEdits', sandbox: 'workspace-write', approval_policy: 'on-request' };
}
