/**
 * ntfy Remote Push configuration sub-panel extracted from `SettingsNotificationsPanel.tsx`.
 * Author: Tanner
 */
import type { FormEvent } from 'react';
import { useI18n } from '../i18n/messages';
import { IconArrowLeft, IconCheck, IconSend } from './Icons';
import { SettingsDivider, SettingsSection, SettingsSwitchRow } from './Primitives';

export function SettingsNtfySubPanel({
  baseId,
  ntfyEnabled,
  ntfyServerDraft,
  ntfyTopicDraft,
  ntfyTokenDraft,
  busy,
  onBack,
  onToggleEnabled,
  onChangeServer,
  onChangeTopic,
  onChangeToken,
  onSave,
  onSendTest,
}: {
  baseId: string;
  ntfyEnabled: boolean;
  ntfyServerDraft: string;
  ntfyTopicDraft: string;
  ntfyTokenDraft: string;
  busy: boolean;
  onBack: () => void;
  onToggleEnabled: (on: boolean) => void;
  onChangeServer: (val: string) => void;
  onChangeTopic: (val: string) => void;
  onChangeToken: (val: string) => void;
  onSave: (e: FormEvent<HTMLFormElement>) => void;
  onSendTest: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Notifications' : '返回通知与提醒'}</span>
        </button>
        <strong>{t.rowNtfy}</strong>
      </div>

      <SettingsSection title={t.rowNtfy}>
        <SettingsSwitchRow
          title={isEn ? 'Enable ntfy Push' : '启用 ntfy 远程推送'}
          detail={t.rowNtfyDetail}
          checked={ntfyEnabled}
          onChange={onToggleEnabled}
        />
        <SettingsDivider />
        <form noValidate onSubmit={onSave} className="settings-inline-pad settings-inline-form">
          <div className="settings-two-col">
            <div className="settings-form-field">
              <label htmlFor={`${baseId}-ntfy-srv`}>{isEn ? 'Server URL' : '推送服务地址'}</label>
              <div className="field-shell">
                <input
                  id={`${baseId}-ntfy-srv`}
                  type="url"
                  className="field-input mono"
                  placeholder="https://ntfy.sh"
                  value={ntfyServerDraft}
                  onChange={(e) => onChangeServer(e.target.value)}
                />
              </div>
            </div>
            <div className="settings-form-field">
              <label htmlFor={`${baseId}-ntfy-topic`}>{isEn ? 'Topic Name' : '订阅频道 (Topic)'}</label>
              <div className="field-shell">
                <input
                  id={`${baseId}-ntfy-topic`}
                  type="text"
                  className="field-input mono"
                  placeholder={isEn ? 'e.g. osmat-alerts' : '例如 osmat-private-alerts'}
                  value={ntfyTopicDraft}
                  onChange={(e) => onChangeTopic(e.target.value)}
                />
              </div>
            </div>
          </div>
          <div className="settings-form-field">
            <label htmlFor={`${baseId}-ntfy-tok`}>{isEn ? 'Access Token (Optional)' : '访问令牌（可选）'}</label>
            <div className="field-shell">
              <input
                id={`${baseId}-ntfy-tok`}
                type="password"
                className="field-input mono"
                placeholder="tk_..."
                value={ntfyTokenDraft}
                onChange={(e) => onChangeToken(e.target.value)}
              />
            </div>
          </div>
          <div className="settings-inline-actions">
            <button type="button" className="btn btn-compact btn-subtle" disabled={busy} onClick={onSendTest}>
              <IconSend size={13} />
              <span>{isEn ? 'Send Test' : '发送测试通知'}</span>
            </button>
            <button type="submit" className="btn btn-compact btn-primary">
              <IconCheck size={14} />
              <span>{isEn ? 'Save Push Config' : '保存推送配置'}</span>
            </button>
          </div>
        </form>
      </SettingsSection>
    </div>
  );
}
