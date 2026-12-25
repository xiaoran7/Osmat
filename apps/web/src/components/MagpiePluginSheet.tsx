/**
 * Osmat v2.5.6 — Magpie Cloud-Only Read-Only Gateway Plugin Settings (`MagpiePluginSheet.tsx`).
 * Mounted inline inside Settings multi-level navigation (`SettingsPluginsAndSystemPanels`).
 * Author: Tanner
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import '../styles/magpie-plugin.css';
import { useI18n } from '../i18n/messages';
import type { MagpieProbeOutcome } from '../lib/magpiePluginClient';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import { IconCheck, IconRefresh, IconShieldKey, IconSpark } from './Icons';
import { BottomSheet, SettingsDivider, SettingsSwitchRow } from './Primitives';

export interface MagpiePluginSheetProps {
  open: boolean;
  inline?: boolean;
  onClose: () => void;
  magpiePlugin: MagpiePluginStore;
  onToast: (message: string) => void;
  onOpenTelemetry: () => void;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function MagpiePluginSheet({
  open,
  inline = false,
  onClose,
  magpiePlugin,
  onToast,
  onOpenTelemetry,
}: MagpiePluginSheetProps) {
  const { m } = useI18n();
  const { config, savingConfig } = magpiePlugin;
  const [enabled, setEnabled] = useState(config.enabled);
  const [reusePrimary, setReusePrimary] = useState(config.reusePrimaryEndpoint);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [pinnedAccount, setPinnedAccount] = useState(config.pinnedAccount);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<MagpieProbeOutcome | null>(null);
  const dirtyRef = useRef(false);
  const wasOpenRef = useRef(false);
  const probeSeqRef = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);

  const invalidateProbe = () => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    setProbing(false);
    setProbeResult(null);
  };

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      dirtyRef.current = false;
      setClearApiKey(false);
      probeSeqRef.current += 1;
      probeAbortRef.current?.abort();
      probeAbortRef.current = null;
      setProbing(false);
      return;
    }
    if (!justOpened && dirtyRef.current) return;
    setEnabled(config.enabled);
    setReusePrimary(config.reusePrimaryEndpoint);
    setBaseUrl(config.baseUrl);
    setApiKeyDraft('');
    setClearApiKey(false);
    setPinnedAccount(config.pinnedAccount);
    if (justOpened) setProbeResult(null);
  }, [open, config]);

  useEffect(() => () => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
  }, []);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const trimmedBaseUrl = baseUrl.trim();
    if (enabled && !reusePrimary && (!trimmedBaseUrl || !isValidHttpUrl(trimmedBaseUrl))) {
      onToast(m.mpInvalidUrlToast);
      return;
    }
    const ok = await magpiePlugin.saveConfig({
      enabled,
      reusePrimaryEndpoint: reusePrimary,
      baseUrl: reusePrimary ? '' : trimmedBaseUrl,
      ...(!reusePrimary && clearApiKey
        ? { clearApiKey: true }
        : !reusePrimary && apiKeyDraft.trim()
          ? { apiKey: apiKeyDraft.trim() }
          : {}),
      pinnedAccount: pinnedAccount.trim(),
    });
    if (ok) {
      dirtyRef.current = false;
      setApiKeyDraft('');
      setClearApiKey(false);
      onToast(enabled ? m.mpSavedEnabledToast : m.mpSavedDisabledToast);
    }
  };

  const handleProbe = async () => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    const seq = probeSeqRef.current;
    const controller = new AbortController();
    probeAbortRef.current = controller;
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await magpiePlugin.probeConnection(
        {
          reusePrimaryEndpoint: reusePrimary,
          ...(!reusePrimary ? { baseUrl: baseUrl.trim() } : {}),
          ...(!reusePrimary && clearApiKey
            ? { clearApiKey: true }
            : !reusePrimary && apiKeyDraft.trim()
              ? { apiKey: apiKeyDraft.trim() }
              : {}),
        },
        { signal: controller.signal },
      );
      if (seq !== probeSeqRef.current || controller.signal.aborted) return;
      setProbeResult(res);
      onToast(res.ok ? m.mpProbeConnectedToast(res.modelsCount ?? 0) : (res.message ?? m.mpProbeFailedFallback));
    } finally {
      if (seq === probeSeqRef.current) {
        setProbing(false);
      }
    }
  };

  const hasSavedCustomKey = !config.reusePrimaryEndpoint && config.hasApiKey && !clearApiKey;

  const formBody = (
    <form className="mp-settings-form" noValidate onSubmit={(e) => void handleSave(e)}>
      <div className="ht-settings-group">
        <SettingsSwitchRow
          icon={<IconSpark size={15} />}
          title={m.mpEnableTitle}
          detail={m.mpEnableDetail}
          checked={enabled}
          onChange={(next) => { dirtyRef.current = true; setEnabled(next); invalidateProbe(); }}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconShieldKey size={15} />}
          title={m.mpReusePrimaryTitle}
          detail={
            config.effectiveBaseUrl
              ? m.mpReusePrimaryEffective(config.effectiveBaseUrl)
              : m.mpReusePrimaryDetail
          }
          checked={reusePrimary}
          onChange={(next) => {
            dirtyRef.current = true;
            setReusePrimary(next);
            if (next) setClearApiKey(false);
            invalidateProbe();
          }}
        />
      </div>

      {!reusePrimary ? (
        <div className="mp-field-grid">
          <label className="mp-field">
            <span className="mp-field-label">
              <span>{m.mpGatewayUrlLabel}</span>
            </span>
            <div className="field-shell">
              <input
                type="url"
                className="field-input mono"
                placeholder={m.mpGatewayUrlPlaceholder}
                value={baseUrl}
                onChange={(e) => { dirtyRef.current = true; setBaseUrl(e.target.value); invalidateProbe(); }}
              />
            </div>
          </label>

          <label className="mp-field">
            <span className="mp-field-label">
              <span>{m.mpApiKeyLabel}</span>
              {hasSavedCustomKey ? (
                <span className="mp-field-label-actions">
                  {config.apiKeyMasked ? <span className="pill pill-ok mono">{config.apiKeyMasked}</span> : null}
                  <button
                    type="button"
                    className="remote-card-mini-copy"
                    onClick={() => {
                      dirtyRef.current = true;
                      setClearApiKey(true);
                      setApiKeyDraft('');
                      invalidateProbe();
                    }}
                  >
                    {m.mpClearSavedKey}
                  </button>
                </span>
              ) : null}
            </span>
            <div className="field-shell">
              <input
                type="password"
                className="field-input mono"
                placeholder={hasSavedCustomKey ? m.mpApiKeyKeepPlaceholder : m.mpApiKeyPastePlaceholder}
                value={apiKeyDraft}
                onChange={(e) => {
                  dirtyRef.current = true;
                  setApiKeyDraft(e.target.value);
                  if (clearApiKey) setClearApiKey(false);
                  invalidateProbe();
                }}
              />
            </div>
          </label>
        </div>
      ) : null}

      <label className="mp-field">
        <span className="mp-field-label">{m.mpPinnedAccountLabel}</span>
        <div className="field-shell">
          <input
            type="text"
            className="field-input"
            placeholder={m.mpPinnedAccountPlaceholder}
            value={pinnedAccount}
            onChange={(e) => { dirtyRef.current = true; setPinnedAccount(e.target.value); }}
          />
        </div>
      </label>

      {probeResult ? (
        <div
          key={probeResult.ok ? 'probe-ok' : 'probe-err'}
          className={`mp-probe-box ${probeResult.ok ? 'is-ok' : 'is-err'}`}
          role={probeResult.ok ? 'status' : 'alert'}
        >
          <div className="mp-probe-head">
            <strong>{probeResult.ok ? m.mpProbeOkTitle : m.mpProbeErrTitle}</strong>
            {probeResult.ok ? (
              <span className={`pill ${probeResult.heldKey ? 'pill-muted' : 'pill-ok'}`}>
                {probeResult.heldKey ? m.mpHeldKeyBadge : m.mpFullTelemetryBadge}
              </span>
            ) : null}
          </div>
          <div className="muted-text mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
            {probeResult.ok
              ? m.mpProbeModelsSummary(probeResult.hello?.version ?? '', probeResult.modelsCount ?? 0, probeResult.baseUrl ?? '')
              : (probeResult.message ?? probeResult.error ?? m.mpUnableToConnect)}
          </div>
        </div>
      ) : null}

      <div className="mp-sheet-footer">
        <button
          type="button"
          className="btn btn-subtle"
          disabled={probing}
          onClick={() => void handleProbe()}
        >
          <IconRefresh size={14} />
          <span>{probing ? m.mpProbing : m.mpTestConnection}</span>
        </button>

        {config.enabled ? (
          <button
            type="button"
            className="btn btn-subtle"
            onClick={() => {
              onClose();
              onOpenTelemetry();
            }}
          >
            <span>{m.mpOpenQuotaBoard}</span>
          </button>
        ) : null}

        <button type="submit" className="btn btn-primary" style={{ marginLeft: 'auto' }} disabled={savingConfig}>
          <IconCheck size={14} />
          <span>{savingConfig ? m.mpSavingConfig : m.mpSaveConfig}</span>
        </button>
      </div>
    </form>
  );

  if (inline) return formBody;

  return (
    <BottomSheet open={open} onClose={onClose} title={m.mpPluginSheetTitle}>
      {formBody}
    </BottomSheet>
  );
}
