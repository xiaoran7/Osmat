/**
 * Compact Magpie Plugin Lifecycle Card (`apps/web/src/plugins/MagpiePluginLifecycleCard.tsx`).
 * Renders install, conditional legacy migration, and inline-confirmed uninstall actions
 * inside Settings -> Plugins -> Magpie without modifying `SettingsPluginsAndSystemPanels.tsx`.
 * Author: Tanner
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import '../styles/magpie-plugin.css';
import { IconCheck, IconSpark } from '../components/Icons';
import { useI18n } from '../i18n/messages';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';

export interface MagpiePluginLifecycleCardProps {
  magpiePlugin: MagpiePluginStore;
  onToast?: (message: string) => void;
}

type PendingLifecycleAction = 'install' | 'migrate' | 'uninstall' | null;

export function MagpiePluginLifecycleCard({
  magpiePlugin,
  onToast,
}: MagpiePluginLifecycleCardProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const lifecycle = magpiePlugin.lifecycle ?? null;
  const busy = Boolean(magpiePlugin.lifecycleBusy);

  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingLifecycleAction>(null);
  const [errorFeedback, setErrorFeedback] = useState<{ code?: string; message: string } | null>(null);
  const uninstallTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const restoreTriggerFocusRef = useRef(false);

  useEffect(() => {
    if (lifecycle?.state === 'not_installed') {
      restoreTriggerFocusRef.current = false;
      setConfirmingUninstall(false);
    }
  }, [lifecycle?.state]);

  useEffect(() => {
    if (!confirmingUninstall || typeof window === 'undefined') return;
    restoreTriggerFocusRef.current = false;
    const raf = window.requestAnimationFrame(() => {
      confirmCancelRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [confirmingUninstall]);

  useEffect(() => {
    if (typeof window === 'undefined' || confirmingUninstall) return;
    if (!restoreTriggerFocusRef.current || !lifecycle?.state || lifecycle.state === 'not_installed') {
      restoreTriggerFocusRef.current = false;
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      if (!restoreTriggerFocusRef.current) return;
      restoreTriggerFocusRef.current = false;
      uninstallTriggerRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [confirmingUninstall, lifecycle?.state]);

  if (!lifecycle) return null;

  const isNotInstalled = lifecycle.state === 'not_installed';
  const isEnabled = lifecycle.state === 'installed_enabled';

  const statusPillLabel = isNotInstalled
    ? (isEn ? 'Not installed' : '未安装')
    : isEnabled
      ? (isEn ? 'Installed · Enabled' : '已安装 · 已启用')
      : (isEn ? 'Installed · Disabled' : '已安装 · 已停用');

  const statusPillClass = isEnabled ? 'pill pill-ok' : 'pill pill-muted';

  const handleInstall = async () => {
    if (busy || !magpiePlugin.installPlugin) return;
    setErrorFeedback(null);
    setPendingAction('install');
    try {
      const outcome = await magpiePlugin.installPlugin();
      if (outcome.ok) {
        onToast?.(isEn ? 'Magpie plugin installed.' : '已安装 Magpie 插件');
      } else if (outcome.error === 'SUPERSEDED') {
        return;
      } else {
        setErrorFeedback({
          code: outcome.error,
          message: outcome.message || outcome.error || (isEn ? 'Failed to install Magpie plugin.' : '安装 Magpie 插件失败'),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const handleMigrate = async () => {
    if (busy || !magpiePlugin.migrateLegacyPlugin) return;
    setErrorFeedback(null);
    setPendingAction('migrate');
    try {
      const outcome = await magpiePlugin.migrateLegacyPlugin();
      if (outcome.ok) {
        onToast?.(isEn ? 'Migrated legacy Magpie configuration.' : '已迁移旧版 Magpie 配置');
      } else if (outcome.error === 'SUPERSEDED') {
        return;
      } else {
        setErrorFeedback({
          code: outcome.error,
          message: outcome.message || outcome.error || (isEn ? 'Failed to migrate legacy configuration.' : '迁移旧版 Magpie 配置失败'),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const handleConfirmUninstall = async () => {
    if (busy || !magpiePlugin.uninstallPlugin) return;
    setErrorFeedback(null);
    setPendingAction('uninstall');
    try {
      const outcome = await magpiePlugin.uninstallPlugin();
      if (outcome.ok) {
        setConfirmingUninstall(false);
        onToast?.(isEn ? 'Magpie plugin uninstalled.' : '已卸载 Magpie 插件');
      } else if (outcome.error === 'SUPERSEDED') {
        return;
      } else {
        setErrorFeedback({
          code: outcome.error,
          message: outcome.message || outcome.error || (isEn ? 'Failed to uninstall Magpie plugin.' : '卸载 Magpie 插件失败'),
        });
      }
    } finally {
      setPendingAction(null);
    }
  };

  const cancelUninstallConfirmation = () => {
    if (busy) return;
    restoreTriggerFocusRef.current = true;
    setConfirmingUninstall(false);
  };

  const handleConfirmKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelUninstallConfirmation();
    }
  };

  return (
    <section
      className="mp-lifecycle-card"
      aria-label={isEn ? 'Magpie plugin lifecycle' : 'Magpie 插件生命周期管理'}
      data-magpie-lifecycle-state={lifecycle.state}
    >
      <div className="mp-lifecycle-head">
        <div className="mp-lifecycle-title-wrap">
          <IconSpark size={15} />
          <span className="mp-lifecycle-title">
            {isEn ? 'Plugin Lifecycle' : '插件安装状态'}
          </span>
        </div>
        <div className="mp-lifecycle-badges">
          <span className={statusPillClass}>{statusPillLabel}</span>
          {lifecycle.migratedFromLegacy ? (
            <span className="pill pill-muted">{isEn ? 'Migrated' : '已迁移'}</span>
          ) : null}
        </div>
      </div>

      {isNotInstalled ? (
        <>
          <p className="mp-lifecycle-desc">
            {lifecycle.hasLegacyConfig
              ? (isEn
                ? 'Legacy magpie-plugin.json detected. Migrate it directly or install a fresh read-only configuration.'
                : '检测到旧版 magpie-plugin.json，可直接一键迁移，或全新安装只读插件。')
              : (isEn
                ? 'Official read-only gateway plugin for quotas, usage ledger, route tracing, and cloud MCP.'
                : '官方只读网关插件，提供配额查询、用量账本、路由追踪与云端 MCP。')}
          </p>
          <div className="mp-lifecycle-actions">
            <button
              type="button"
              className="btn btn-compact btn-primary"
              disabled={busy}
              onClick={() => void handleInstall()}
            >
              <IconCheck size={14} />
              <span>
                {busy && pendingAction === 'install'
                  ? (isEn ? 'Installing…' : '安装中…')
                  : (isEn ? 'Install plugin' : '安装插件')}
              </span>
            </button>
            {lifecycle.hasLegacyConfig ? (
              <button
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={busy}
                onClick={() => void handleMigrate()}
              >
                <span>
                  {busy && pendingAction === 'migrate'
                    ? (isEn ? 'Migrating…' : '迁移中…')
                    : (isEn ? 'Migrate legacy config' : '迁移旧版配置')}
                </span>
              </button>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <div className="mp-lifecycle-actions">
            {!confirmingUninstall ? (
              <button
                ref={uninstallTriggerRef}
                type="button"
                className="btn btn-compact btn-subtle"
                disabled={busy}
                onClick={() => {
                  setErrorFeedback(null);
                  setConfirmingUninstall(true);
                }}
              >
                <span>{isEn ? 'Uninstall plugin' : '卸载插件'}</span>
              </button>
            ) : null}
          </div>
          {confirmingUninstall ? (
            <div
              className="mp-lifecycle-confirm"
              role="region"
              aria-label={isEn ? 'Confirm Magpie uninstall' : '确认卸载 Magpie 插件'}
              onKeyDown={handleConfirmKeyDown}
            >
              <p className="mp-lifecycle-confirm-text">
                {isEn
                  ? 'Uninstalling removes Magpie configuration, stops telemetry polling, and closes active Magpie views.'
                  : '卸载将移除 Magpie 配置、停止全部遥测轮询并退出当前 Magpie 视图。'}
              </p>
              <div className="mp-lifecycle-actions">
                <button
                  type="button"
                  className="btn btn-compact btn-danger"
                  disabled={busy}
                  onClick={() => void handleConfirmUninstall()}
                >
                  <span>
                    {busy && pendingAction === 'uninstall'
                      ? (isEn ? 'Uninstalling…' : '卸载中…')
                      : (isEn ? 'Confirm uninstall' : '确认卸载')}
                  </span>
                </button>
                <button
                  ref={confirmCancelRef}
                  type="button"
                  className="btn btn-compact btn-subtle"
                  disabled={busy}
                  onClick={cancelUninstallConfirmation}
                >
                  <span>{isEn ? 'Cancel' : '取消'}</span>
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      {errorFeedback ? (
        <div className="mp-lifecycle-error" role="alert">
          {errorFeedback.code && errorFeedback.code !== errorFeedback.message ? (
            <span className="mp-lifecycle-error-code mono">{errorFeedback.code}</span>
          ) : null}
          <span>{errorFeedback.message}</span>
        </div>
      ) : null}
    </section>
  );
}
