/**
 * Inline First-Run Provider Setup Card (`QuickProviderSetupCard.tsx`).
 * Embedded directly on the Welcome stage when no local model provider is configured,
 * reusing Osmat's preset catalog, monotonic probe guard, connection test, and profile save pipeline.
 * Author: Tanner
 */
import { memo, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  MODEL_PROVIDER_PRESETS,
  getModelProviderPreset,
  getPresetDisplayName,
  type ModelProviderPresetId,
} from '../constants/modelProviderPresets';
import { useI18n } from '../i18n/messages';
import { applyPostBootstrapModelSelection } from '../state/composerPreferences';
import { testModelProviderConnection, type ConnectionTestResult } from '../state/modelConnectionTest';
import {
  MAX_MODEL_PROFILES,
  checkProfileSaveOriginBinding,
  createProfileFromPreset,
  extractValidProfileOrigin,
  toProfilePatches,
  type ModelProviderProfile,
} from '../state/modelProviderProfiles';
import { createModelProbeGuard } from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { intentPreloadHandlers, preloadSettingsPage } from '../utils/viewPreloader';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { IconAlertFence, IconCheck, IconChevronRight, IconEye, IconEyeOff, IconPlug } from './Icons';
import { ModelVendorIcon } from './ModelVendorIcon';

export interface QuickProviderSetupCardProps {
  store: OsmatProductStore;
  onOpenModelSettings?: () => void;
}

