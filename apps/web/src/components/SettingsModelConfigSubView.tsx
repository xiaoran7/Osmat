/**
 * Model API Endpoint & Default Model sub-view extracted from SettingsConnectionPanel.
 * Owns monotonic model-probe race guard, draft dirty state, and bootstrap-before-select ordering.
 * Author: Tanner
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import type { ModelDescriptor } from '@osmat/protocol';
import {
  createModelProbeGuard,
  isMaskedApiKeyPlaceholder,
  probeEndpointModels,
} from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { IconArrowLeft, IconRefresh } from './Icons';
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
  const [upstreamUrlDraft, setUpstreamUrlDraft] = useState<string>(store.settings.upstreamBaseUrl);
  const [upstreamUrlDirty, setUpstreamUrlDirty] = useState<boolean>(false);
  const [upstreamKeyDraft, setUpstreamKeyDraft] = useState<string>(store.settings.upstreamApiKey || '');
  const [apiKeyDirty, setApiKeyDirty] = useState<boolean>(false);
  const [clearStoredKey, setClearStoredKey] = useState<boolean>(false);
  const [probedModels, setProbedModels] = useState<ModelDescriptor[] | null>(null);
  const [probingModels, setProbingModels] = useState<boolean>(false);
  const [manualModelEntry, setManualModelEntry] = useState<boolean>(false);
  const [defaultModelDraft, setDefaultModelDraft] = useState<string>(store.settings.defaultModelId);
  const [defaultModelDirty, setDefaultModelDirty] = useState<boolean>(false);

  const storeRef = useRef<OsmatProductStore>(store);
  storeRef.current = store;
  const probeGuardRef = useRef<ReturnType<typeof createModelProbeGuard> | null>(null);
  if (!probeGuardRef.current) probeGuardRef.current = createModelProbeGuard();

  const invalidateProbe = () => {
    probeGuardRef.current?.invalidate();
    setProbingModels(false);
    setProbedModels(null);
  };

  useEffect(() => () => probeGuardRef.current?.invalidate(), []);
  useEffect(() => {
    if (!settingsOpen) invalidateProbe();
  }, [settingsOpen]);

  useEffect(() => {
    if (!upstreamUrlDirty) setUpstreamUrlDraft(store.settings.upstreamBaseUrl);
  }, [upstreamUrlDirty, store.settings.upstreamBaseUrl]);
  useEffect(() => {
    if (!apiKeyDirty && !clearStoredKey) setUpstreamKeyDraft(store.settings.upstreamApiKey || '');
  }, [apiKeyDirty, clearStoredKey, store.settings.upstreamApiKey]);
  useEffect(() => {
    if (!defaultModelDirty) setDefaultModelDraft(store.settings.defaultModelId);
  }, [defaultModelDirty, store.settings.defaultModelId]);

  const effectiveModels = probedModels ?? store.models;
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

  const handleFetchModels = async () => {
    const guard = probeGuardRef.current!;
    const { seq, signal } = guard.start();
    setProbingModels(true);
    try {
      const outcome = await probeEndpointModels({
        baseUrl: upstreamUrlDraft.trim(),
        apiKey: clearStoredKey ? '' : upstreamKeyDraft.trim(),
        clearApiKey: clearStoredKey,
        savedMaskedKey: store.settings.upstreamApiKeyMasked,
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

  const handleSaveModel = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const trimmedKey = upstreamKeyDraft.trim();
      const shouldSaveKey =
        apiKeyDirty && trimmedKey.length > 0 && !isMaskedApiKeyPlaceholder(trimmedKey, store.settings.upstreamApiKeyMasked);
      const saved = await store.updateSettings({
        upstreamBaseUrl: upstreamUrlDraft.trim(),
        ...(clearStoredKey
          ? { clearUpstreamApiKey: true }
          : shouldSaveKey
            ? { upstreamApiKey: trimmedKey }
            : {}),
        defaultModelId: defaultModelDraft.trim(),
      });
      if (!saved) return;
      setUpstreamUrlDirty(false);
      setApiKeyDirty(false);
      setClearStoredKey(false);
      setDefaultModelDirty(false);
      const nextModelId = defaultModelDraft.trim();
      invalidateProbe();
      await store.refreshBootstrap();
      if (nextModelId) storeRef.current.setSelectedModelId(nextModelId);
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
          <div className="settings-form-field">
            <label htmlFor={`${baseId}-up-url`}>{isEn ? 'API Base URL' : '模型接口地址'}</label>
            <div className="field-shell">
              <input
                id={`${baseId}-up-url`}
                type="url"
                className="field-input mono"
                placeholder="https://api.openai.com"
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
              <label htmlFor={`${baseId}-up-key`}>{isEn ? 'API Key' : '访问密钥 (API Key)'}</label>
              {store.settings.hasUpstreamApiKey && !clearStoredKey ? (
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
            <div className="field-shell">
              <input
                id={`${baseId}-up-key`}
                type="password"
                className="field-input mono"
                placeholder={
                  clearStoredKey
                    ? (isEn ? 'Will clear stored key on save' : '保存后将清除已存密钥')
                    : store.settings.hasUpstreamApiKey
                      ? (isEn ? `Saved (${store.settings.upstreamApiKeyMasked || '••••'}); leave blank to keep` : `已加密保存（${store.settings.upstreamApiKeyMasked || '••••'}），留空保持不变`)
                      : (isEn ? 'Encrypted locally; leave blank to reuse hub auth' : '本地加密保存，留空则复用已登录服务')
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
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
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
                  disabled={probingModels}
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

          <div className="settings-inline-actions">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Model Config' : '保存模型配置')}
            </button>
          </div>
        </form>
      </SettingsSection>
    </div>
  );
}
