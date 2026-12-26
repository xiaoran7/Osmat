/**
 * Saved Model Provider Profile Switcher & Built-in Preset Picker (`ModelProviderProfileBar.tsx`).
 * Extracted from SettingsModelConfigSubView to keep every component focused and well under 800 lines.
 * Author: Tanner
 */
import {
  MODEL_PROVIDER_PRESETS,
  getModelProviderPreset,
  getPresetDisplayName,
  getPresetHint,
  type ModelProviderPresetId,
} from '../constants/modelProviderPresets';
import { MAX_MODEL_PROFILES, type ModelProviderProfile } from '../state/modelProviderProfiles';
import { IconCheck, IconCopy, IconPlus, IconTrash } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

function formatCompactHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(/^https?:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`);
    return parsed.host;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').slice(0, 32);
  }
}

export function ModelProviderProfileBar({
  profiles,
  activeProfileId,
  editingProfileId,
  selectedPresetId,
  isNewDraft,
  busy,
  isEn,
  onSelectProfile,
  onNewProfile,
  onDuplicateProfile,
  onDeleteProfile,
  onSelectPreset,
}: {
  profiles: ReadonlyArray<ModelProviderProfile>;
  activeProfileId: string;
  editingProfileId: string;
  selectedPresetId: ModelProviderPresetId;
  isNewDraft: boolean;
  busy: boolean;
  isEn: boolean;
  onSelectProfile: (profileId: string) => void;
  onNewProfile: () => void;
  onDuplicateProfile: (profileId: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onSelectPreset: (presetId: ModelProviderPresetId) => void;
}) {
  const activePreset = getModelProviderPreset(selectedPresetId);
  const canModifySelected = !isNewDraft && profiles.some((p) => p.id === editingProfileId);
  const atProfileLimit = profiles.length >= MAX_MODEL_PROFILES;
  const limitTitle = atProfileLimit
    ? (isEn ? `Maximum ${MAX_MODEL_PROFILES} profiles reached` : `已达 ${MAX_MODEL_PROFILES} 个配置上限`)
    : undefined;

  return (
    <div className="model-profile-bar">
      <div className="settings-form-field">
        <div className="settings-field-row-head">
          <span>{isEn ? 'Saved Provider Profiles' : '已保存的服务商配置'}</span>
          <div className="model-profile-actions">
            <button
              type="button"
              className="remote-card-mini-copy"
              disabled={busy || atProfileLimit}
              title={limitTitle}
              onClick={onNewProfile}
            >
              <IconPlus size={12} />
              <span>{isEn ? 'New' : '新建'}</span>
            </button>
            {canModifySelected ? (
              <>
                <button
                  type="button"
                  className="remote-card-mini-copy"
                  disabled={busy || atProfileLimit}
                  title={limitTitle}
                  onClick={() => onDuplicateProfile(editingProfileId)}
                >
                  <IconCopy size={12} />
                  <span>{isEn ? 'Duplicate' : '复制'}</span>
                </button>
                <button
                  type="button"
                  className="remote-card-mini-copy model-profile-delete-btn"
                  disabled={busy}
                  onClick={() => onDeleteProfile(editingProfileId)}
                >
                  <IconTrash size={12} />
                  <span>{isEn ? 'Delete' : '删除'}</span>
                </button>
              </>
            ) : null}
          </div>
        </div>

        {profiles.length > 0 ? (
          <div className="model-profile-list" role="listbox" aria-label={isEn ? 'Saved provider profiles' : '已保存的服务商配置'}>
            {profiles.map((profile) => {
              const isSelected = !isNewDraft && profile.id === editingProfileId;
              const isActive = profile.id === activeProfileId;
              const host = formatCompactHost(profile.baseUrl);
              const preset = getModelProviderPreset(profile.presetId);
              return (
                <button
                  key={profile.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={busy}
                  className={`model-profile-item${isSelected ? ' is-selected' : ''}${isActive ? ' is-active' : ''}`}
                  onClick={() => onSelectProfile(profile.id)}
                >
                  <span className="model-profile-item-head">
                    <span className="model-profile-item-title">
                      <ModelVendorIcon provider={preset.vendorIconKey} size={15} />
                      <span className="model-profile-item-name">{profile.name}</span>
                    </span>
                    {isActive ? (
                      <span className="model-profile-badge">
                        <IconCheck size={11} />
                        <span>{isEn ? 'Active' : '当前'}</span>
                      </span>
                    ) : null}
                  </span>
                  <span className="model-profile-item-meta">
                    <span className="mono">{host || (isEn ? 'No URL' : '未设地址')}</span>
                    {profile.hasApiKey ? (
                      <span className="model-profile-key-tag mono">
                        {profile.apiKeyMasked || '\u2022\u2022\u2022\u2022'}
                      </span>
                    ) : preset.apiKeyOptional ? (
                      <span className="model-profile-key-tag">
                        {isEn ? 'Key optional' : '密钥可选'}
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="model-profile-empty">
            {isEn
              ? 'No saved provider profile yet. Pick a preset below and save to create your first profile.'
              : '尚未保存服务商配置。请在下方选择预设并保存以创建首个配置。'}
          </div>
        )}
      </div>

      <div className="settings-form-field">
        <div className="settings-field-row-head">
          <span>{isEn ? 'Provider Preset' : '服务商预设'}</span>
          {isNewDraft ? (
            <span className="model-profile-draft-tag">
              {isEn ? 'Unsaved new profile' : '新建未保存'}
            </span>
          ) : null}
        </div>
        <div className="model-preset-grid" role="group" aria-label={isEn ? 'Provider presets' : '服务商预设'}>
          {MODEL_PROVIDER_PRESETS.map((preset) => {
            const selected = preset.id === selectedPresetId;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={selected}
                className={`model-preset-chip${selected ? ' is-selected' : ''}`}
                onClick={() => onSelectPreset(preset.id)}
              >
                <ModelVendorIcon provider={preset.vendorIconKey} size={14} />
                <span>{getPresetDisplayName(preset, isEn)}</span>
              </button>
            );
          })}
        </div>
        <p className="model-preset-hint">{getPresetHint(activePreset, isEn)}</p>
      </div>
    </div>
  );
}
