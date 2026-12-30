import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { isOpaqueWorkspaceId, normalizeReadableWorkspacePath } from '../lib/agenthubWorkspaceFormat';
import { uniqueRunnerDevices } from '../lib/agenthubRunnerLabels';
import type { SessionExportAction } from '../lib/sessionExport';
import { useActiveRemoteControl } from '../state/activeRemoteControlBridge';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { buildHostTelemetryTargets } from './contextHostTelemetryHelpers';
import {
  IconArrowLeft, IconChat, IconChevronRight, IconCodeLab, IconCopy, IconDownload, IconEdit, IconFileText,
  IconCheckSquare, IconCpu, IconGlobe, IconImage, IconLayers, IconMonitor, IconMoon, IconMoreHorizontal, IconPhone,
  IconPlug, IconPrinter, IconSearch, IconSliders, IconSpark, IconStop, IconSun, IconSwarm, IconTopology,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';
import '../styles/sidechat.css';

type SubmenuKey = 'remote' | 'formats';

export function SessionActionsMenu({ hasActiveChat, dark, onNew, onFind, onExport, onTheme, onSidechat,
  store, agentHub, activeRemoteSession, isMobile, onOpenDesktop, onManageRemote }: {
  hasActiveChat: boolean; dark: boolean; onNew: () => void; onTheme: () => void;
  onFind: () => void; onExport: (format: SessionExportAction) => void; onSidechat?: () => void;
  store: OsmatProductStore; agentHub?: AgentHubGlobalStore;
  activeRemoteSession?: AgentHubGlobalStore['activeSession'];
  isMobile: boolean;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop']; onManageRemote: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const label = isEn ? 'Chat actions' : '会话操作';
  const backLabel = isEn ? `Back to ${label}` : `返回${label}`;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<'main' | SubmenuKey>('main');
  const remoteLabel = isEn ? 'Remote control' : '远控';
  const gateway = store.connectionMode === 'platform-gateway';
  const mobileHost = open && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const activeRemote = activeRemoteSession !== undefined ? activeRemoteSession : (agentHub?.activeSession ?? null);
  const localTools = store.connectionMode === 'server-hub' && !activeRemote;
  const wrap = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const returnFocusSubmenuRef = useRef<SubmenuKey | null>(null);
  const close = useCallback(() => {
    returnFocusSubmenuRef.current = null;
    setOpen(false);
    setPage('main');
  }, []);
  const stepBack = useCallback(() => {
    if (page === 'main') return false;
    returnFocusSubmenuRef.current = page;
    setPage('main');
    return true;
  }, [page]);
  const openSubmenu = useCallback((el: HTMLElement) => {
    if (page !== 'main') return false;
    const key = el.getAttribute?.('data-submenu-trigger');
    if (key !== 'remote' && key !== 'formats') return false;
    returnFocusSubmenuRef.current = null;
    setPage(key);
    return true;
  }, [page]);
  const { menuProps, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open, menuRef, triggerRef, onClose: close, onStepBack: stepBack, onOpenSubmenu: openSubmenu,
    ariaLabel: page === 'formats' ? t.exportMenuAria : page === 'remote' ? remoteLabel : label,
  });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const unregister = registerOverlayBackHandler(page === 'main' ? closeAndRestoreFocus : () => { stepBack(); });
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    if (menuRef.current) menuRef.current.scrollTop = 0;
    const returnKey = page === 'main' ? returnFocusSubmenuRef.current : null;
    returnFocusSubmenuRef.current = null;
    const target = (returnKey
      ? menuRef.current?.querySelector<HTMLElement>(`[data-submenu-trigger="${returnKey}"]:not([disabled])`)
      : null)
      ?? menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])');
    target?.focus({ preventScroll: true });
    return () => {
      unregister();
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
    };
  }, [open, page, close, closeAndRestoreFocus, stepBack]);
  const item = (
    Icon: typeof IconChat,
    text: string,
    action: () => void,
    opts: { nested?: boolean; submenuKey?: SubmenuKey; ariaLabel?: string } = {},
  ) => {
    const { nested = false, submenuKey, ariaLabel } = opts;
    const keepOpen = nested || Boolean(submenuKey);
    return (
      <button
        type="button"
        role="menuitem"
        aria-label={ariaLabel}
        aria-haspopup={submenuKey ? 'menu' : undefined}
        aria-expanded={submenuKey ? false : undefined}
        data-submenu-trigger={submenuKey}
        onClick={() => { if (!keepOpen) closeAndRestoreFocus(); action(); }}
      >
        <Icon size={18} /><span>{text}</span>{submenuKey && <IconChevronRight size={15} />}
      </button>
    );
  };
  const devices = page === 'remote' ? buildHostTelemetryTargets({
    isEn, canQueryLocalHost: false, sessions: agentHub?.sessions ?? [],
    runners: uniqueRunnerDevices(agentHub?.runners ?? [], agentHub?.verifiedLocalRunnerId)
      .filter(runner => mobileHost || (!runner.localDirect && runner.id !== agentHub?.verifiedLocalRunnerId)),
  }).sort((left, right) => Number(right.online) - Number(left.online)) : [];
  const run = store.streamingRun?.sessionId === store.activeSession?.sessionId ? store.streamingRun : null;
  const hasSteps = run?.todos?.length || store.activeSession?.todos?.length;
  const bridgedControl = useActiveRemoteControl();
  const activeRemoteKey = activeRemote ? `${activeRemote.runnerId}::${activeRemote.hubSessionId}` : '';
  const remoteControl = activeRemote && bridgedControl?.sessionKey === activeRemoteKey ? bridgedControl : null;
  const fallbackRemoteWs = activeRemote ? (() => {
    const runner = agentHub?.activeRunner ?? agentHub?.runners.find((r) => r.id === activeRemote.runnerId);
    const mapped = runner?.workspaceLabels?.[activeRemote.workspacePath] || activeRemote.workspacePath || '';
    const norm = normalizeReadableWorkspacePath(mapped);
    return norm && !isOpaqueWorkspaceId(norm) ? norm : '';
  })() : '';
  const remoteWorkspace = remoteControl?.workspace || fallbackRemoteWs;
  const remoteStatusBadge = remoteControl
    ? (remoteControl.pending
      ? (remoteControl.label || '')
      : remoteControl.statusNote
        || (remoteControl.canRelease ? (isEn ? 'In control' : '已接管') : remoteControl.released ? (isEn ? 'Released' : '已释放') : ''))
    : '';
  return <div className="session-actions" ref={wrap}>
    <button type="button" className="remote-icon-btn" ref={triggerRef} aria-label={label} aria-haspopup="menu"
      aria-expanded={open} onClick={() => open ? close() : setOpen(true)}><IconMoreHorizontal size={20} /></button>
    {open && <div className="session-actions-menu" ref={menuRef} {...menuProps}>
      {page === 'remote' ? <>
        {item(IconArrowLeft, remoteLabel, stepBack, { nested: true, ariaLabel: backLabel })}
        <hr />
        {devices.map(device => {
          const available = device.online && agentHub?.browserOnline !== false && !agentHub?.fromCache && !!onOpenDesktop;
          return <button key={device.deviceKey} type="button" role="menuitem" disabled={!available}
            onClick={() => { closeAndRestoreFocus(); onOpenDesktop?.(device); }}>
            <IconMonitor size={18} /><span>{device.deviceName}{device.disambiguator && ` · ${device.disambiguator}`}</span>
            {!available && <small>{agentHub?.fromCache ? (isEn ? 'Syncing' : '同步中') : (isEn ? 'Offline' : '离线')}</small>}
          </button>;
        })}
        {!devices.length && <div className="session-actions-title">{isEn ? 'No workstations connected' : '暂无已连接的工作站'}</div>}
        {item(IconSliders, isEn ? 'Manage devices' : '远控与设备设置', onManageRemote)}
      </> : page === 'formats' ? <>
        {item(IconArrowLeft, t.exportShort, stepBack, { nested: true, ariaLabel: backLabel })}
        <hr />
        {item(IconFileText, t.exportMd, () => onExport('markdown'))}
        {item(IconCodeLab, t.exportJson, () => onExport('json'))}
        {item(IconCopy, t.copyAsMarkdown, () => onExport('copy-markdown'))}
        {item(IconGlobe, t.exportHtml, () => onExport('html'))}
        {item(IconPrinter, t.exportPrintPdf, () => onExport('print'))}
        {item(IconImage, t.exportPng, () => onExport('png'))}
      </> : <>
        {activeRemote && (remoteWorkspace || remoteControl) && <>
          {remoteWorkspace && (
            <div className="session-actions-ws-row" title={remoteWorkspace}>
              <span className={`remote-status-dot ${(remoteControl ? remoteControl.connected : activeRemote.online) ? 'online' : ''}`} aria-hidden="true" />
              <span className="session-actions-ws-path">{remoteWorkspace}</span>
              {remoteStatusBadge ? <span className={`session-actions-ws-badge${remoteControl?.offline ? ' is-offline' : ''}`}>{remoteStatusBadge}</span> : null}
            </div>
          )}
          {remoteControl?.pending ? (
            item(IconStop, remoteControl.stopLabel, remoteControl.onStop)
          ) : remoteControl && (remoteControl.canRelease || remoteControl.canAcquire) ? (
            <button
              type="button"
              role="menuitem"
              disabled={remoteControl.busy}
              onClick={() => {
                closeAndRestoreFocus();
                if (remoteControl.canRelease) remoteControl.onRelease();
                else remoteControl.onAcquire();
              }}
            >
              <IconPlug size={18} />
              <span>{remoteControl.canRelease ? (isEn ? 'Release control' : '释放控制权') : remoteControl.takeoverLabel}</span>
            </button>
          ) : null}
          <hr />
        </>}
        {item(IconMonitor, remoteLabel, () => setPage('remote'), { submenuKey: 'remote' })}
        {item(IconCpu, isEn ? 'Workstation status' : '工作站状态', () => store.openContextSidebar('host'))}
        {!gateway && mobileHost && item(IconPhone, t.tabDevices, () => store.openContextSidebar('devices'))}
        <hr />
        {isMobile && item(IconEdit, t.newChat, onNew)}
        {isMobile && hasActiveChat && <>
          {onSidechat && item(IconChat, isEn ? 'Sidechat' : '侧聊', onSidechat)}
          {item(IconSearch, isEn ? 'Find in chat' : '在会话中查找', onFind)}
          {item(IconDownload, t.exportShort, () => setPage('formats'), { submenuKey: 'formats' })}
        </>}
        {activeRemote && item(IconSwarm, isEn ? 'Subagents' : '子代理', () => store.openContextSidebar('subagents'))}
        {(isMobile || activeRemote) && <hr />}
        {(!gateway || activeRemote) && item(IconFileText, t.tabFiles, () => store.openContextSidebar('files'))}
        {item(IconLayers, t.tabReview, () => store.openContextSidebar('review'))}
        {!gateway && item(IconSpark, t.tabPrompts, () => store.openContextSidebar('prompts'))}
        {!activeRemote && !!hasSteps && item(IconCheckSquare, t.currentSteps, () => store.openContextSidebar('steps'))}
        {localTools && <>
          <hr />
          {item(IconTopology, t.tabCollab, () => store.openContextSidebar('collab'))}
          {item(IconSwarm, t.tabTeam, () => store.openContextSidebar('team'))}
          {item(IconCheckSquare, t.tabBoard, () => store.openContextSidebar('board'))}
        </>}
        {isMobile && <><hr />{item(dark ? IconSun : IconMoon, dark ? t.switchToLight : t.switchToDark, onTheme)}</>}
      </>}
    </div>}
  </div>;
}
