/**
 * Pure client-side restore state classification and runtime preview guards (`settingsBackupRestoreState.ts`).
 * - Classifies dry-run and apply failures into distinct alert kinds (`validation`, `transport`, `uncertain_apply`, `refresh_partial`).
 * - Strictly validates `ConfigRestorePreview` payloads before rendering or confirming a restore.
 * Author: Tanner
 */
import {
  isPlainRecord,
  type ConfigBackupValidationIssue as BackupValidationIssue,
  type ConfigRestorePreview as BackupRestorePreview,
  type DomainDiffSummary,
} from '@osmat/protocol';

export type BackupRestoreAlertKind =
  | 'validation'
  | 'transport'
  | 'uncertain_apply'
  | 'refresh_partial';

export interface BackupRestoreAlert {
  kind: BackupRestoreAlertKind;
  tone: 'error' | 'warn';
  role: 'alert' | 'status';
  titleEn: string;
  titleZh: string;
  detailEn?: string;
  detailZh?: string;
  issues?: BackupValidationIssue[];
}

export interface RestoreHttpResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown> | null;
}

const VALIDATION_TITLE_EN = 'Backup validation failed (no files modified)';
const VALIDATION_TITLE_ZH = '备份校验未通过（未修改任何文件）';

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isDomainDiffSummary(value: unknown): value is DomainDiffSummary {
  if (!isPlainRecord(value)) return false;
  return (
    isNonNegativeFiniteNumber(value.added) &&
    isNonNegativeFiniteNumber(value.updated) &&
    isNonNegativeFiniteNumber(value.unchanged) &&
    isNonNegativeFiniteNumber(value.removed)
  );
}

function isPreviewWarning(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.code === 'string' &&
    typeof value.message === 'string' &&
    typeof value.messageZh === 'string' &&
    (value.path === undefined || typeof value.path === 'string')
  );
}

export function isConfigRestorePreview(value: unknown): value is BackupRestorePreview {
  if (!isPlainRecord(value)) return false;
  if (typeof value.schemaVersion !== 'number' || !Number.isFinite(value.schemaVersion)) return false;
  if (value.mode !== 'merge' && value.mode !== 'replace') return false;
  if (typeof value.secretsIncluded !== 'boolean') return false;
  if (value.exportedAt !== undefined && typeof value.exportedAt !== 'string') return false;
  if (value.serverVersion !== undefined && typeof value.serverVersion !== 'string') return false;
  if (value.dryRun !== undefined && typeof value.dryRun !== 'boolean') return false;

  const summary = value.summary;
  if (!isPlainRecord(summary)) return false;
  if (!isStringArray(summary.settingsChangedFields)) return false;
  if (!isDomainDiffSummary(summary.modelProfiles)) return false;
  if (!isDomainDiffSummary(summary.mcpServers)) return false;
  if (!isDomainDiffSummary(summary.commands)) return false;
  if (typeof summary.uiPreferencesIncluded !== 'boolean') return false;

  if (!isStringArray(value.redactedFields)) return false;
  if (!Array.isArray(value.warnings) || !value.warnings.every(isPreviewWarning)) return false;

  return true;
}

function extractValidationIssues(raw: unknown): BackupValidationIssue[] {
  if (!Array.isArray(raw)) return [];
  const issues: BackupValidationIssue[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const message = typeof item.message === 'string' ? item.message.trim() : '';
    const messageZh = typeof item.messageZh === 'string' ? item.messageZh.trim() : '';
    if (!message && !messageZh) continue;
    issues.push({
      code: typeof item.code === 'string' && item.code.trim() ? item.code : 'VALIDATION_ERROR',
      path: typeof item.path === 'string' && item.path.trim() ? item.path : '$',
      message: message || messageZh,
      messageZh: messageZh || message,
    });
  }
  return issues;
}

export function createValidationAlert(issues: BackupValidationIssue[]): BackupRestoreAlert {
  return {
    kind: 'validation',
    tone: 'error',
    role: 'alert',
    titleEn: VALIDATION_TITLE_EN,
    titleZh: VALIDATION_TITLE_ZH,
    issues,
  };
}

