/**
 * Labeled Multi-Key Pool Editor (`SettingsProviderApiKeyPool.tsx`).
 * Mounted inside `SettingsModelConfigSubView` to add, label, reveal, toggle, and remove
 * pooled API keys with an enabled-count summary and inline help tooltip.
 * Author: Tanner
 */
import { useState } from 'react';
import {
  MAX_PROVIDER_API_KEYS,
  countEnabledDraftKeys,
  createEmptyDraftApiKeyEntry,
  type DraftApiKeyEntry,
} from '../state/modelProviderKeyPool';
import { DetailHelpToggletip } from './DetailHelpTip';
import { IconEye, IconEyeOff, IconPlus, IconTrash } from './Icons';
import '../styles/provider-key-pool.css';

export interface SettingsProviderApiKeyPoolProps {
  baseId: string;
  entries: ReadonlyArray<DraftApiKeyEntry>;
  apiKeyOptional: boolean;
  originChanged: boolean;
  busy: boolean;
  isEn: boolean;
  onChange: (next: DraftApiKeyEntry[]) => void;
}

export function SettingsProviderApiKeyPool({
  baseId,
  entries,
  apiKeyOptional,
  originChanged,
  busy,
  isEn,
  onChange,
}: SettingsProviderApiKeyPoolProps) {
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const { enabled, total } = countEnabledDraftKeys(entries);
  const canAddMore = entries.length < MAX_PROVIDER_API_KEYS;

  const updateRow = (id: string, patch: Partial<DraftApiKeyEntry>) => {
    onChange(entries.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const handleAddKey = () => {
    if (!canAddMore || busy) return;
    onChange([...entries, createEmptyDraftApiKeyEntry()]);
  };

  const handleRemoveRow = (id: string) => {
    if (busy) return;
    const remaining = entries.filter((row) => row.id !== id);
    onChange(remaining.length > 0 ? remaining : [createEmptyDraftApiKeyEntry()]);
    setRevealedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  const toggleReveal = (id: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="settings-form-field key-pool-field">
      <div className="settings-field-row-head">
        <div className="key-pool-head-left">
          <label htmlFor={`${baseId}-key-0`}>
            {apiKeyOptional
              ? (isEn ? 'API Keys (Optional)' : '访问密钥池 (可选)')
              : (isEn ? 'API Keys' : '访问密钥池 (API Keys)')}
          </label>
          {total > 0 ? (
            <span className="key-pool-count-badge" aria-live="polite">
              {isEn ? `${enabled}/${total} enabled` : `已启用 ${enabled}/${total}`}
            </span>
          ) : null}
          <DetailHelpToggletip
            title={isEn ? 'API key pool rotation' : '密钥池轮询与故障切换'}
            detail={
              isEn
                ? 'Enabled keys rotate round-robin across turns. On HTTP 401 or 429 before the first token, Osmat cools down the failed key and switches to the next healthy key automatically.'
                : '已启用的密钥会按轮询顺序分配请求；若在首个输出前遇到 HTTP 401 或 429，将自动冷却故障密钥并切换至下一把可用密钥。'
            }
            isEn={isEn}
          />
        </div>
        <div className="model-profile-actions">
          <button
            type="button"
            className="remote-card-mini-copy"
            disabled={busy || !canAddMore}
            onClick={handleAddKey}
          >
            <IconPlus size={12} />
            <span>{isEn ? 'Add Key' : '添加密钥'}</span>
          </button>
        </div>
      </div>

      <div className="key-pool-list" role="list" aria-label={isEn ? 'API key pool' : '访问密钥列表'}>
        {entries.map((entry, idx) => {
          const isRevealed = revealedIds.has(entry.id);
          const hasSaved = entry.hasKey && !entry.clearKey;
          const placeholder = hasSaved
            ? originChanged
              ? (isEn
                ? 'Endpoint origin changed; re-enter API key if required'
                : '接口来源已变更，原密钥不会复用，如需鉴权请重新输入')
              : (isEn
                ? `Saved (${entry.apiKeyMasked || '\u2022\u2022\u2022\u2022'}); leave blank to keep`
                : `已保存（${entry.apiKeyMasked || '\u2022\u2022\u2022\u2022'}），留空保持不变`)
            : apiKeyOptional
              ? (isEn ? 'Optional for local provider; leave blank if not required' : '本地服务通常无需密钥，可留空')
              : (isEn ? 'Enter API key; stored locally and masked by default' : '输入访问密钥，本地保存并默认掩码显示');

          return (
            <div
              key={entry.id}
              role="listitem"
              className={`key-pool-row${entry.enabled ? '' : ' is-disabled'}`}
            >
              <div className="key-pool-row-top">
                <button
                  type="button"
                  role="switch"
                  aria-checked={entry.enabled}
                  aria-label={
                    isEn
                      ? `Enable key ${entry.label || `#${idx + 1}`}`
                      : `启用密钥 ${entry.label || `#${idx + 1}`}`
                  }
                  className={`key-pool-toggle${entry.enabled ? ' is-on' : ''}`}
                  disabled={busy}
                  onClick={() => updateRow(entry.id, { enabled: !entry.enabled })}
                >
                  <span className="key-pool-toggle-thumb" />
                </button>
                <input
                  type="text"
                  className="key-pool-label-input"
                  aria-label={isEn ? `Key #${idx + 1} label` : `密钥 #${idx + 1} 备注标签`}
                  placeholder={isEn ? `Label #${idx + 1} (optional)` : `标签 #${idx + 1}（可选）`}
                  autoComplete="off"
                  value={entry.label}
                  disabled={busy}
                  onChange={(e) => updateRow(entry.id, { label: e.target.value })}
                />
                <div className="key-pool-row-actions">
                  {entry.key.length > 0 ? (
                    <button
                      type="button"
                      className="key-pool-icon-btn"
                      aria-label={isRevealed ? (isEn ? 'Hide key' : '隐藏密钥') : (isEn ? 'Show key' : '显示密钥')}
                      disabled={busy}
                      onClick={() => toggleReveal(entry.id)}
                    >
                      {isRevealed ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                    </button>
                  ) : null}
                  {entries.length > 1 || hasSaved || entry.key.length > 0 || entry.label.length > 0 ? (
                    <button
                      type="button"
                      className="key-pool-icon-btn is-danger"
                      aria-label={isEn ? `Remove key ${entry.label || `#${idx + 1}`}` : `删除密钥 ${entry.label || `#${idx + 1}`}`}
                      disabled={busy}
                      onClick={() => handleRemoveRow(entry.id)}
                    >
                      <IconTrash size={14} />
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="field-shell">
                <input
                  id={`${baseId}-key-${idx}`}
                  type={isRevealed ? 'text' : 'password'}
                  className="field-input mono"
                  placeholder={placeholder}
                  autoComplete="off"
                  spellCheck={false}
                  value={entry.key}
                  disabled={busy}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    updateRow(entry.id, {
                      key: nextVal,
                      ...(nextVal.trim() ? { clearKey: false } : {}),
                    });
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
