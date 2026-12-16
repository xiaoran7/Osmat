import type { HarnessMode } from '@osmat/protocol';

const autoPermission = {
  id: 'auto', harnessMode: 'auto', zh: '自动模式', en: 'Auto Mode', shortEn: 'Auto Mode',
  descZh: '常规操作自动执行，需要授权时询问', descEn: 'Run routine actions and ask when authorization is needed',
} as const;

export const COMPOSER_PERMISSIONS = [
  autoPermission,
  {
    id: 'bypassPermissions', harnessMode: 'pi-sovereign', zh: '跳过审批', en: 'Bypass Permissions', shortEn: 'Bypass',
    descZh: '直接执行命令和修改文件，仅用于可信环境', descEn: 'Run commands and edits without asking. Use only in trusted environments.',
  },
] as const;

export type ComposerPermission = typeof COMPOSER_PERMISSIONS[number]['id'];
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
  return mode === 'bypassPermissions'
    ? { permission_mode: 'bypassPermissions', sandbox: 'danger-full-access', approval_policy: 'never' }
    : { permission_mode: 'acceptEdits', sandbox: 'workspace-write', approval_policy: 'on-request' };
}
