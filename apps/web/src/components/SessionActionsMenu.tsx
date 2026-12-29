import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { uniqueRunnerDevices } from '../lib/agenthubRunnerLabels';
import type { SessionExportAction } from '../lib/sessionExport';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { RemoteDesktopStore } from '../state/useRemoteDesktopStore';
import type { OsmatProductStore } from '../types/product';
import { useMenuPopoverKeyboard } from '../utils/useAccessibleOverlay';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { buildHostTelemetryTargets } from './contextHostTelemetryHelpers';
import {
  IconArrowLeft, IconChat, IconChevronRight, IconCodeLab, IconCopy, IconDownload, IconEdit, IconFileText,
  IconCheckSquare, IconCpu, IconGlobe, IconImage, IconLayers, IconMonitor, IconMoon, IconMoreHorizontal, IconPhone,
  IconPrinter, IconSearch, IconSliders, IconSpark, IconSun, IconSwarm, IconTopology,
} from './Icons';
import { registerOverlayBackHandler } from './Primitives';
import '../styles/sidechat.css';

export function SessionActionsMenu({ hasActiveChat, dark, onNew, onFind, onExport, onTheme, onSidechat,
  store, agentHub, isMobile, onOpenDesktop, onManageRemote }: {
  hasActiveChat: boolean; dark: boolean; onNew: () => void; onTheme: () => void;
  onFind: () => void; onExport: (format: SessionExportAction) => void; onSidechat: () => void;
  store: OsmatProductStore; agentHub?: AgentHubGlobalStore; isMobile: boolean;
  onOpenDesktop?: RemoteDesktopStore['openRemoteDesktop']; onManageRemote: () => void;
}) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const label = isEn ? 'Chat actions' : '会话操作';
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<'main' | 'formats' | 'remote'>('main');
  const remoteLabel = isEn ? 'Remote control' : '远控';
  const gateway = store.connectionMode === 'platform-gateway';
  const mobileHost = open && isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const localTools = store.connectionMode === 'server-hub' && !agentHub?.activeSession;
  const wrap = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => { setOpen(false); setPage('main'); }, []);
  const { menuProps, closeAndRestoreFocus } = useMenuPopoverKeyboard({
    open, menuRef, triggerRef, onClose: close, ariaLabel: page === 'formats' ? t.exportMenuAria : page === 'remote' ? remoteLabel : label,
  });
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => { if (!wrap.current?.contains(event.target as Node)) close(); };
    const unregister = registerOverlayBackHandler(page === 'main' ? closeAndRestoreFocus : () => setPage('main'));
    document.addEventListener('pointerdown', away);
    document.addEventListener('focusin', away);
    if (menuRef.current) menuRef.current.scrollTop = 0;
    menuRef.current?.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      unregister();
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('focusin', away);
    };
  }, [open, page, close, closeAndRestoreFocus]);
  const item = (Icon: typeof IconChat, text: string, action: () => void, nested = false) => (
    <button type="button" role="menuitem" onClick={() => { if (!nested) closeAndRestoreFocus(); action(); }}>
      <Icon size={18} /><span>{text}</span>{nested && page === 'main' && <IconChevronRight size={15} />}
    </button>
  );
  const devices = page === 'remote' ? buildHostTelemetryTargets({
    isEn, canQueryLocalHost: false, sessions: agentHub?.sessions ?? [],
    runners: uniqueRunnerDevices(agentHub?.runners ?? [], agentHub?.verifiedLocalRunnerId)
      .filter(runner => mobileHost || (!runner.localDirect && runner.id !== agentHub?.verifiedLocalRunnerId)),
  }).sort((left, right) => Number(right.online) - Number(left.online)) : [];
  const run = store.streamingRun?.sessionId === store.activeSession?.sessionId ? store.streamingRun : null;
  const hasSteps = run?.todos?.length || store.activeSession?.todos?.length;
  return <div className="session-actions" ref={wrap}>
    <button type="button" className="remote-icon-btn" ref={triggerRef} aria-label={label} aria-haspopup="menu"
      aria-expanded={open} onClick={() => open ? close() : setOpen(true)}><IconMoreHorizontal size={20} /></button>
    {open && <div className="session-actions-menu" ref={menuRef} {...menuProps}>
      {page === 'remote' ? <>
        {item(IconArrowLeft, remoteLabel, () => setPage('main'), true)}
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
        {item(IconArrowLeft, t.exportShort, () => setPage('main'), true)}
        <hr />
        {item(IconFileText, t.exportMd, () => onExport('markdown'))}
        {item(IconCodeLab, t.exportJson, () => onExport('json'))}
        {item(IconCopy, t.copyAsMarkdown, () => onExport('copy-markdown'))}
        {item(IconGlobe, t.exportHtml, () => onExport('html'))}
        {item(IconPrinter, t.exportPrintPdf, () => onExport('print'))}
        {item(IconImage, t.exportPng, () => onExport('png'))}
      </> : <>
        {item(IconMonitor, remoteLabel, () => setPage('remote'), true)}
        {item(IconCpu, isEn ? 'Workstation status' : '工作站状态', () => store.openContextSidebar('host'))}
        {!gateway && mobileHost && item(IconPhone, t.tabDevices, () => store.openContextSidebar('devices'))}
        <hr />
        {isMobile && item(IconEdit, t.newChat, onNew)}
        {isMobile && hasActiveChat && <>
          {item(IconChat, isEn ? 'Sidechat' : '侧聊', onSidechat)}
          {item(IconSearch, isEn ? 'Find in chat' : '在会话中查找', onFind)}
          {item(IconDownload, t.exportShort, () => setPage('formats'), true)}
        </>}
        {agentHub?.activeSession && item(IconSwarm, isEn ? 'Subagents' : '子代理', () => store.openContextSidebar('subagents'))}
        {(isMobile || agentHub?.activeSession) && <hr />}
        {(!gateway || agentHub?.activeSession) && item(IconFileText, t.tabFiles, () => store.openContextSidebar('files'))}
        {item(IconLayers, t.tabReview, () => store.openContextSidebar('review'))}
        {!gateway && item(IconSpark, t.tabPrompts, () => store.openContextSidebar('prompts'))}
        {!agentHub?.activeSession && !!hasSteps && item(IconCheckSquare, t.currentSteps, () => store.openContextSidebar('steps'))}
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
