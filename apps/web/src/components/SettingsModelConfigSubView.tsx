/**
 * Model API Endpoint, Provider Presets, Saved Profiles & Connection Test sub-view.
 * Owns monotonic model-probe/test race guard, draft dirty state, and bootstrap-before-select ordering.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  getModelProviderPreset,
  getPresetDisplayName,
  inferPresetIdFromBaseUrl,
  type ModelProviderPresetId,
} from '../constants/modelProviderPresets';
import { testModelProviderConnection, type ConnectionTestResult } from '../state/modelConnectionTest';
import {
  MAX_MODEL_PROFILES,
  checkProfileSaveOriginBinding,
  createProfileFromPreset,
  duplicateModelProfile,
  hasSameProfileOrigin,
  removeModelProfile,
  resolveDraftProfileModels,
  toProfilePatches,
  type ModelProviderProfile,
} from '../state/modelProviderProfiles';
import {
  createModelProbeGuard,
  isMaskedApiKeyPlaceholder,
  probeEndpointModels,
} from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { IconAlertFence, IconArrowLeft, IconCheck, IconEye, IconEyeOff, IconPlug, IconRefresh } from './Icons';
import { ModelProviderProfileBar } from './ModelProviderProfileBar';
import { ModelVendorIcon } from './ModelVendorIcon';
import { SettingsSection } from './Primitives';

export function SettingsModelConfigSubView({
  store,
  settingsOpen,
  isEn,
  baseId,
  busy,
  busyRef,
  setBusy,
  pushUniqueToast,
  onBack,
}: {
  store: OsmatProductStore;
  settingsOpen: boolean;
  isEn: boolean;
  baseId: string;
  busy: boolean;
  busyRef: MutableRefObject<boolean>;
  setBusy: (busy: boolean) => void;
  pushUniqueToast: (msg: string) => void;
  onBack: () => void;
}) {
  const savedProfiles = useMemo<ReadonlyArray<ModelProviderProfile>>(
    () => store.settings.modelProfiles ?? [],
    [store.settings.modelProfiles],
  );
  const activeProfileId = store.settings.activeModelProfileId ?? savedProfiles[0]?.id ?? '';
  const initialActiveProfile = savedProfiles.find((p) => p.id === activeProfileId) ?? savedProfiles[0] ?? null;

  const [editingProfileId, setEditingProfileId] = useState<string>(initialActiveProfile?.id ?? '');
  const [isNewDraft, setIsNewDraft] = useState<boolean>(!initialActiveProfile);
  const [presetId, setPresetId] = useState<ModelProviderPresetId>(
    initialActiveProfile?.presetId ?? inferPresetIdFromBaseUrl(store.settings.upstreamBaseUrl),
  );
  const [profileNameDraft, setProfileNameDraft] = useState<string>(initialActiveProfile?.name ?? '');
  const [profileNameDirty, setProfileNameDirty] = useState<boolean>(false);
  const [upstreamUrlDraft, setUpstreamUrlDraft] = useState<string>(
    initialActiveProfile?.baseUrl ?? store.settings.upstreamBaseUrl,
  );
  const [upstreamUrlDirty, setUpstreamUrlDirty] = useState<boolean>(false);
  const [upstreamKeyDraft, setUpstreamKeyDraft] = useState<string>(
    initialActiveProfile?.apiKey ?? store.settings.upstreamApiKey ?? '',
  );
  const [apiKeyDirty, setApiKeyDirty] = useState<boolean>(false);
  const [clearStoredKey, setClearStoredKey] = useState<boolean>(false);
  const [showDraftKey, setShowDraftKey] = useState<boolean>(false);
  const [probedModels, setProbedModels] = useState<ModelDescriptor[] | null>(null);
  const [probingModels, setProbingModels] = useState<boolean>(false);
  const [testingConn, setTestingConn] = useState<boolean>(false);
  const [connTestResult, setConnTestResult] = useState<ConnectionTestResult | null>(null);
  const [manualModelEntry, setManualModelEntry] = useState<boolean>(false);
  const [defaultModelDraft, setDefaultModelDraft] = useState<string>(
    initialActiveProfile?.defaultModelId ?? store.settings.defaultModelId,
  );
  const [defaultModelDirty, setDefaultModelDirty] = useState<boolean>(false);

  const storeRef = useRef<OsmatProductStore>(store);
  storeRef.current = store;
  const probeGuardRef = useRef<ReturnType<typeof createModelProbeGuard> | null>(null);
  if (!probeGuardRef.current) probeGuardRef.current = createModelProbeGuard();

  const editingSavedProfile = useMemo(
    () => (!isNewDraft ? savedProfiles.find((p) => p.id === editingProfileId) ?? null : null),
    [isNewDraft, savedProfiles, editingProfileId],
  );
  const currentPreset = getModelProviderPreset(presetId);

  const invalidateProbe = () => {
    probeGuardRef.current?.invalidate();
    setProbingModels(false);
    setTestingConn(false);
    setProbedModels(null);
    setConnTestResult(null);
  };

  const loadProfileIntoForm = (profile: ModelProviderProfile | null, asNew = false) => {
    invalidateProbe();
    setIsNewDraft(asNew || !profile);
    setEditingProfileId(profile?.id ?? '');
    setPresetId(profile?.presetId ?? 'openai');
    setProfileNameDraft(profile?.name ?? '');
    setProfileNameDirty(false);
    setUpstreamUrlDraft(profile?.baseUrl ?? '');
    setUpstreamUrlDirty(false);
    setUpstreamKeyDraft(profile?.apiKey ?? '');
    setApiKeyDirty(false);
    setClearStoredKey(false);
    setShowDraftKey(false);
    setDefaultModelDraft(profile?.defaultModelId ?? '');
    setDefaultModelDirty(false);
    setManualModelEntry(false);
  };

  useEffect(() => () => probeGuardRef.current?.invalidate(), []);
  useEffect(() => {
    if (!settingsOpen) invalidateProbe();
  }, [settingsOpen]);

  // Keep form synced with active profile when user has not edited fields
  useEffect(() => {
    if (isNewDraft) return;
    const target = savedProfiles.find((p) => p.id === editingProfileId)
      ?? savedProfiles.find((p) => p.id === activeProfileId)
      ?? savedProfiles[0]
      ?? null;
    if (!target) return;
    if (target.id !== editingProfileId) {
      setEditingProfileId(target.id);
      setPresetId(target.presetId);
    }
    if (!profileNameDirty) setProfileNameDraft(target.name);
    if (!upstreamUrlDirty) setUpstreamUrlDraft(target.baseUrl);
    if (!apiKeyDirty && !clearStoredKey) setUpstreamKeyDraft(target.apiKey || '');
    if (!defaultModelDirty) setDefaultModelDraft(target.defaultModelId);
  }, [
    isNewDraft,
    savedProfiles,
    editingProfileId,
    activeProfileId,
    profileNameDirty,
    upstreamUrlDirty,
    apiKeyDirty,
    clearStoredKey,
    defaultModelDirty,
  ]);

  const effectiveHasStoredKey = isNewDraft
    ? false
    : (editingSavedProfile?.hasApiKey ?? store.settings.hasUpstreamApiKey ?? false);
  const effectiveMaskedKey = isNewDraft
    ? ''
    : (editingSavedProfile?.apiKeyMasked ?? store.settings.upstreamApiKeyMasked ?? '');

  const effectiveModels = useMemo(
    () =>
      resolveDraftProfileModels({
        isNewDraft,
        editingProfileId,
        activeProfileId,
        editingProfileBaseUrl: editingSavedProfile?.baseUrl,
        draftBaseUrl: upstreamUrlDraft,
        probedModels,
        storeModels: store.models,
      }),
    [isNewDraft, editingProfileId, activeProfileId, editingSavedProfile?.baseUrl, upstreamUrlDraft, probedModels, store.models],
  );
  const modelOptions = useMemo<ReadonlyArray<CdsSelectOption>>(
    () =>
      effectiveModels.map((m) => ({
        value: m.id,
        label: m.displayName,
        badge: m.provider,
        icon: <ModelVendorIcon modelId={m.id} provider={m.provider} displayName={m.displayName} size={15} />,
      })),
    [effectiveModels],
  );

  const syncAfterSettingsSave = async (nextModelId: string) => {
    invalidateProbe();
    await store.refreshBootstrap();
    if (nextModelId) storeRef.current.setSelectedModelId(nextModelId);
  };

  const handleSelectProfile = async (profileId: string) => {
    const target = savedProfiles.find((p) => p.id === profileId);
    if (!target || busyRef.current) return;
    loadProfileIntoForm(target, false);
    if (profileId === activeProfileId) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const saved = await store.updateSettings({
        activeModelProfileId: target.id,
      });
      if (!saved) return;
      await syncAfterSettingsSave(target.defaultModelId);
      pushUniqueToast(
        isEn ? `Switched to "${target.name}"` : `已切换至「${target.name}」`,
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const profileLimitNotice = isEn
    ? `Up to ${MAX_MODEL_PROFILES} provider profiles are supported. Delete an unused profile first.`
    : `最多保存 ${MAX_MODEL_PROFILES} 个模型服务商配置，请先删除不用的配置。`;

  const handleNewProfile = () => {
    if (savedProfiles.length >= MAX_MODEL_PROFILES) {
      pushUniqueToast(profileLimitNotice);
      return;
    }
    const draft = createProfileFromPreset('openai', savedProfiles, isEn);
    loadProfileIntoForm(draft, true);
  };

  const handleDuplicateProfile = async (sourceId: string) => {
    if (busyRef.current) return;
    if (savedProfiles.length >= MAX_MODEL_PROFILES) {
      pushUniqueToast(profileLimitNotice);
      return;
    }
    const { profiles: nextList, duplicated } = duplicateModelProfile(savedProfiles, sourceId, isEn);
    if (!duplicated) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const keyOverrides = new Map<string, { copyKeyFromProfileId?: string }>();
      if (!duplicated.apiKey.trim()) {
        keyOverrides.set(duplicated.id, { copyKeyFromProfileId: sourceId });
      }
      const saved = await store.updateSettings({
        modelProfiles: toProfilePatches(nextList, keyOverrides),
        activeModelProfileId: duplicated.id,
      });
      if (!saved) return;
      loadProfileIntoForm(duplicated, false);
      await syncAfterSettingsSave(duplicated.defaultModelId);
      pushUniqueToast(
        isEn ? `Duplicated profile "${duplicated.name}"` : `已复制配置「${duplicated.name}」`,
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (targetId: string) => {
    if (busyRef.current) return;
    const removed = savedProfiles.find((p) => p.id === targetId);
    if (!removed) return;
    const { profiles: nextList, activeModelProfileId: nextActiveId, activeProfile } = removeModelProfile(
      savedProfiles,
      activeProfileId,
      targetId,
    );
    const switchNote = targetId === activeProfileId && activeProfile
      ? (isEn ? ` "${activeProfile.name}" becomes the active profile.` : `当前配置将切换为"${activeProfile.name}"。`)
      : '';
    if (!window.confirm(isEn
      ? `Delete profile "${removed.name}" and its saved key? This cannot be undone.${switchNote}`
      : `删除配置"${removed.name}"？已存密钥会一并删除，无法恢复。${switchNote}`)) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const saved = await store.updateSettings({
        modelProfiles: toProfilePatches(nextList),
        activeModelProfileId: nextActiveId,
      });
      if (!saved) return;
      if (activeProfile) {
        loadProfileIntoForm(activeProfile, false);
      } else {
        loadProfileIntoForm(createProfileFromPreset('openai', [], isEn), true);
      }
      await syncAfterSettingsSave(activeProfile?.defaultModelId ?? '');
      pushUniqueToast(
        isEn ? `Deleted profile "${removed.name}"` : `已删除配置「${removed.name}」`,
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleSelectPreset = (nextPresetId: ModelProviderPresetId) => {
    const nextPreset = getModelProviderPreset(nextPresetId);
    invalidateProbe();
    setPresetId(nextPresetId);
    setUpstreamKeyDraft('');
    setApiKeyDirty(true);
    setShowDraftKey(false);
    setDefaultModelDraft('');
    setDefaultModelDirty(true);
    if (nextPreset.defaultBaseUrl) {
      setUpstreamUrlDraft(nextPreset.defaultBaseUrl);
      setUpstreamUrlDirty(true);
    }
    if (!profileNameDirty || !profileNameDraft.trim()) {
      setProfileNameDraft(getPresetDisplayName(nextPreset, isEn));
    }
  };

  const handleFetchModels = async () => {
    const guard = probeGuardRef.current!;
    const { seq, signal } = guard.start();
    setProbingModels(true);
    setTestingConn(false);
    try {
      const outcome = await probeEndpointModels({
        baseUrl: upstreamUrlDraft.trim(),
        apiKey: clearStoredKey ? '' : upstreamKeyDraft.trim(),
        clearApiKey: clearStoredKey || (isNewDraft && !upstreamKeyDraft.trim()),
        savedMaskedKey: effectiveMaskedKey,
        profileId: !isNewDraft ? editingProfileId : undefined,
        signal,
      });
      if (!guard.isCurrent(seq, signal) || outcome.aborted) return;
      if (outcome.ok && outcome.models.length > 0) {
        setProbedModels(outcome.models);
        setManualModelEntry(false);
        if (!defaultModelDraft.trim() || !outcome.models.some((m) => m.id === defaultModelDraft.trim())) {
          setDefaultModelDraft(outcome.models[0]!.id);
          setDefaultModelDirty(true);
        }
        pushUniqueToast(
          isEn
            ? `Fetched ${outcome.models.length} models from endpoint`
            : `已从当前接口读取 ${outcome.models.length} 个可用模型`,
        );
      } else {
        setProbedModels([]);
        pushUniqueToast(outcome.error ?? (isEn ? 'Unable to fetch models from endpoint' : '未能拉取到模型列表'));
      }
    } finally {
      if (guard.finish(seq)) setProbingModels(false);
    }
  };

  const handleTestConnection = async () => {
    const guard = probeGuardRef.current!;
    const { seq, signal } = guard.start();
    setTestingConn(true);
    setProbingModels(false);
    setConnTestResult(null);
    try {
      const result = await testModelProviderConnection({
        baseUrl: upstreamUrlDraft.trim(),
        apiKey: clearStoredKey ? '' : upstreamKeyDraft.trim(),
        clearApiKey: clearStoredKey || (isNewDraft && !upstreamKeyDraft.trim()),
        savedMaskedKey: effectiveMaskedKey,
        profileId: !isNewDraft ? editingProfileId : undefined,
        apiKeyOptional: currentPreset.apiKeyOptional,
        isEn,
        signal,
      });
      if (!guard.isCurrent(seq, signal) || result.aborted) return;
      setConnTestResult(result);
      if (result.ok && result.models.length > 0) {
        setProbedModels(result.models);
        setManualModelEntry(false);
        if (!defaultModelDraft.trim() || !result.models.some((m) => m.id === defaultModelDraft.trim())) {
          setDefaultModelDraft(result.models[0]!.id);
          setDefaultModelDirty(true);
        }
      }
    } finally {
      if (guard.finish(seq)) setTestingConn(false);
    }
  };

  const handleSaveModel = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;
    const trimmedUrl = upstreamUrlDraft.trim();
    const trimmedKey = upstreamKeyDraft.trim();
    const trimmedModel = defaultModelDraft.trim();
    const trimmedName = profileNameDraft.trim() || getPresetDisplayName(currentPreset, isEn);
    const shouldSaveKey =
      apiKeyDirty && trimmedKey.length > 0 && !isMaskedApiKeyPlaceholder(trimmedKey, effectiveMaskedKey);

    const originIssue = checkProfileSaveOriginBinding({
      baseUrl: trimmedUrl,
      previousBaseUrl: editingSavedProfile?.baseUrl,
      hasExplicitNewKey: shouldSaveKey,
      hasStoredKey: effectiveHasStoredKey,
      clearStoredKey,
    });
    if (originIssue === 'missing_origin_for_key') {
      pushUniqueToast(
        isEn
          ? 'Enter a valid http(s) API Base URL before saving an API key, or clear the key first.'
          : '保存访问密钥前，请先补全有效的 http(s) 模型接口地址，或先清除密钥。',
      );
      return;
    }

    const targetId = editingProfileId || createProfileFromPreset(presetId, savedProfiles, isEn).id;
    const exists = savedProfiles.some((p) => p.id === targetId);
    if (!exists && savedProfiles.length >= MAX_MODEL_PROFILES) {
      pushUniqueToast(profileLimitNotice);
      return;
    }

    busyRef.current = true;
    setBusy(true);
    try {
      const keepStoredKey = !clearStoredKey && !shouldSaveKey && originIssue !== 'origin_changed_key_not_reused';
      const updatedEntry: ModelProviderProfile = {
        id: targetId,
        name: trimmedName,
        presetId,
        baseUrl: trimmedUrl,
        apiKey: clearStoredKey ? '' : shouldSaveKey ? trimmedKey : keepStoredKey ? (editingSavedProfile?.apiKey ?? '') : '',
        hasApiKey: clearStoredKey ? false : shouldSaveKey ? true : keepStoredKey ? effectiveHasStoredKey : false,
        apiKeyMasked: clearStoredKey ? '' : keepStoredKey ? effectiveMaskedKey : '',
        defaultModelId: trimmedModel,
      };

      const nextList = exists
        ? savedProfiles.map((p) => (p.id === targetId ? updatedEntry : p))
        : [...savedProfiles, updatedEntry];

      const keyOverrides = new Map<string, { apiKey?: string; clearApiKey?: boolean }>();
      if (clearStoredKey) keyOverrides.set(targetId, { clearApiKey: true });
      else if (shouldSaveKey) keyOverrides.set(targetId, { apiKey: trimmedKey });

      const saved = await store.updateSettings({
        modelProfiles: toProfilePatches(nextList, keyOverrides),
        activeModelProfileId: targetId,
        upstreamBaseUrl: trimmedUrl,
        ...(clearStoredKey
          ? { clearUpstreamApiKey: true }
          : shouldSaveKey
            ? { upstreamApiKey: trimmedKey }
            : {}),
        defaultModelId: trimmedModel,
      });
      if (!saved) return;
      setIsNewDraft(false);
      setEditingProfileId(targetId);
      setProfileNameDirty(false);
      setUpstreamUrlDirty(false);
      setApiKeyDirty(false);
      setClearStoredKey(false);
      setShowDraftKey(false);
      setDefaultModelDirty(false);
      await syncAfterSettingsSave(trimmedModel);
      if (originIssue === 'origin_changed_key_not_reused') {
        pushUniqueToast(
          isEn
            ? 'Endpoint origin changed; previous API key was not reused. Re-enter credentials if required.'
            : '接口地址来源已变更或无法校验，原已存密钥未自动复用；如需鉴权请重新提供凭据。',
        );
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const showDropdown = modelOptions.length > 0 && !manualModelEntry;

  return (
    <div className="settings-pane-stack">
      <div className="settings-sub-back-bar">
        <button type="button" className="btn btn-compact btn-subtle" onClick={onBack}>
          <IconArrowLeft size={14} />
          <span>{isEn ? 'Back to Account & Models' : '返回账号与模型'}</span>
        </button>
        <strong>{isEn ? 'Model API & Default Model' : '模型接口与默认模型'}</strong>
      </div>

      <SettingsSection title={isEn ? 'Model API Endpoint' : '模型接口配置'}>
        <form onSubmit={(e) => void handleSaveModel(e)} className="settings-inline-pad settings-inline-form">
          <ModelProviderProfileBar
            profiles={savedProfiles}
            activeProfileId={activeProfileId}
            editingProfileId={editingProfileId}
            selectedPresetId={presetId}
            isNewDraft={isNewDraft}
            busy={busy}
            isEn={isEn}
            onSelectProfile={(id) => void handleSelectProfile(id)}
            onNewProfile={handleNewProfile}
            onDuplicateProfile={(id) => void handleDuplicateProfile(id)}
            onDeleteProfile={(id) => void handleDeleteProfile(id)}
            onSelectPreset={handleSelectPreset}
          />

          <div className="settings-form-field">
            <label htmlFor={`${baseId}-prof-name`}>{isEn ? 'Profile Name' : '配置名称'}</label>
            <div className="field-shell">
              <input
                id={`${baseId}-prof-name`}
                type="text"
                className="field-input"
                placeholder={getPresetDisplayName(currentPreset, isEn)}
                autoComplete="off"
                value={profileNameDraft}
                onChange={(e) => {
                  setProfileNameDraft(e.target.value);
                  setProfileNameDirty(true);
                }}
              />
            </div>
          </div>

          <div className="settings-form-field">
            <label htmlFor={`${baseId}-up-url`}>{isEn ? 'API Base URL' : '模型接口地址'}</label>
            <div className="field-shell">
              <input
                id={`${baseId}-up-url`}
                type="url"
                className="field-input mono"
                placeholder={currentPreset.placeholderUrl}
                autoComplete="off"
                spellCheck={false}
                value={upstreamUrlDraft}
                onChange={(e) => {
                  invalidateProbe();
                  setUpstreamUrlDraft(e.target.value);
                  setUpstreamUrlDirty(true);
                }}
              />
            </div>
          </div>

          <div className="settings-form-field">
            <div className="settings-field-row-head">
              <label htmlFor={`${baseId}-up-key`}>
                {currentPreset.apiKeyOptional
                  ? (isEn ? 'API Key (Optional)' : '访问密钥 (可选)')
                  : (isEn ? 'API Key' : '访问密钥 (API Key)')}
              </label>
              <div className="model-profile-actions">
                {upstreamKeyDraft.length > 0 ? (
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    aria-label={showDraftKey ? (isEn ? 'Hide API key' : '隐藏密钥') : (isEn ? 'Show API key' : '显示密钥')}
                    onClick={() => setShowDraftKey((prev) => !prev)}
                  >
                    {showDraftKey ? <IconEyeOff size={12} /> : <IconEye size={12} />}
                    <span>{showDraftKey ? (isEn ? 'Hide' : '隐藏') : (isEn ? 'Show' : '显示')}</span>
                  </button>
                ) : null}
                {effectiveHasStoredKey && !clearStoredKey ? (
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    onClick={() => {
                      invalidateProbe();
                      setClearStoredKey(true);
                      setUpstreamKeyDraft('');
                      setApiKeyDirty(false);
                    }}
                  >
                    <span>{isEn ? 'Clear Saved Key' : '清除已存密钥'}</span>
                  </button>
                ) : null}
              </div>
            </div>
            <div className="field-shell">
              <input
                id={`${baseId}-up-key`}
                type={showDraftKey ? 'text' : 'password'}
                className="field-input mono"
                placeholder={
                  clearStoredKey
                    ? (isEn ? 'Will clear stored key on save' : '保存后将清除已存密钥')
                    : effectiveHasStoredKey
                      ? (editingSavedProfile && !hasSameProfileOrigin(editingSavedProfile.baseUrl, upstreamUrlDraft)
                        ? (isEn
                          ? 'Endpoint origin changed or invalid; re-enter API key if required'
                          : '接口来源已变更或地址无效，原密钥不会复用，如需鉴权请重新输入')
                        : (isEn
                          ? `Saved (${effectiveMaskedKey || '\u2022\u2022\u2022\u2022'}); leave blank to keep`
                          : `已保存（${effectiveMaskedKey || '\u2022\u2022\u2022\u2022'}），留空保持不变`))
                      : currentPreset.apiKeyOptional
                        ? (isEn ? 'Optional for local provider; leave blank if not required' : '本地服务通常无需密钥，可留空')
                        : (isEn ? 'Stored locally; masked by default' : '本地加密保存，默认掩码显示')
                }
                autoComplete="off"
                value={upstreamKeyDraft}
                onChange={(e) => {
                  invalidateProbe();
                  setUpstreamKeyDraft(e.target.value);
                  setApiKeyDirty(true);
                  if (e.target.value.trim()) setClearStoredKey(false);
                }}
              />
            </div>
          </div>

          <div className="settings-form-field">
            <div className="settings-field-row-head">
              <label htmlFor={`${baseId}-def-model`}>{isEn ? 'Default Model' : '默认模型'}</label>
              <div className="model-profile-actions">
                {modelOptions.length > 0 ? (
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    onClick={() => setManualModelEntry((prev) => !prev)}
                  >
                    <span>{manualModelEntry ? (isEn ? 'Pick from List' : '从列表选择') : (isEn ? 'Type Custom ID' : '手动输入')}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="remote-card-mini-copy"
                  disabled={probingModels || testingConn}
                  onClick={() => void handleFetchModels()}
                >
                  <IconRefresh size={12} className={probingModels ? 'is-spinning' : undefined} />
                  <span>{probingModels ? (isEn ? 'Fetching…' : '拉取中…') : (isEn ? 'Fetch Models' : '拉取模型')}</span>
                </button>
              </div>
            </div>
            {showDropdown ? (
              <CdsSelect
                label={isEn ? 'Default Model' : '默认模型'}
                variant="field"
                value={defaultModelDraft}
                options={modelOptions}
                onChange={(val) => {
                  setDefaultModelDraft(val);
                  setDefaultModelDirty(true);
                }}
              />
            ) : (
              <div className="field-shell">
                <input
                  id={`${baseId}-def-model`}
                  type="text"
                  className="field-input mono"
                  placeholder={isEn ? 'Click "Fetch Models" or type a model ID' : '点击「拉取模型」自动读取，或手动输入模型 ID'}
                  value={defaultModelDraft}
                  onChange={(e) => {
                    setDefaultModelDraft(e.target.value);
                    setDefaultModelDirty(true);
                  }}
                />
              </div>
            )}
          </div>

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

          <div className="settings-inline-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={busy || testingConn || probingModels}
              onClick={() => void handleTestConnection()}
            >
              <IconPlug size={14} className={testingConn ? 'is-spinning' : undefined} />
              <span>{testingConn ? (isEn ? 'Testing…' : '测试中…') : (isEn ? 'Test Connection' : '测试连接')}</span>
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Model Config' : '保存模型配置')}
            </button>
          </div>
        </form>
      </SettingsSection>
    </div>
  );
}
