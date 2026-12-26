/**
 * Osmat Versioned Config Backup & Previewed Restore Card (`SettingsBackupCard.tsx`).
 * - Exports `osmat.backup.v1` JSON bundles with default secret redaction and explicit opt-in credential export.
 * - Previews restore changes via `POST /v1/config/restore` (`dryRun: true`) before applying atomically.
 * - Excludes IndexedDB wallpaper blobs and redacts client `ntfyToken` by default.
 * Author: Tanner
 */
import { useRef, useState, type ChangeEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { fetchProductJson, resolveHubApiUrl } from '../state/productApiClient';
import {
  DEFAULT_UI_PREFS,
  type OsmatUiPreferences,
  type UpdateUiPrefsFn,
} from '../state/uiPreferences';
import type { OsmatProductStore } from '../types/product';
import {
  IconAlertFence,
  IconCheck,
  IconDownload,
  IconRestore,
  IconShieldKey,
} from './Icons';
import {
  SegmentedControl,
  SettingsDivider,
  SettingsFieldRow,
  SettingsSection,
  SettingsSwitchRow,
} from './Primitives';

export const REDACTED_SECRET_PLACEHOLDER = '[REDACTED]';
export type RestoreMode = 'merge' | 'replace';

export interface BackupValidationIssue {
  code: string;
  path: string;
  message: string;
  messageZh: string;
}

export interface DomainDiffSummary {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
}

export interface BackupRestorePreview {
  schemaVersion: number;
  exportedAt: string;
  serverVersion: string;
  secretsIncluded: boolean;
  mode: RestoreMode;
  dryRun: boolean;
  summary: {
    settingsChangedFields: string[];
    modelProfiles: DomainDiffSummary;
    mcpServers: DomainDiffSummary;
    commands: DomainDiffSummary;
    uiPreferencesIncluded: boolean;
  };
  redactedFields: string[];
  warnings: Array<{ code: string; path?: string; message: string; messageZh: string }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Produces a portable declarative snapshot of client UI preferences:
 * - Excludes IndexedDB wallpaper blobs (`hasStoredBlob: false`, `mediaRevision: ''`)
 * - Redacts `notifications.ntfyToken` unless `includeSecrets` is explicitly true
 */
export function sanitizeUiPrefsForBackup(
  prefs: OsmatUiPreferences,
  includeSecrets: boolean,
): Record<string, unknown> {
  const hasExternalUrl = Boolean(prefs.background.mediaExternalUrl?.trim());
  const background = {
    ...prefs.background,
    hasStoredBlob: false,
    mediaRevision: '',
    ...(prefs.background.mode === 'media' && !hasExternalUrl
      ? { mode: 'none' as const, mediaKind: null }
      : {}),
  };
  const rawToken = (prefs.notifications.ntfyToken ?? '').trim();
  const notifications = {
    ...prefs.notifications,
    ntfyToken: !rawToken ? '' : includeSecrets ? rawToken : REDACTED_SECRET_PLACEHOLDER,
  };
  return {
    locale: prefs.locale,
    surfaceStyle: prefs.surfaceStyle,
    accent: prefs.accent,
    paletteVer: prefs.paletteVer,
    pureBlack: prefs.pureBlack,
    textSize: prefs.textSize,
    background,
    notifications,
    chat: { ...prefs.chat },
    ...(prefs.crossDevice ? { crossDevice: { ...prefs.crossDevice } } : {}),
  };
}

/**
 * Applies validated `uiPreferences` from a backup bundle onto current client preferences.
 * Preserves local `ntfyToken` in `merge` mode when incoming token is redacted or empty.
 */
export function mergeRestoredUiPrefs(
  prev: OsmatUiPreferences,
  incoming: Record<string, unknown>,
  mode: RestoreMode,
): OsmatUiPreferences {
  const base = mode === 'replace' ? DEFAULT_UI_PREFS : prev;
  const rawBg = isPlainRecord(incoming.background) ? incoming.background : {};
  const rawNotif = isPlainRecord(incoming.notifications) ? incoming.notifications : {};
  const rawChat = isPlainRecord(incoming.chat) ? incoming.chat : {};
  const rawCross = isPlainRecord(incoming.crossDevice) ? incoming.crossDevice : {};

  const incomingToken = typeof rawNotif.ntfyToken === 'string' ? rawNotif.ntfyToken.trim() : '';
  const isRedactedToken = !incomingToken || incomingToken === REDACTED_SECRET_PLACEHOLDER;
  const resolvedNtfyToken = isRedactedToken
    ? (mode === 'merge' ? prev.notifications.ntfyToken : '')
    : incomingToken;

  const incomingBgMode = typeof rawBg.mode === 'string' ? rawBg.mode : base.background.mode;
  const incomingExtUrl = typeof rawBg.mediaExternalUrl === 'string' ? rawBg.mediaExternalUrl : base.background.mediaExternalUrl;
  const safeBgMode = incomingBgMode === 'media' && !incomingExtUrl.trim() ? 'none' : incomingBgMode;

  return {
    ...base,
    ...(incoming.locale === 'zh' || incoming.locale === 'en' ? { locale: incoming.locale } : {}),
    ...(incoming.surfaceStyle === 'solid' || incoming.surfaceStyle === 'acrylic' || incoming.surfaceStyle === 'liquid'
      ? { surfaceStyle: incoming.surfaceStyle }
      : {}),
    ...(typeof incoming.accent === 'string' ? { accent: incoming.accent as OsmatUiPreferences['accent'] } : {}),
    ...(typeof incoming.pureBlack === 'boolean' ? { pureBlack: incoming.pureBlack } : {}),
    ...(incoming.textSize === 'small' || incoming.textSize === 'default' || incoming.textSize === 'large' || incoming.textSize === 'largest'
      ? { textSize: incoming.textSize }
      : {}),
    background: {
      ...base.background,
      ...(rawBg as Partial<OsmatUiPreferences['background']>),
      mode: safeBgMode as OsmatUiPreferences['background']['mode'],
      hasStoredBlob: false,
      mediaRevision: '',
    },
    notifications: {
      ...base.notifications,
      ...(rawNotif as Partial<OsmatUiPreferences['notifications']>),
      ntfyToken: resolvedNtfyToken,
    },
    chat: {
      ...base.chat,
      ...(rawChat as Partial<OsmatUiPreferences['chat']>),
    },
    crossDevice: {
      ...(base.crossDevice ?? DEFAULT_UI_PREFS.crossDevice!),
      ...(rawCross as Partial<NonNullable<OsmatUiPreferences['crossDevice']>>),
    },
  };
}

function formatBackupFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `osmat-config-backup-${stamp}.json`;
}

function formatDiffCounts(diff: DomainDiffSummary, isEn: boolean): string {
  const parts: string[] = [];
  if (diff.added > 0) parts.push(isEn ? `+${diff.added} new` : `+${diff.added} 新增`);
  if (diff.updated > 0) parts.push(isEn ? `${diff.updated} updated` : `${diff.updated} 更新`);
  if (diff.removed > 0) parts.push(isEn ? `-${diff.removed} removed` : `-${diff.removed} 移除`);
  if (parts.length === 0) {
    return diff.unchanged > 0
      ? (isEn ? `${diff.unchanged} unchanged` : `${diff.unchanged} 无变化`)
      : (isEn ? '0 items' : '0 项');
  }
  return parts.join(' · ');
}

export function SettingsBackupCard({
  store,
  prefs,
  updateUiPrefs,
}: {
  store: OsmatProductStore;
  prefs: OsmatUiPreferences;
  updateUiPrefs: UpdateUiPrefsFn;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('merge');
  const [selectedFileName, setSelectedFileName] = useState('');
  const [pendingBundle, setPendingBundle] = useState<Record<string, unknown> | null>(null);
  const [preview, setPreview] = useState<BackupRestorePreview | null>(null);
  const [issues, setIssues] = useState<BackupValidationIssue[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [applying, setApplying] = useState(false);

  const handleExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const path = includeSecrets ? '/v1/config/backup?includeSecrets=true' : '/v1/config/backup';
      const res = await fetchProductJson(resolveHubApiUrl(path), { method: 'GET' }, 10_000);
      if (!res.ok || !res.data || res.data.$schema !== 'osmat.backup.v1') {
        const msg = typeof res.data?.message === 'string'
          ? res.data.message
          : (isEn ? 'Unable to export configuration from server.' : '无法从服务端导出配置备份。');
        store.pushToast(msg);
        return;
      }
      const bundle = {
        ...res.data,
        uiPreferences: sanitizeUiPrefsForBackup(prefs, includeSecrets),
      };
      const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = formatBackupFilename();
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      store.pushToast(
        includeSecrets
          ? (isEn ? 'Exported config backup (includes credentials — keep secure)' : '已导出配置备份（含凭据，请妥善保管）')
          : (isEn ? 'Exported redacted config backup' : '已导出脱敏配置备份'),
      );
    } finally {
      setExporting(false);
    }
  };

  const runDryRunPreview = async (bundle: Record<string, unknown>, mode: RestoreMode) => {
    setPreviewing(true);
    setIssues([]);
    setPreview(null);
    try {
      const res = await fetchProductJson(
        resolveHubApiUrl('/v1/config/restore'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bundle, dryRun: true, mode }),
        },
        10_000,
      );
      if (!res.ok || !res.data?.ok) {
        const rawIssues = Array.isArray(res.data?.issues) ? (res.data.issues as BackupValidationIssue[]) : [];
        if (rawIssues.length > 0) {
          setIssues(rawIssues);
        } else {
          setIssues([{
            code: String(res.data?.error ?? 'RESTORE_PREVIEW_FAILED'),
            path: '$',
            message: typeof res.data?.message === 'string' ? res.data.message : 'Failed to validate backup file.',
            messageZh: typeof res.data?.messageZh === 'string' ? res.data.messageZh : '备份文件校验失败，请检查文件格式。',
          }]);
        }
        return;
      }
      setPreview(res.data.preview as BackupRestorePreview);
    } finally {
      setPreviewing(false);
    }
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setSelectedFileName(file.name);
    setIssues([]);
    setPreview(null);
    setPendingBundle(null);

    if (file.size > 1_048_576) {
      setIssues([{
        code: 'PAYLOAD_TOO_LARGE',
        path: '$',
        message: 'Backup file exceeds the 1 MiB size limit.',
        messageZh: '备份文件超过 1 MiB 大小限制。',
      }]);
      return;
    }

    let parsed: unknown;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch {
      setIssues([{
        code: 'INVALID_JSON',
        path: '$',
        message: 'Selected file is not valid JSON.',
        messageZh: '所选文件不是有效的 JSON 格式。',
      }]);
      return;
    }

    if (!isPlainRecord(parsed)) {
      setIssues([{
        code: 'INVALID_BUNDLE_ROOT',
        path: '$',
        message: 'Backup file root must be a JSON object.',
        messageZh: '备份文件根节点必须是 JSON 对象。',
      }]);
      return;
    }

    setPendingBundle(parsed);
    await runDryRunPreview(parsed, restoreMode);
  };

  const handleModeChange = (nextMode: RestoreMode) => {
    setRestoreMode(nextMode);
    if (pendingBundle) {
      void runDryRunPreview(pendingBundle, nextMode);
    }
  };

  const handleCancelRestore = () => {
    setSelectedFileName('');
    setPendingBundle(null);
    setPreview(null);
    setIssues([]);
  };

  const handleConfirmRestore = async () => {
    if (!pendingBundle || !preview || applying) return;
    setApplying(true);
    setIssues([]);
    try {
      const res = await fetchProductJson(
        resolveHubApiUrl('/v1/config/restore'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bundle: pendingBundle, dryRun: false, mode: restoreMode }),
        },
        15_000,
      );
      if (!res.ok || !res.data?.ok) {
        const rawIssues = Array.isArray(res.data?.issues) ? (res.data.issues as BackupValidationIssue[]) : [];
        setIssues(rawIssues.length > 0 ? rawIssues : [{
          code: String(res.data?.error ?? 'RESTORE_FAILED'),
          path: '$',
          message: typeof res.data?.message === 'string' ? res.data.message : 'Restore failed.',
          messageZh: typeof res.data?.messageZh === 'string' ? res.data.messageZh : '恢复配置失败。',
        }]);
        return;
      }

      if (isPlainRecord(pendingBundle.uiPreferences)) {
        updateUiPrefs((prev) => mergeRestoredUiPrefs(prev, pendingBundle.uiPreferences as Record<string, unknown>, restoreMode));
      }
      await Promise.all([
        store.refreshBootstrap(),
        store.refreshCommands?.() ?? Promise.resolve(),
      ]);
      handleCancelRestore();
      store.pushToast(isEn ? 'Configuration restored successfully' : '配置备份已恢复并生效');
    } finally {
      setApplying(false);
    }
  };

  return (
    <SettingsSection title={isEn ? 'Backup & Restore' : '配置备份与恢复'}>
      <div className="ht-row ht-row-wrap">
        <span className="ht-icon-tile"><IconDownload size={15} /></span>
        <span className="ht-row-main">
          <span className="ht-row-title">{isEn ? 'Export Settings Bundle' : '导出配置备份'}</span>
          <span className="ht-row-detail">
            {isEn
              ? 'Exports providers, global MCP servers, custom commands, and UI preferences (excludes memory files & wallpapers)'
              : '导出模型服务商、全局 MCP、自定义斜杠命令与界面偏好（不含记忆文件与壁纸）'}
          </span>
        </span>
        <span className="ht-row-end">
          <button
            type="button"
            className="btn btn-primary btn-compact"
            disabled={exporting}
            onClick={() => { void handleExport(); }}
          >
            <IconDownload size={14} />
            <span>{exporting ? (isEn ? 'Exporting…' : '导出中…') : (isEn ? 'Export Settings' : '导出配置')}</span>
          </button>
        </span>
      </div>

      <SettingsDivider />

      <SettingsSwitchRow
        icon={<IconShieldKey size={15} />}
        title={isEn ? 'Include credentials in export' : '导出时包含明文凭据'}
        detail={
          isEn
            ? 'Off by default. Turn on only for personal device migration; exported JSON will include API keys and tokens.'
            : '默认关闭（自动脱敏）。仅在个人迁移设备时开启，开启后 JSON 将包含明文 API Key 与令牌。'
        }
        checked={includeSecrets}
        onChange={setIncludeSecrets}
      />

      {includeSecrets ? (
        <div className="settings-backup-notice is-warn" role="note">
          <IconAlertFence size={15} />
          <span>
            {isEn
              ? 'Security warning: exported JSON will contain plaintext API keys, gateway tokens, cookies, and notification tokens. Never share this file publicly.'
              : '安全提示：导出的 JSON 将包含明文 API Key、网关令牌、Cookie 与通知密钥，请勿公开分享或上传至公共仓库。'}
          </span>
        </div>
      ) : null}

      <SettingsDivider />

      <div className="ht-row ht-row-wrap">
        <span className="ht-icon-tile"><IconRestore size={15} /></span>
        <span className="ht-row-main">
          <span className="ht-row-title">{isEn ? 'Restore from Backup' : '从备份文件恢复'}</span>
          <span className="ht-row-detail">
            {selectedFileName
              ? (isEn ? `Selected: ${selectedFileName}` : `已选择：${selectedFileName}`)
              : (isEn ? 'Validates and previews changes before writing to disk' : '写入前先完整校验并预览变更摘要')}
          </span>
        </span>
        <span className="ht-row-end">
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            aria-label={isEn ? 'Select backup JSON file' : '选择配置备份 JSON 文件'}
            onChange={(e) => { void handleFileChange(e); }}
          />
          <button
            type="button"
            className="btn btn-compact"
            disabled={previewing || applying}
            onClick={() => fileInputRef.current?.click()}
          >
            {previewing ? (isEn ? 'Validating…' : '校验中…') : (isEn ? 'Choose JSON File' : '选择备份文件')}
          </button>
        </span>
      </div>

      <SettingsDivider />

      <SettingsFieldRow
        title={isEn ? 'Restore Mode' : '恢复策略'}
        detail={
          isEn
            ? 'Merge preserves existing local credentials and extra items. Replace overwrites each domain with the backup.'
            : '合并模式保留本机既有凭据与未提及项；替换模式按备份内容全量覆盖各配置域。'
        }
      >
        <SegmentedControl<RestoreMode>
          ariaLabel={isEn ? 'Restore Mode' : '恢复策略'}
          compact
          value={restoreMode}
          onChange={handleModeChange}
          options={[
            { value: 'merge', label: isEn ? 'Merge' : '合并' },
            { value: 'replace', label: isEn ? 'Replace' : '替换' },
          ]}
        />
      </SettingsFieldRow>

      {issues.length > 0 ? (
        <div className="settings-backup-notice is-error" role="alert">
          <IconAlertFence size={15} />
          <div className="settings-backup-notice-body">
            <strong>{isEn ? 'Backup validation failed (no files modified)' : '备份校验未通过（未修改任何文件）'}</strong>
            <ul className="settings-backup-list">
              {issues.slice(0, 6).map((issue, idx) => (
                <li key={`${issue.code}-${idx}`}>
                  <code>{issue.path}</code>: {isEn ? issue.message : issue.messageZh}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}

      {preview ? (
        <div className="settings-backup-preview" aria-live="polite">
          <div className="settings-backup-preview-head">
            <span className="settings-backup-preview-title">
              <IconCheck size={14} />
              <span>{isEn ? `Dry-Run Preview (v${preview.schemaVersion})` : `恢复预览（格式 v${preview.schemaVersion}）`}</span>
            </span>
            <span className={`ht-row-value ${preview.secretsIncluded ? 'tone-warn' : 'tone-muted'}`}>
              {preview.secretsIncluded
                ? (isEn ? 'Includes secrets' : '含明文凭据')
                : (isEn ? 'Redacted' : '已脱敏')}
            </span>
          </div>

          <dl className="settings-backup-grid tabular">
            <div className="settings-backup-stat">
              <dt>{isEn ? 'Settings fields' : '基础设置变更'}</dt>
              <dd>{preview.summary.settingsChangedFields.length}</dd>
            </div>
            <div className="settings-backup-stat">
              <dt>{isEn ? 'Model providers' : '模型服务商'}</dt>
              <dd>{formatDiffCounts(preview.summary.modelProfiles, isEn)}</dd>
            </div>
            <div className="settings-backup-stat">
              <dt>{isEn ? 'Global MCP' : '全局 MCP'}</dt>
              <dd>{formatDiffCounts(preview.summary.mcpServers, isEn)}</dd>
            </div>
            <div className="settings-backup-stat">
              <dt>{isEn ? 'Commands' : '自定义命令'}</dt>
              <dd>{formatDiffCounts(preview.summary.commands, isEn)}</dd>
            </div>
            <div className="settings-backup-stat">
              <dt>{isEn ? 'UI Preferences' : '界面偏好'}</dt>
              <dd>
                {preview.summary.uiPreferencesIncluded
                  ? (isEn ? 'Included' : '包含')
                  : (isEn ? 'Not included' : '未包含')}
              </dd>
            </div>
            {preview.redactedFields.length > 0 ? (
              <div className="settings-backup-stat">
                <dt>{isEn ? 'Redacted secrets' : '脱敏凭据占位'}</dt>
                <dd>{preview.redactedFields.length}</dd>
              </div>
            ) : null}
          </dl>

          {preview.warnings.length > 0 ? (
            <ul className="settings-backup-warnings">
              {preview.warnings.slice(0, 5).map((w, idx) => (
                <li key={`${w.code}-${idx}`}>{isEn ? w.message : w.messageZh}</li>
              ))}
            </ul>
          ) : null}

          <div className="settings-backup-actions">
            <button
              type="button"
              className="btn btn-subtle btn-compact"
              disabled={applying}
              onClick={handleCancelRestore}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              disabled={applying}
              onClick={() => { void handleConfirmRestore(); }}
            >
              {applying
                ? (isEn ? 'Restoring…' : '恢复中…')
                : restoreMode === 'replace'
                  ? (isEn ? 'Confirm Replace Restore' : '确认替换恢复')
                  : (isEn ? 'Confirm Merge Restore' : '确认合并恢复')}
            </button>
          </div>
        </div>
      ) : null}
    </SettingsSection>
  );
}