export function createInvalidPreviewAlert(): BackupRestoreAlert {
  return {
    kind: 'transport',
    tone: 'error',
    role: 'alert',
    titleEn: 'Invalid restore preview response',
    titleZh: '恢复预览响应无效',
    detailEn: 'The server returned an incomplete restore preview. No files were modified; please retry or check server compatibility.',
    detailZh: '服务端返回的恢复预览数据不完整，未修改任何文件，请重试或检查服务端版本。',
  };
}

export function createPartialRefreshAlert(): BackupRestoreAlert {
  return {
    kind: 'refresh_partial',
    tone: 'warn',
    role: 'status',
    titleEn: 'Restore succeeded, but refreshing settings failed',
    titleZh: '配置已恢复，但刷新状态失败',
    detailEn: 'Your backup was applied on the server, but reloading settings or commands failed. Refresh the page to load the latest state.',
    detailZh: '服务端已完成配置恢复，但重新加载设置或命令列表失败。请刷新页面以同步最新状态。',
  };
}

export function classifyRestoreFailure(
  phase: 'dryRun' | 'apply',
  res: RestoreHttpResponse,
): BackupRestoreAlert {
  const data = isPlainRecord(res.data) ? res.data : null;
  const parsedIssues = extractValidationIssues(data?.issues);
  const isExplicitRollback = data?.error === 'restore_write_failed';
  const isConfirmedValidationStatus =
    res.status >= 400 &&
    res.status < 500 &&
    data !== null &&
    (parsedIssues.length > 0 || res.status === 400 || res.status === 413 || res.status === 422);

  if (isExplicitRollback || isConfirmedValidationStatus) {
    if (parsedIssues.length > 0) {
      return createValidationAlert(parsedIssues);
    }
    const fallbackCode = typeof data?.error === 'string' && data.error.trim()
      ? data.error
      : (phase === 'dryRun' ? 'RESTORE_PREVIEW_FAILED' : 'RESTORE_FAILED');
    const messageEn = typeof data?.message === 'string' && data.message.trim()
      ? data.message
      : (phase === 'dryRun' ? 'Failed to validate backup file.' : 'Restore failed without modifying files.');
    const messageZh = typeof data?.messageZh === 'string' && data.messageZh.trim()
      ? data.messageZh
      : (phase === 'dryRun' ? '备份文件校验失败，请检查文件格式。' : '恢复配置失败，未修改任何文件。');
    return createValidationAlert([{
      code: fallbackCode,
      path: '$',
      message: messageEn,
      messageZh,
    }]);
  }

  if (phase === 'apply') {
    if (res.status === 0) {
      return {
        kind: 'uncertain_apply',
        tone: 'warn',
        role: 'alert',
        titleEn: 'Restore status uncertain',
        titleZh: '恢复结果未确认',
        detailEn: 'The connection was lost or timed out before the server confirmed the restore. Changes may have been applied; refresh settings before retrying.',
        detailZh: '网络连接中断或请求超时，未能收到服务端确认。配置可能已经写入，请先刷新设置核对状态后再决定是否重试。',
      };
    }
    return {
      kind: 'uncertain_apply',
      tone: 'warn',
      role: 'alert',
      titleEn: 'Restore status uncertain',
      titleZh: '恢复结果未确认',
      detailEn: `The server returned an unexpected response (HTTP ${res.status}) and could not confirm whether changes were applied. Refresh settings before retrying.`,
      detailZh: `服务端返回异常响应（HTTP ${res.status}），无法确认恢复是否已生效。请先刷新设置核对状态后再决定是否重试。`,
    };
  }

  if (res.status === 0) {
    return {
      kind: 'transport',
      tone: 'error',
      role: 'alert',
      titleEn: 'Unable to reach server for preview',
      titleZh: '无法连接服务端进行预览',
      detailEn: 'The network connection failed or timed out before previewing the backup. Check your connection and try again.',
      detailZh: '网络连接失败或请求超时，未能完成备份预览。请检查网络连接后重试。',
    };
  }

  return {
    kind: 'transport',
    tone: 'error',
    role: 'alert',
    titleEn: 'Server error during preview',
    titleZh: '预览备份时服务端返回错误',
    detailEn: `The server returned an unexpected response (HTTP ${res.status}) while previewing the backup. Please retry or check server status.`,
    detailZh: `预览备份时服务端返回异常响应（HTTP ${res.status}），请稍后重试或检查服务状态。`,
  };
}
