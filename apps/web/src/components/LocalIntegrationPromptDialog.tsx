/**
 * Osmat v2.6.0 — Local Magpie & CCS (CC Switch) Auto-Discovery Prompt & Settings Card (`LocalIntegrationPromptDialog.tsx`).
 * - Auto-discovers locally installed/running Magpie (`:3425`) and CC Switch (`:15721` / local providers)
 *   once connected to local `server-hub` and asks the user via native `<dialog>` whether to connect.
 * - Uses native `<dialog>` `showModal()` with `closedby="any"` + pointer fallback and `autofocus` on the safe dismiss button.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { LocalIntegrationCandidate, LocalIntegrationId } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { connectLocalIntegration, discoverLocalIntegrations } from '../state/productConfigActions';
import type { OsmatProductStore } from '../types/product';
import { IconCheck, IconClose, IconPlug, IconRefresh, IconSpark } from './Icons';
import { SettingsDivider, SettingsSection } from './Primitives';

const DISMISS_STORAGE_KEY = 'osmat.v26.local-integration-dismissed';

export function computeUnconnectedFingerprint(items: ReadonlyArray<LocalIntegrationCandidate>): string {
  return items
    .filter((i) => (i.installed || i.running) && !i.alreadyConnected)
    .map((i) => i.id)
    .sort()
    .join(',');
}

function readDismissedFingerprint(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(DISMISS_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function writeDismissedFingerprint(fp: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (!fp) window.localStorage.removeItem(DISMISS_STORAGE_KEY);
    else window.localStorage.setItem(DISMISS_STORAGE_KEY, fp);
  } catch { /* ignore */ }
}

