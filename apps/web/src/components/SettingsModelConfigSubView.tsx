/**
 * Model API Endpoint, Provider Presets, Saved Profiles & Connection Test sub-view.
 * Owns monotonic model-probe/test race guard, draft dirty state, and bootstrap-before-select ordering.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import type { ModelDescriptor, ModelGenerationParams } from '@osmat/protocol';
import {
  getModelProviderPreset,
  getPresetDisplayName,
  inferPresetIdFromBaseUrl,
  type ModelProviderPresetId,
} from '../constants/modelProviderPresets';
import { applyPostBootstrapModelSelection } from '../state/composerPreferences';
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
  buildApiKeyEntryPatches,
  createEmptyDraftApiKeyEntry,
  inspectDraftKeyPoolPresence,
  resolveFirstEnabledDraftKey,
  toDraftApiKeyEntries,
  type DraftApiKeyEntry,
} from '../state/modelProviderKeyPool';
import {
  createModelProbeGuard,
  isMaskedApiKeyPlaceholder,
  probeEndpointModels,
} from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { GenerationParamsFields } from './GenerationParamsFields';
import { IconAlertFence, IconCheck, IconPlug, IconRefresh } from './Icons';
import { DetailTitle } from './DetailTitle';
import { ModelProviderProfileBar } from './ModelProviderProfileBar';
import { ModelVendorIcon } from './ModelVendorIcon';
import { ModalDialog, SettingsSection } from './Primitives';
import { SettingsProviderApiKeyPool } from './SettingsProviderApiKeyPool';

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
  const [apiKeysDraft, setApiKeysDraft] = useState<DraftApiKeyEntry[]>(() =>
    toDraftApiKeyEntries(initialActiveProfile ?? {
      apiKey: store.settings.upstreamApiKey ?? '',
      hasApiKey: store.settings.hasUpstreamApiKey,
      apiKeyMasked: store.settings.upstreamApiKeyMasked,
    }),
  );
  const [apiKeysDirty, setApiKeysDirty] = useState<boolean>(false);
  const [probedModels, setProbedModels] = useState<ModelDescriptor[] | null>(null);
  const [probingModels, setProbingModels] = useState<boolean>(false);
  const [testingConn, setTestingConn] = useState<boolean>(false);
  const [connTestResult, setConnTestResult] = useState<ConnectionTestResult | null>(null);
  const [manualModelEntry, setManualModelEntry] = useState<boolean>(false);
  const [defaultModelDraft, setDefaultModelDraft] = useState<string>(
    initialActiveProfile?.defaultModelId ?? store.settings.defaultModelId,
  );
  const [defaultModelDirty, setDefaultModelDirty] = useState<boolean>(false);
  const [generationParamsDraft, setGenerationParamsDraft] = useState<ModelGenerationParams | undefined>(
    initialActiveProfile?.generationParams,
  );
  const [generationParamsDirty, setGenerationParamsDirty] = useState<boolean>(false);
  const [pendingDeleteProfileId, setPendingDeleteProfileId] = useState<string | null>(null);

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
    setApiKeysDraft(toDraftApiKeyEntries(asNew ? null : profile));
    setApiKeysDirty(false);
    setDefaultModelDraft(profile?.defaultModelId ?? '');
    setDefaultModelDirty(false);
    setGenerationParamsDraft(profile?.generationParams);
    setGenerationParamsDirty(false);
    setManualModelEntry(false);
  };

  useEffect(() => () => probeGuardRef.current?.invalidate(), []);
  useEffect(() => {
    if (!settingsOpen) {
      invalidateProbe();
      setPendingDeleteProfileId(null);
    }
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
    if (!apiKeysDirty) setApiKeysDraft(toDraftApiKeyEntries(target));
    if (!defaultModelDirty) setDefaultModelDraft(target.defaultModelId);
    if (!generationParamsDirty) setGenerationParamsDraft(target.generationParams);
  }, [
    isNewDraft,
    savedProfiles,
    editingProfileId,
    activeProfileId,
    profileNameDirty,
    upstreamUrlDirty,
    apiKeysDirty,
    defaultModelDirty,
    generationParamsDirty,
  ]);

  const effectiveHasStoredKey = isNewDraft
    ? false
    : Boolean(editingSavedProfile?.hasApiKey || editingSavedProfile?.apiKeys?.some((k) => k.hasKey) || store.settings.hasUpstreamApiKey);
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
    const result = await store.refreshBootstrap();
    applyPostBootstrapModelSelection(result, nextModelId, storeRef.current.setSelectedModelId);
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

  const pendingDeleteTarget = useMemo(() => {
    if (!pendingDeleteProfileId) return null;
    const removed = savedProfiles.find((p) => p.id === pendingDeleteProfileId);
    if (!removed) return null;
    return { removed, ...removeModelProfile(savedProfiles, activeProfileId, removed.id) };
  }, [pendingDeleteProfileId, savedProfiles, activeProfileId]);

  const handleRequestDeleteProfile = (targetId: string) => {
    if (busyRef.current) return;
    if (!savedProfiles.some((p) => p.id === targetId)) return;
    setPendingDeleteProfileId(targetId);
  };

  const handleConfirmDeleteProfile = async () => {
    if (busyRef.current || !pendingDeleteTarget) return;
    const { removed, profiles: nextList, activeModelProfileId: nextActiveId, activeProfile } = pendingDeleteTarget;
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
      setPendingDeleteProfileId(null);
    }
  };

  const handleSelectPreset = (nextPresetId: ModelProviderPresetId) => {
    const nextPreset = getModelProviderPreset(nextPresetId);
    invalidateProbe();
    setPresetId(nextPresetId);
    setApiKeysDraft([createEmptyDraftApiKeyEntry()]);
    setApiKeysDirty(true);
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
      const firstDraftKey = resolveFirstEnabledDraftKey(apiKeysDraft);
      const { allCleared } = inspectDraftKeyPoolPresence(apiKeysDraft, isMaskedApiKeyPlaceholder);
      const outcome = await probeEndpointModels({
        baseUrl: upstreamUrlDraft.trim(),
        apiKey: allCleared ? '' : firstDraftKey,
        clearApiKey: allCleared || (isNewDraft && !firstDraftKey),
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
      const firstDraftKey = resolveFirstEnabledDraftKey(apiKeysDraft);
      const { allCleared } = inspectDraftKeyPoolPresence(apiKeysDraft, isMaskedApiKeyPlaceholder);
      const result = await testModelProviderConnection({
        baseUrl: upstreamUrlDraft.trim(),
        apiKey: allCleared ? '' : firstDraftKey,
        clearApiKey: allCleared || (isNewDraft && !firstDraftKey),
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
    const trimmedModel = defaultModelDraft.trim();
    const trimmedName = profileNameDraft.trim() || getPresetDisplayName(currentPreset, isEn);
    const keyPresence = inspectDraftKeyPoolPresence(apiKeysDraft, isMaskedApiKeyPlaceholder);
    const apiKeyPatches = buildApiKeyEntryPatches(apiKeysDraft, isMaskedApiKeyPlaceholder);
    const firstExplicitKey = resolveFirstEnabledDraftKey(apiKeysDraft);
    const clearAllKeys = keyPresence.allCleared;

    const originIssue = checkProfileSaveOriginBinding({
      baseUrl: trimmedUrl,
      previousBaseUrl: editingSavedProfile?.baseUrl,
      hasExplicitNewKey: keyPresence.hasExplicitNewKey,
      hasStoredKey: keyPresence.hasStoredKey || effectiveHasStoredKey,
      clearStoredKey: clearAllKeys,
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
      const keepStoredKey = !clearAllKeys && originIssue !== 'origin_changed_key_not_reused';
      const updatedEntry: ModelProviderProfile = {
        id: targetId,
        name: trimmedName,
        presetId,
        baseUrl: trimmedUrl,
        apiKey: clearAllKeys ? '' : firstExplicitKey || (keepStoredKey ? (editingSavedProfile?.apiKey ?? '') : ''),
        hasApiKey: clearAllKeys ? false : Boolean(firstExplicitKey || (keepStoredKey && effectiveHasStoredKey)),
        apiKeyMasked: clearAllKeys ? '' : keepStoredKey ? effectiveMaskedKey : '',
        defaultModelId: trimmedModel,
        ...(generationParamsDraft ? { generationParams: generationParamsDraft } : {}),
      };

      const nextList = exists
        ? savedProfiles.map((p) => (p.id === targetId ? updatedEntry : p))
        : [...savedProfiles, updatedEntry];

      const keyOverrides = new Map<string, { apiKey?: string; apiKeys?: typeof apiKeyPatches; clearApiKey?: boolean }>();
      if (clearAllKeys) {
        keyOverrides.set(targetId, { clearApiKey: true, apiKeys: [] });
      } else {
        keyOverrides.set(targetId, { apiKeys: apiKeyPatches });
      }

      const saved = await store.updateSettings({
        modelProfiles: toProfilePatches(nextList, keyOverrides),
        activeModelProfileId: targetId,
        upstreamBaseUrl: trimmedUrl,
        ...(clearAllKeys
          ? { clearUpstreamApiKey: true }
          : firstExplicitKey
            ? { upstreamApiKey: firstExplicitKey }
            : {}),
        defaultModelId: trimmedModel,
      });
      if (!saved) return;
      setIsNewDraft(false);
      setEditingProfileId(targetId);
      setProfileNameDirty(false);
      setUpstreamUrlDirty(false);
      setApiKeysDirty(false);
      setDefaultModelDirty(false);
      setGenerationParamsDirty(false);
      await syncAfterSettingsSave(trimmedModel);
      if (originIssue === 'origin_changed_key_not_reused') {
        pushUniqueToast(
          isEn
            ? 'Endpoint origin changed; previous API keys were not reused. Re-enter credentials if required.'
            : '接口地址来源已变更或无法校验，原已存密钥未自动复用；如需鉴权请重新提供凭据。',
        );
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const showDropdown = modelOptions.length > 0 && !manualModelEntry;
  const modelId = defaultModelDraft.trim();
  const dropdownOptions = showDropdown && !modelOptions.some((option) => option.value === modelId)
    ? [{ value: modelId, label: modelId || (isEn ? 'Select a model' : '选择模型') }, ...modelOptions]
    : modelOptions;

  return (
    <div className="settings-pane-stack">
      <DetailTitle title={isEn ? 'Model API & Default Model' : '模型接口与默认模型'} onBack={onBack} />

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
            onDeleteProfile={handleRequestDeleteProfile}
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

          <SettingsProviderApiKeyPool
            baseId={`${baseId}-pool`}
            entries={apiKeysDraft}
            apiKeyOptional={Boolean(currentPreset.apiKeyOptional)}
            originChanged={Boolean(editingSavedProfile && !hasSameProfileOrigin(editingSavedProfile.baseUrl, upstreamUrlDraft))}
            busy={busy}
            isEn={isEn}
            onChange={(nextEntries) => {
              invalidateProbe();
              setApiKeysDraft(nextEntries);
              setApiKeysDirty(true);
            }}
          />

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
                id={`${baseId}-def-model`}
                label={isEn ? 'Default Model' : '默认模型'}
                variant="field"
                value={modelId}
                options={dropdownOptions}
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

          <GenerationParamsFields
            variant="settings"
            idPrefix={`${baseId}-gen`}
            value={generationParamsDraft}
            modelMaxOutputTokens={effectiveModels.find((m) => m.id === defaultModelDraft)?.maxOutputTokens}
            disabled={busy}
            onChange={(next) => {
              setGenerationParamsDraft(next);
              setGenerationParamsDirty(true);
            }}
          />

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

      {pendingDeleteTarget ? (
        <ModalDialog
          open
          onClose={() => { if (!busyRef.current) setPendingDeleteProfileId(null); }}
          titleId={`${baseId}-delete-profile-title`}
          title={isEn ? `Delete "${pendingDeleteTarget.removed.name}"?` : `删除 "${pendingDeleteTarget.removed.name}"？`}
        >
          <p className="muted-text" style={{ margin: 0 }}>
            {isEn
              ? 'Its saved API key will be permanently removed and cannot be undone.'
              : '此配置的已存访问密钥会一并永久删除，无法恢复。'}
            {pendingDeleteTarget.removed.id === activeProfileId && pendingDeleteTarget.activeProfile
              ? (isEn
                ? ` "${pendingDeleteTarget.activeProfile.name}" will become the active profile.`
                : `当前配置将切换为 "${pendingDeleteTarget.activeProfile.name}"。`)
              : ''}
          </p>
          <div className="settings-inline-actions">
            <button
              type="button"
              className="btn btn-compact btn-subtle"
              disabled={busy}
              onClick={() => setPendingDeleteProfileId(null)}
            >
              {isEn ? 'Cancel' : '取消'}
            </button>
            <button
              type="button"
              className="btn btn-compact btn-danger"
              disabled={busy}
              onClick={() => { void handleConfirmDeleteProfile(); }}
            >
              {busy ? (isEn ? 'Deleting…' : '删除中…') : (isEn ? 'Delete' : '删除')}
            </button>
          </div>
        </ModalDialog>
      ) : null}
    </div>
  );
}
