/**
 * Osmat v2.5.4 — Built-in Dovet Relay v2 Plugin Settings Panel (`DovetPluginSheet.tsx`).
 * Mounted inline inside Settings (`SettingsPluginsAndSystemPanels`). Zero UI residue when disabled.
 * Author: Tanner
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import '../styles/dovet-stage.css';
import '../styles/dovet-overlays.css';
import type { DovetProbeResult } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import { IconCheck, IconDovet, IconRefresh, IconShieldKey, IconSpark } from './Icons';
import { BottomSheet, SettingsDivider, SettingsSwitchRow } from './Primitives';

export interface DovetPluginSheetProps {
  open: boolean;
  inline?: boolean;
  onClose: () => void;
  dovetPlugin: DovetPluginStore;
  onToast: (message: string) => void;
  onOpenDovetStage: () => void;
}

export function DovetPluginSheet({
  open,
  inline = false,
  onClose,
  dovetPlugin,
  onToast,
  onOpenDovetStage,
}: DovetPluginSheetProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const { config, savingConfig } = dovetPlugin;

  const [enabled, setEnabled] = useState(config.enabled);
  const [enableAgentTools, setEnableAgentTools] = useState(config.enableAgentTools);
  const [autoDiscover, setAutoDiscover] = useState(config.autoDiscoverLocalConfig);
  const [serverUrl, setServerUrl] = useState(config.serverUrl);
  const [authDraft, setAuthDraft] = useState('');
  const [clearAuth, setClearAuth] = useState(false);
  const [defaultRoom, setDefaultRoom] = useState(config.defaultRoom);
  const [senderName, setSenderName] = useState(config.senderName);
  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<DovetProbeResult | null>(null);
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
      probeSeqRef.current += 1;
      probeAbortRef.current?.abort();
      probeAbortRef.current = null;
      setProbing(false);
      return;
    }
    if (!justOpened && dirtyRef.current) return;
    setEnabled(config.enabled);
    setEnableAgentTools(config.enableAgentTools);
    setAutoDiscover(config.autoDiscoverLocalConfig);
    setServerUrl(config.serverUrl);
    setAuthDraft('');
    setClearAuth(false);
    setDefaultRoom(config.defaultRoom);
    setSenderName(config.senderName);
    if (justOpened) setProbeResult(null);
  }, [open, config]);

  useEffect(() => () => {
    probeSeqRef.current += 1;
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
  }, []);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await dovetPlugin.saveConfig({
      enabled,
      enableAgentTools,
      autoDiscoverLocalConfig: autoDiscover,
      serverUrl: serverUrl.trim(),
      ...(clearAuth ? { clearAuthCode: true } : authDraft.trim() ? { authCode: authDraft.trim() } : {}),
      defaultRoom: defaultRoom.trim(),
      senderName: senderName.trim() || 'Osma',
    });
    if (ok) {
      dirtyRef.current = false;
      setAuthDraft('');
      setClearAuth(false);
      onToast(
        enabled
          ? (isEn ? 'Dovet Relay plugin saved & enabled' : 'Dovet 跨端互传插件已保存并启用')
          : (isEn ? 'Dovet Relay plugin disabled' : 'Dovet 跨端互传插件已关闭'),
      );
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
      const res = await dovetPlugin.probeConnection(
        {
          ...(serverUrl.trim() ? { serverUrl: serverUrl.trim() } : {}),
          ...(clearAuth ? { clearAuthCode: true } : authDraft.trim() ? { authCode: authDraft.trim() } : {}),
        },
        { signal: controller.signal },
      );
      if (seq !== probeSeqRef.current || controller.signal.aborted) return;
      setProbeResult(res);
      onToast(
        res.ok
          ? (isEn
              ? `Connected to Dovet Relay v${res.protocolVersion ?? 2} (${res.latencyMs}ms)`
              : `已连通 Dovet Relay v${res.protocolVersion ?? 2}（${res.latencyMs}ms，${res.roomsCount ?? 0} 个频道）`)
          : (res.message ?? 'Dovet 服务探测失败'),
      );
    } finally {
      if (seq === probeSeqRef.current) {
        setProbing(false);
      }
    }
  };

  const sourceLabel =
    config.configSource === 'local-file'
      ? (isEn ? 'Local Dovet config (read-only)' : '自动复用本机 Dovet 配置（只读）')
      : config.configSource === 'env'
        ? (isEn ? 'Environment variable' : '环境变量')
        : config.configSource === 'saved'
          ? (isEn ? 'Saved in Osmat' : 'Osmat 已保存配置')
          : (isEn ? 'Enter your relay URL' : '请填写中转服务地址');

  const formBody = (
      <form className="mp-settings-form" noValidate onSubmit={(e) => void handleSave(e)}>
        <div className="ht-settings-group">
          <SettingsSwitchRow
            icon={<IconDovet size={15} />}
            title={isEn ? 'Enable Dovet Relay v2' : '启用 Dovet 跨端互传'}
            detail={
              isEn
                ? 'Top-bar Dovet stage, chat inbox picker, and 1-click reply push to phone'
                : '开启顶栏 Dovet 工作台、对话内收件箱选图/文件与一键推手机'
            }
            checked={enabled}
            onChange={(next) => { dirtyRef.current = true; setEnabled(next); invalidateProbe(); }}
          />
          <SettingsDivider />
          <SettingsSwitchRow
            icon={<IconSpark size={15} />}
            title={isEn ? 'Expose Native Tools to Osma' : '向 Osma 注入原生 Dovet 工具'}
            detail={
              isEn
                ? 'Injects dovet_deliver, dovet_inbox, dovet_pull & dovet_rooms with dual security guardrails'
                : '让 Osma 原生收发成品与手机素材（内置硬安全围栏 + 杂项拦截护栏）'
            }
            checked={enableAgentTools}
            onChange={(next) => { dirtyRef.current = true; setEnableAgentTools(next); }}
          />
          <SettingsDivider />
          <SettingsSwitchRow
            icon={<IconShieldKey size={15} />}
            title={isEn ? 'Auto-reuse Local Dovet Config' : '自动只读复用本机 Dovet 配置'}
            detail={
              config.discoveredLocalPath
                ? (isEn ? 'Local Dovet desktop configuration detected (read-only)' : '已自动识别本机 Dovet 桌面端配置（只读）')
                : (isEn
                    ? 'Automatically detects local Dovet desktop configuration read-only'
                    : 'Windows / Linux 下自动只读探测本机 Dovet 桌面端配置，免重复填写')
            }
            checked={autoDiscover}
            onChange={(next) => { dirtyRef.current = true; setAutoDiscover(next); invalidateProbe(); }}
          />
        </div>

        <div className="dovet-form-fields">
          <label className="dovet-field">
            <span className="dovet-field-label">
              <span>{isEn ? 'Relay Server URL' : '中转服务地址'}</span>
            </span>
            <input
              type="url"
              value={serverUrl}
              onChange={(e) => { dirtyRef.current = true; setServerUrl(e.target.value); invalidateProbe(); }}
              placeholder={config.effectiveServerUrl || 'https://clip.example.org'}
            />
          </label>

          <label className="dovet-field">
            <span className="dovet-field-label">
              <span>{isEn ? 'Access Code (Bearer Auth)' : '访问密码（Auth Code）'}</span>
              {config.hasAuthCode && !clearAuth ? (
                <button
                  type="button"
                  className="remote-card-mini-copy"
                  onClick={() => { dirtyRef.current = true; setClearAuth(true); setAuthDraft(''); invalidateProbe(); }}
                >
                  {isEn ? 'Clear saved' : '清除已存密码'}
                </button>
              ) : null}
            </span>
            <input
              type="password"
              value={authDraft}
              onChange={(e) => {
                dirtyRef.current = true;
                setAuthDraft(e.target.value);
                if (clearAuth) setClearAuth(false);
                invalidateProbe();
              }}
              placeholder={
                config.hasAuthCode && !clearAuth
                  ? `${isEn ? 'Saved' : '已配置'} (${config.authCodePreview || '••••'}) — ${isEn ? 'leave blank to keep' : '留空保持不变'}`
                  : (isEn ? 'Enter relay auth code (optional if open)' : '输入中转访问密码（仅安全保存在本机配置中）')
              }
              autoComplete="off"
            />
          </label>

          <div className="dovet-field-grid">
            <label className="dovet-field">
              <span className="dovet-field-label">{isEn ? 'Default Room' : '默认交付频道'}</span>
              <input
                type="text"
                value={defaultRoom}
                onChange={(e) => { dirtyRef.current = true; setDefaultRoom(e.target.value); }}
                placeholder="osmat"
              />
            </label>
            <label className="dovet-field">
              <span className="dovet-field-label">{isEn ? 'Sender Label' : '发送者展示名'}</span>
              <input
                type="text"
                value={senderName}
                onChange={(e) => { dirtyRef.current = true; setSenderName(e.target.value); }}
                placeholder="Osma"
              />
            </label>
          </div>
        </div>

        <div className="dovet-config-meta-strip">
          <span>{isEn ? 'Config source' : '当前生效来源'}</span>
          <strong className="tabular">{sourceLabel}</strong>
        </div>

        {probeResult ? (
          <div
            key={probeResult.ok ? 'probe-ok' : 'probe-err'}
            className={`dovet-probe-card${probeResult.ok ? ' is-ok' : ' is-err'}`}
            role={probeResult.ok ? 'status' : 'alert'}
          >
            <div className="dovet-probe-head">
              <strong>{probeResult.ok ? (isEn ? 'Relay Reachable' : '中转连通正常') : (isEn ? 'Probe Failed' : '连通探测失败')}</strong>
              <span className="tabular">{probeResult.latencyMs} ms</span>
            </div>
            <p style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
              {probeResult.ok
                ? `Protocol v${probeResult.protocolVersion ?? 2} · ${probeResult.roomsCount ?? 0} ${isEn ? 'rooms' : '个活跃频道'} · ${probeResult.serverUrl}`
                : (probeResult.message ?? probeResult.error)}
            </p>
          </div>
        ) : null}

        <div className="dovet-sheet-actions">
          <button
            type="button"
            className="btn btn-subtle"
            disabled={probing}
            onClick={() => void handleProbe()}
          >
            <IconRefresh size={14} className={probing ? 'is-spinning' : undefined} />
            <span>{probing ? (isEn ? 'Probing…' : '检测中…') : (isEn ? 'Test Connection' : '检测连通与延迟')}</span>
          </button>
          <button type="submit" className="btn btn-primary" disabled={savingConfig}>
            <IconCheck size={14} />
            <span>{savingConfig ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save Settings' : '保存配置')}</span>
          </button>
        </div>

        {config.enabled ? (
          <button
            type="button"
            className="btn btn-subtle dovet-open-stage-btn"
            onClick={() => {
              onClose();
              onOpenDovetStage();
            }}
          >
            <IconDovet size={15} />
            <span>{isEn ? 'Open Dovet Transfer Workspace' : '打开 Dovet 跨端互传工作台'}</span>
          </button>
        ) : null}
      </form>
  );

  if (inline) return formBody;

  return (
    <BottomSheet open={open} onClose={onClose} title={isEn ? 'Dovet Cross-Device Relay' : 'Dovet 跨端互传插件'}>
      {formBody}
    </BottomSheet>
  );
}