export const QuickProviderSetupCard = memo(function QuickProviderSetupCard({
  store,
  onOpenModelSettings,
}: QuickProviderSetupCardProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const baseId = useId();

  const [presetId, setPresetId] = useState<ModelProviderPresetId>('openai');
  const [baseUrl, setBaseUrl] = useState<string>(() => getModelProviderPreset('openai').defaultBaseUrl);
  const [apiKey, setApiKey] = useState<string>('');
  const [showKey, setShowKey] = useState<boolean>(false);
  const [probedModels, setProbedModels] = useState<ModelDescriptor[] | null>(null);
  const [selectedModelId, setSelectedModelId] = useState<string>('');
  const [testingConn, setTestingConn] = useState<boolean>(false);
  const [connTestResult, setConnTestResult] = useState<ConnectionTestResult | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  const storeRef = useRef<OsmatProductStore>(store);
  storeRef.current = store;
  const savingRef = useRef<boolean>(false);
  const probeGuardRef = useRef<ReturnType<typeof createModelProbeGuard> | null>(null);
  if (!probeGuardRef.current) probeGuardRef.current = createModelProbeGuard();

  const currentPreset = getModelProviderPreset(presetId);

  const invalidateProbe = () => {
    probeGuardRef.current?.invalidate();
    setTestingConn(false);
    setProbedModels(null);
    setConnTestResult(null);
    setSelectedModelId('');
  };

  useEffect(() => () => probeGuardRef.current?.invalidate(), []);

  const modelOptions = useMemo<ReadonlyArray<CdsSelectOption>>(
    () =>
      (probedModels ?? []).map((m) => ({
        value: m.id,
        label: m.displayName,
        badge: m.provider,
        icon: <ModelVendorIcon modelId={m.id} provider={m.provider} displayName={m.displayName} size={15} />,
      })),
    [probedModels],
  );

  const handleSelectPreset = (nextPresetId: ModelProviderPresetId) => {
    const nextPreset = getModelProviderPreset(nextPresetId);
    invalidateProbe();
    setPresetId(nextPresetId);
    setBaseUrl(nextPreset.defaultBaseUrl);
    setApiKey('');
    setShowKey(false);
  };

  const handleTestConnection = async () => {
    const guard = probeGuardRef.current!;
    const { seq, signal } = guard.start();
    setTestingConn(true);
    setConnTestResult(null);
    try {
      const trimmedKey = apiKey.trim();
      const result = await testModelProviderConnection({
        baseUrl: baseUrl.trim(),
        apiKey: trimmedKey,
        clearApiKey: trimmedKey.length === 0,
        apiKeyOptional: currentPreset.apiKeyOptional,
        isEn,
        signal,
      });
      if (!guard.isCurrent(seq, signal) || result.aborted) return;
      setConnTestResult(result);
      if (result.ok && result.models.length > 0) {
        setProbedModels(result.models);
        setSelectedModelId((prev) =>
          prev && result.models.some((m) => m.id === prev) ? prev : result.models[0]!.id,
        );
      } else {
        setProbedModels(null);
        setSelectedModelId('');
      }
    } finally {
      if (guard.finish(seq)) setTestingConn(false);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingRef.current) return;
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();
    const trimmedModel = selectedModelId.trim();
    const originIssue = checkProfileSaveOriginBinding({
      baseUrl: trimmedUrl,
      hasExplicitNewKey: trimmedKey.length > 0,
      hasStoredKey: false,
      clearStoredKey: false,
    });
    if (originIssue === 'missing_origin_for_key' || !extractValidProfileOrigin(trimmedUrl)) {
      store.pushToast(t.quickSetupMissingUrlToast);
      return;
    }

    const savedProfiles = store.settings.modelProfiles ?? [];
    if (savedProfiles.length >= MAX_MODEL_PROFILES) {
      store.pushToast(t.quickSetupProfileLimitToast);
      return;
    }

    const created = createProfileFromPreset(presetId, savedProfiles, isEn);
    const entry: ModelProviderProfile = {
      ...created,
      baseUrl: trimmedUrl,
      apiKey: trimmedKey,
      hasApiKey: trimmedKey.length > 0,
      defaultModelId: trimmedModel,
    };
    const nextList = [...savedProfiles, entry];
    const keyOverrides = new Map<string, { apiKey?: string; clearApiKey?: boolean }>();
    if (trimmedKey) keyOverrides.set(entry.id, { apiKey: trimmedKey });

    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await store.updateSettings({
        modelProfiles: toProfilePatches(nextList, keyOverrides),
        activeModelProfileId: entry.id,
        upstreamBaseUrl: trimmedUrl,
        ...(trimmedKey ? { upstreamApiKey: trimmedKey } : {}),
        defaultModelId: trimmedModel,
      });
      if (!saved) return;
      invalidateProbe();
      const result = await store.refreshBootstrap();
      applyPostBootstrapModelSelection(result, trimmedModel, storeRef.current.setSelectedModelId);
      storeRef.current.pushToast(t.quickSetupSavedToast);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleOpenAdvanced = () => {
    if (onOpenModelSettings) onOpenModelSettings();
    else store.setSettingsOpen(true);
  };

  const primaryFocusField = !baseUrl.trim()
    ? 'url'
    : !currentPreset.apiKeyOptional
      ? 'key'
      : 'test';

  return (
    <section
      id="osmat-quick-provider-setup"
      className="quick-provider-setup-card"
      data-quick-provider-setup="true"
      aria-labelledby={`${baseId}-title`}
      tabIndex={-1}
    >
      <div className="quick-provider-setup-head">
        <h3 id={`${baseId}-title`} className="quick-provider-setup-title">
          {t.quickSetupTitle}
        </h3>
        <button
          type="button"
          className="quick-provider-setup-advanced"
          {...intentPreloadHandlers(preloadSettingsPage)}
          onClick={handleOpenAdvanced}
        >
          <span>{t.quickSetupAdvancedSettings}</span>
          <IconChevronRight size={13} />
        </button>
      </div>

      <form className="quick-provider-setup-form" onSubmit={(e) => void handleSave(e)}>
        <div
          className="quick-provider-setup-presets"
          role="group"
          aria-label={t.quickSetupPresetsAria}
        >
          {MODEL_PROVIDER_PRESETS.map((preset) => {
            const selected = preset.id === presetId;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={selected}
                className={`model-preset-chip quick-provider-setup-chip${selected ? ' is-selected' : ''}`}
                disabled={saving}
                onClick={() => handleSelectPreset(preset.id)}
              >
                <ModelVendorIcon provider={preset.vendorIconKey} size={14} />
                <span>{getPresetDisplayName(preset, isEn)}</span>
              </button>
            );
          })}
        </div>

        <div className="quick-provider-setup-fields">
          <div className="quick-provider-setup-field">
            <label htmlFor={`${baseId}-url`}>{t.quickSetupBaseUrlLabel}</label>
            <div className="field-shell">
              <input
                id={`${baseId}-url`}
                type="url"
                className="field-input mono"
                data-quick-setup-focus={primaryFocusField === 'url' ? 'primary' : undefined}
                placeholder={currentPreset.placeholderUrl}
                autoComplete="off"
                spellCheck={false}
                disabled={saving}
                value={baseUrl}
                onChange={(e) => {
                  invalidateProbe();
                  setBaseUrl(e.target.value);
                }}
              />
            </div>
          </div>

          <div className="quick-provider-setup-field">
            <label htmlFor={`${baseId}-key`}>
              {currentPreset.apiKeyOptional ? t.quickSetupApiKeyOptionalLabel : t.quickSetupApiKeyLabel}
            </label>
            <div className="field-shell quick-provider-setup-key-shell">
              <input
                id={`${baseId}-key`}
                type={showKey ? 'text' : 'password'}
                className="field-input mono"
                data-quick-setup-focus={primaryFocusField === 'key' ? 'primary' : undefined}
                placeholder={
                  currentPreset.apiKeyOptional
                    ? t.quickSetupApiKeyOptionalPlaceholder
                    : t.quickSetupApiKeyPlaceholder
                }
                autoComplete="off"
                disabled={saving}
                value={apiKey}
                onChange={(e) => {
                  invalidateProbe();
                  setApiKey(e.target.value);
                }}
              />
              {apiKey.length > 0 ? (
                <button
                  type="button"
                  className="quick-provider-setup-eye"
                  aria-label={showKey ? t.quickSetupHideKey : t.quickSetupShowKey}
                  disabled={saving}
                  onClick={() => setShowKey((prev) => !prev)}
                >
                  {showKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {modelOptions.length > 0 ? (
          <div className="quick-provider-setup-field">
            <label htmlFor={`${baseId}-model`}>{t.quickSetupModelLabel}</label>
            <CdsSelect
              id={`${baseId}-model`}
              label={t.quickSetupModelLabel}
              variant="field"
              value={selectedModelId}
              options={modelOptions}
              onChange={setSelectedModelId}
            />
          </div>
        ) : null}

        {connTestResult ? (
          <div
            className={`model-conn-status ${connTestResult.ok ? 'is-ok' : 'is-fail'}`}
            role={connTestResult.ok ? 'status' : 'alert'}
            aria-live="polite"
          >
            <span className="model-conn-status-icon">
              {connTestResult.ok ? <IconCheck size={15} /> : <IconAlertFence size={15} />}
            </span>
            <div className="model-conn-status-body">
              <strong className="model-conn-status-head">{connTestResult.headline}</strong>
              <span className="model-conn-status-detail">{connTestResult.detail}</span>
            </div>
          </div>
        ) : null}

        <div className="quick-provider-setup-actions">
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            data-quick-setup-focus={primaryFocusField === 'test' ? 'primary' : undefined}
            disabled={saving || testingConn || !baseUrl.trim()}
            onClick={() => void handleTestConnection()}
          >
            <IconPlug size={14} className={testingConn ? 'is-spinning' : undefined} />
            <span>{testingConn ? t.quickSetupTestingBtn : t.quickSetupTestBtn}</span>
          </button>
          <button
            type="submit"
            className="btn btn-compact btn-primary"
            disabled={saving || !baseUrl.trim()}
          >
            <span>{saving ? t.quickSetupSavingBtn : t.quickSetupSaveBtn}</span>
          </button>
        </div>
      </form>
    </section>
  );
});