function IntegrationCandidateRow({
  item,
  isEn,
  busyKey,
  onConnect,
}: {
  item: LocalIntegrationCandidate;
  isEn: boolean;
  busyKey: string | null;
  onConnect: (opts: {
    target: LocalIntegrationId;
    mode: 'proxy' | 'import-provider';
    providerAppType?: string;
    providerId?: string;
  }) => void;
}) {
  const preferredProvider = item.providers?.find((p) => p.isCurrent) ?? item.providers?.[0];
  const isProxyBusy = busyKey === `${item.id}:proxy`;
  const isImportBusy = busyKey === `${item.id}:import-provider`;
  const anyBusy = busyKey !== null;

  return (
    <div className="local-int-card">
      <div className="local-int-card-head">
        <span className="local-int-title-wrap">
          <span className="local-int-icon">{item.id === 'magpie' ? <IconSpark size={15} /> : <IconPlug size={15} />}</span>
          <span className="local-int-name-col">
            <strong>
              {item.name}
              {item.version ? <span className="local-int-ver mono">v{item.version}</span> : null}
            </strong>
            <small className="muted-text">{item.summary}</small>
          </span>
        </span>
        <span className={`pill ${item.alreadyConnected || item.running ? 'pill-ok' : 'pill-muted'}`}>
          {item.alreadyConnected
            ? (isEn ? 'Connected' : '已接入')
            : item.running
              ? (isEn ? 'Running' : '运行中')
              : (isEn ? 'Installed' : '已安装')}
        </span>
      </div>

      <div className="local-int-card-actions">
        {item.id === 'magpie' ? (
          <button
            type="button"
            className={`btn btn-compact ${item.alreadyConnected ? 'btn-subtle' : 'btn-primary'}`}
            disabled={anyBusy}
            onClick={() => onConnect({ target: 'magpie', mode: 'proxy' })}
          >
            <IconCheck size={13} />
            <span>
              {isProxyBusy
                ? (isEn ? 'Connecting…' : '接入中…')
                : item.alreadyConnected
                  ? (isEn ? 'Reconnect Magpie' : '重新同步 Magpie')
                  : (isEn ? 'Connect Magpie' : '一键接入 Magpie')}
            </span>
          </button>
        ) : (
          <>
            {item.running || !preferredProvider ? (
              <button
                type="button"
                className={`btn btn-compact ${item.alreadyConnected ? 'btn-subtle' : 'btn-primary'}`}
                disabled={anyBusy}
                onClick={() => onConnect({ target: 'ccs', mode: 'proxy' })}
              >
                <IconPlug size={13} />
                <span>
                  {isProxyBusy
                    ? (isEn ? 'Connecting…' : '接入中…')
                    : (isEn ? 'Connect CCS Proxy' : '接入 CCS 本地代理')}
                </span>
              </button>
            ) : null}
            {preferredProvider ? (
              <button
                type="button"
                className={`btn btn-compact ${!item.running && !item.alreadyConnected ? 'btn-primary' : 'btn-subtle'}`}
                disabled={anyBusy}
                onClick={() =>
                  onConnect({
                    target: 'ccs',
                    mode: 'import-provider',
                    providerAppType: preferredProvider.appType,
                    providerId: preferredProvider.id,
                  })
                }
              >
                <IconCheck size={13} />
                <span>
                  {isImportBusy
                    ? (isEn ? 'Importing…' : '导入中…')
                    : (isEn
                        ? `Import "${preferredProvider.name}"`
                        : `导入当前配置 (${preferredProvider.name})`)}
                </span>
              </button>
            ) : null}
            {!item.running && preferredProvider ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={anyBusy}
                onClick={() => onConnect({ target: 'ccs', mode: 'proxy' })}
              >
                <span>{isProxyBusy ? (isEn ? 'Connecting…' : '接入中…') : (isEn ? 'Use Local Proxy' : '改用本地代理')}</span>
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function LocalIntegrationPromptDialog({
  store,
  onRefreshMagpiePlugin,
}: {
  store: OsmatProductStore;
  onRefreshMagpiePlugin?: () => Promise<void>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const probedOnceRef = useRef<boolean>(false);

  const [candidates, setCandidates] = useState<LocalIntegrationCandidate[]>([]);
  const [open, setOpen] = useState<boolean>(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (probedOnceRef.current) return;
    if (store.connectionMode !== 'server-hub') return;
    if (store.hostCapabilities.platform === 'android') return;

    let cancelled = false;
    void discoverLocalIntegrations().then((res) => {
      if (cancelled || !res?.ok) return;
      probedOnceRef.current = true;
      const fp = computeUnconnectedFingerprint(res.items);
      if (!fp) return;
      if (readDismissedFingerprint() === fp) return;
      setCandidates(res.items.filter((i) => (i.installed || i.running) && !i.alreadyConnected));
      setOpen(true);
    });
    return () => {
      cancelled = true;
    };
  }, [store.connectionMode, store.hostCapabilities.platform]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) {
        try {
          dialog.showModal();
        } catch { /* ignore in test/headless DOM */ }
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback light-dismiss when `<dialog closedby="any">` is unavailable
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open || typeof HTMLDialogElement === 'undefined') return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => { pressedOutside = isOutside(e); };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) dialog.close('dismiss');
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    return () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }, [open]);

  const handleClose = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog) dialog.returnValue = '';
    setOpen(false);
  }, []);

  const handleConnect = async (opts: {
    target: LocalIntegrationId;
    mode: 'proxy' | 'import-provider';
    providerAppType?: string;
    providerId?: string;
  }) => {
    setBusyKey(`${opts.target}:${opts.mode}`);
    try {
      const res = await connectLocalIntegration({
        ...opts,
        enableMagpiePlugin: opts.target === 'magpie',
      });
      store.pushToast(res.message);
      if (res.ok) {
        const fp = computeUnconnectedFingerprint(candidates);
        if (fp) writeDismissedFingerprint(fp);
        await store.refreshBootstrap();
        if (opts.target === 'magpie') await onRefreshMagpiePlugin?.();
        setOpen(false);
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleNeverAsk = () => {
    const fp = computeUnconnectedFingerprint(candidates);
    if (fp) writeDismissedFingerprint(fp);
    setOpen(false);
  };

  if (!open || candidates.length === 0) return null;

  return (
    <dialog
      ref={dialogRef}
      className="v2-dialog local-int-dialog"
      aria-labelledby={titleId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onClose={handleClose}
    >
      <div className="local-int-dialog-head">
        <h1 id={titleId} className="local-int-dialog-title">
          {isEn ? 'Local AI Gateways Detected' : '发现本机已安装 AI 网关工具'}
        </h1>
        <button
          type="button"
          className="remote-search-clear"
          aria-label={isEn ? 'Close dialog' : '关闭弹窗'}
          onClick={handleClose}
        >
          <IconClose size={14} />
        </button>
      </div>
      <p className="local-int-dialog-sub">
        {isEn
          ? 'Osmat detected local gateway tools on this computer. Choose one to connect automatically (you can always change this later in Settings).'
          : 'Osmat 检测到本机已安装以下模型网关工具，是否立即主动接入？后续可随时在「设置 -> 连接与模型」中切换。'}
      </p>

      <div className="local-int-dialog-list">
        {candidates.map((item) => (
          <IntegrationCandidateRow
            key={item.id}
            item={item}
            isEn={isEn}
            busyKey={busyKey}
            onConnect={(opts) => void handleConnect(opts)}
          />
        ))}
      </div>

      <div className="local-int-dialog-footer">
        <button type="button" className="btn btn-compact btn-subtle" onClick={handleNeverAsk}>
          {isEn ? "Don't Ask Again" : '不再提示'}
        </button>
        <button type="button" className="btn btn-compact btn-subtle" autoFocus onClick={handleClose}>
          {isEn ? 'Maybe Later' : '稍后再说'}
        </button>
      </div>
    </dialog>
  );
}

export function LocalIntegrationsSettingsCard({
  store,
  onRefreshMagpiePlugin,
}: {
  store: OsmatProductStore;
  onRefreshMagpiePlugin?: () => Promise<void>;
}) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [items, setItems] = useState<LocalIntegrationCandidate[]>([]);
  const [scanning, setScanning] = useState<boolean>(false);
  const [scannedOnce, setScannedOnce] = useState<boolean>(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const runScan = useCallback(async () => {
    if (store.connectionMode !== 'server-hub') return;
    setScanning(true);
    try {
      const res = await discoverLocalIntegrations();
      if (res?.ok) setItems(res.items);
      setScannedOnce(true);
    } finally {
      setScanning(false);
    }
  }, [store.connectionMode]);

  useEffect(() => {
    if (store.connectionMode === 'server-hub' && store.hostCapabilities.platform !== 'android') {
      void runScan();
    }
  }, [runScan, store.connectionMode, store.hostCapabilities.platform]);

  if (store.hostCapabilities.platform === 'android' || store.connectionMode !== 'server-hub') {
    return null;
  }

  const handleConnect = async (opts: {
    target: LocalIntegrationId;
    mode: 'proxy' | 'import-provider';
    providerAppType?: string;
    providerId?: string;
  }) => {
    setBusyKey(`${opts.target}:${opts.mode}`);
    try {
      const res = await connectLocalIntegration({
        ...opts,
        enableMagpiePlugin: opts.target === 'magpie',
      });
      store.pushToast(res.message);
      if (res.ok) {
        await store.refreshBootstrap();
        if (opts.target === 'magpie') await onRefreshMagpiePlugin?.();
        await runScan();
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <SettingsSection title={isEn ? 'Local Gateway Auto-Discovery' : '本机网关自动发现 (Magpie / CCS)'}>
      <div className="settings-inline-pad settings-inline-form">
        <div className="settings-status-banner">
          <span className="muted-text" style={{ fontSize: '0.84375rem' }}>
            {items.length > 0
              ? (isEn ? `Detected ${items.length} local tool(s)` : `已发现 ${items.length} 个本机已安装工具，支持一键接入`)
              : scannedOnce
                ? (isEn ? 'No local Magpie or CC Switch installation detected' : '未检测到本机 Magpie 或 CC Switch (CCS)')
                : (isEn ? 'Scanning local gateways…' : '正在扫描本机 Magpie 与 CCS…')}
          </span>
          <button
            type="button"
            className="btn btn-compact btn-subtle"
            disabled={scanning}
            onClick={() => void runScan()}
          >
            <IconRefresh size={13} className={scanning ? 'is-spinning' : undefined} />
            <span>{scanning ? (isEn ? 'Scanning…' : '扫描中…') : (isEn ? 'Rescan' : '重新扫描')}</span>
          </button>
        </div>

        {items.length > 0 ? (
          <>
            <SettingsDivider />
            <div className="local-int-settings-list">
              {items.map((item) => (
                <IntegrationCandidateRow
                  key={item.id}
                  item={item}
                  isEn={isEn}
                  busyKey={busyKey}
                  onConnect={(opts) => void handleConnect(opts)}
                />
              ))}
            </div>
          </>
        ) : null}
      </div>
    </SettingsSection>
  );
}
