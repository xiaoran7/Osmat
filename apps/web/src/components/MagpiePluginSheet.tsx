/**
 * Osmat v2.5.6 — Magpie Cloud-Only Read-Only Gateway Plugin Settings (`MagpiePluginSheet.tsx`).
 * Mounted inline inside Settings multi-level navigation (`SettingsPluginsAndSystemPanels`).
 * Author: Tanner
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import '../styles/magpie-plugin.css';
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
      onToast('请输入有效的 http:// 或 https:// Magpie 网关地址');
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
      onToast(enabled ? 'Magpie 云端插件已保存并启用' : 'Magpie 云端插件已关闭');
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
      onToast(res.ok ? `已连通云端 Magpie（${res.modelsCount ?? 0} 个模型）` : (res.message ?? '探测失败'));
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
          title="启用 Magpie 云端只读插件"
          detail="连接云端 Magpie 网关查询配额、用量、路由追踪与云端 MCP"
          checked={enabled}
          onChange={(next) => { dirtyRef.current = true; setEnabled(next); invalidateProbe(); }}
        />
        <SettingsDivider />
        <SettingsSwitchRow
          icon={<IconShieldKey size={15} />}
          title="复用主模型网关地址与 Key"
          detail={
            config.effectiveBaseUrl
              ? `当前生效：${config.effectiveBaseUrl}`
              : '当 Osmat 主模型接口已指向 Magpie 时可直接复用，无需重复填写'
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
              <span>Magpie 网关地址</span>
            </span>
            <div className="field-shell">
              <input
                type="url"
                className="field-input mono"
                placeholder="https://api.example.com 或内网网关地址"
                value={baseUrl}
                onChange={(e) => { dirtyRef.current = true; setBaseUrl(e.target.value); invalidateProbe(); }}
              />
            </div>
          </label>

          <label className="mp-field">
            <span className="mp-field-label">
              <span>访问密钥 (API Key)</span>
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
                    清除已存密钥
                  </button>
                </span>
              ) : null}
            </span>
            <div className="field-shell">
              <input
                type="password"
                className="field-input mono"
                placeholder={hasSavedCustomKey ? '留空保持已保存的 Key 不变' : '粘贴 Magpie 访问密钥'}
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
        <span className="mp-field-label">指定路由账号（可选）</span>
        <div className="field-shell">
          <input
            type="text"
            className="field-input"
            placeholder="留空按网关自动路由"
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
            <strong>{probeResult.ok ? '云端 Magpie 连接正常' : '连接探测失败'}</strong>
            {probeResult.ok ? (
              <span className={`pill ${probeResult.heldKey ? 'pill-muted' : 'pill-ok'}`}>
                {probeResult.heldKey ? '受限只读模式' : '完整只读遥测'}
              </span>
            ) : null}
          </div>
          <div className="muted-text mono" style={{ fontSize: '0.75rem', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
            {probeResult.ok
              ? `${probeResult.hello?.version ? `v${probeResult.hello.version} · ` : ''}${probeResult.modelsCount ?? 0} 个可用模型 · ${probeResult.baseUrl ?? ''}`
              : (probeResult.message ?? probeResult.error ?? '无法连接')}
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
          <span>{probing ? '探测中…' : '测试连接'}</span>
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
            <span>查看配额看板</span>
          </button>
        ) : null}

        <button type="submit" className="btn btn-primary" style={{ marginLeft: 'auto' }} disabled={savingConfig}>
          <IconCheck size={14} />
          <span>{savingConfig ? '保存中…' : '保存配置'}</span>
        </button>
      </div>
    </form>
  );

  if (inline) return formBody;

  return (
    <BottomSheet open={open} onClose={onClose} title="Magpie 云端网关插件">
      {formBody}
    </BottomSheet>
  );
}
