/**
 * Osmat v2.6.0 — Searchable Project/Workspace Picker, Git Info Popover & Quick Tools (`ComposerWorkspaceMenu.tsx`).
 * - Inline searchable project list (never hijacks to Settings when offline), with Git branch/dirty/ahead-behind badges.
 * - Footer actions matching modern desktop workspace switchers: `New Project` (folder browser) and `No Project` (unbind).
 * - Compact Git details sub-mode (`initialMode="git"`) showing repo, branch, dirty count, ahead/behind, and latest commit.
 * Author: Tanner
 */
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { registerOverlayBackHandler } from './Primitives';
import type { WorkspaceDirectoryEntry } from '@osmat/protocol';
import {
  ensureDesktopLocalHub, getActiveCssZoom, isMobilePlatformContext, isTauriDesktopHost,
} from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadContextPanel } from '../utils/viewPreloader';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useI18n } from '../i18n/messages';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { buildRunnerDeviceLabelMap, uniqueRunnerDevices } from '../lib/agenthubRunnerLabels';
import { buildCleanRunnerWorkspaces } from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { DovetComposerPicker } from './DovetComposerPicker';
import { computeWorkspacePopoverLayout, useComposerPopoverFocus, useComposerReflow } from './ComposerModelPopover';
import { ComposerRemoteTargetPicker, type RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import { ComposerWorkspaceBrowser } from './ComposerWorkspaceBrowser';
import { ComposerWorkspaceGitCard } from './ComposerWorkspaceGitCard';
import {
  confirmWorkspaceSelection,
  filterSavedWorkspaces,
  formatCompactPath,
  isSameWorkspacePath,
} from './composerWorkspaceSelection';
import {
  IconBranch, IconCheck, IconChevronRight, IconClose, IconDovet,
  IconFolder, IconFolderOff, IconFolderPlus, IconLayers, IconMonitor, IconRefresh,
  IconSearch, IconSpark,
} from './Icons';

export interface ComposerWorkspaceMenuProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  dovetPlugin?: DovetPluginStore;
  onOpenDovetStage?: () => void;
  isMobile?: boolean;
  anchorRef?: RefObject<HTMLElement | null>;
  composerCardRef?: RefObject<HTMLElement | null>;
  currentWsPath: string;
  currentWsLabel: string;
  activeWorkspace?: WorkspaceDirectoryEntry | null;
  initialMode?: 'menu' | 'workspaces' | 'browse' | 'git';
  allowRemoteCreate?: boolean;
  remoteLaunchTarget?: RemoteLaunchTarget | null;
  onSelectRemoteLaunchTarget?: (next: RemoteLaunchTarget | null) => void;
  onBrowseRemoteLaunchFolder?: (runner: RemoteRunnerInfo, agentType: string) => void;
  onOpenGatewaySettings?: () => void;
  onDelegateToRunner?: (runner: RemoteRunnerInfo) => void;
  onClose: () => void;
}

export function ComposerWorkspaceMenu({
  store, agentHub, dovetPlugin, onOpenDovetStage,
  isMobile = false, anchorRef, composerCardRef,
  currentWsPath, currentWsLabel, activeWorkspace, initialMode = 'workspaces',
  allowRemoteCreate = false, remoteLaunchTarget = null,
  onSelectRemoteLaunchTarget, onBrowseRemoteLaunchFolder,
  onOpenGatewaySettings, onDelegateToRunner, onClose,
}: ComposerWorkspaceMenuProps) {
  const { locale, t } = useI18n();
  const isEn = locale === 'en';
  const isPlatformGateway = store.connectionMode === 'platform-gateway';
  const showMobileOnly = isMobilePlatformContext(store.hostCapabilities.platform, store.connectionMode, isMobile);
  const [dirMode, setDirMode] = useState<'menu' | 'workspaces' | 'browse' | 'runners' | 'dovet' | 'git'>(initialMode);
  const [targetScope, setTargetScope] = useState<'local' | 'agenthub'>(() =>
    isPlatformGateway || (allowRemoteCreate && remoteLaunchTarget) ? 'agenthub' : 'local',
  );
  const [runnerParent, setRunnerParent] = useState<'menu' | 'workspaces'>('menu');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [highlightIdx, setHighlightIdx] = useState<number>(0);
  const [keyboardNavActive, setKeyboardNavActive] = useState<boolean>(false);
  const [reconnecting, setReconnecting] = useState<boolean>(false);
  const [refreshingGit, setRefreshingGit] = useState<boolean>(false);
  const [gitRefreshError, setGitRefreshError] = useState<string | null>(null);
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);
  const [isMobileSheet, setIsMobileSheet] = useState<boolean>(isMobile);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const gitRefreshAbortRef = useRef<AbortController | null>(null);
  const imeGuard = useImeCompositionGuard({ scopeKey: dirMode });
  const submission = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => {
    submission.current?.abort();
    submission.current = null;
  }, [dirMode, store.activeSession?.sessionId]);

  useEffect(() => {
    setGitRefreshError(null);
    setRefreshingGit(false);
    return () => {
      gitRefreshAbortRef.current?.abort();
      gitRefreshAbortRef.current = null;
    };
  }, [dirMode, currentWsPath, store.selectedWorkspacePath]);

  useEffect(() => {
    setDirMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (dirMode === 'workspaces' && !isMobile) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    }
  }, [dirMode, isMobile]);
  useEffect(() => {
    if (dirMode === initialMode) return;
    return registerOverlayBackHandler(() => setDirMode(dirMode === 'browse' ? 'workspaces' : dirMode === 'runners' ? runnerParent : 'menu'));
  }, [dirMode, initialMode, runnerParent]);

  const filteredWorkspaces = useMemo(
    () => filterSavedWorkspaces(store.workspaces, searchQuery),
    [searchQuery, store.workspaces],
  );

  useEffect(() => {
    setHighlightIdx(0);
    setKeyboardNavActive(searchQuery.trim().length > 0);
  }, [searchQuery]);

  const safeHighlightIdx =
    filteredWorkspaces.length > 0 ? Math.min(highlightIdx, filteredWorkspaces.length - 1) : 0;

  const measure = useCallback(() => {
    if (typeof window === 'undefined') return;
    const rootStyles = typeof document !== 'undefined' ? window.getComputedStyle(document.documentElement) : null;
    const safeTop = Number.parseFloat(rootStyles?.getPropertyValue('--safe-top') || '0') || 0;
    const safeBottom = Number.parseFloat(rootStyles?.getPropertyValue('--safe-bottom') || '0') || 0;
    const desiredW = dirMode === 'browse' ? 372 : dirMode === 'git' ? 328 : dirMode === 'workspaces' ? 376 : 284;
    const res = computeWorkspacePopoverLayout({
      vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
      vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
      vpOffsetTop: Math.round(window.visualViewport?.offsetTop ?? 0),
      windowInnerH: window.innerHeight,
      safeTop,
      safeBottom,
      isMobile,
      triggerRect: anchorRef?.current?.getBoundingClientRect() ?? null,
      cardRect: composerCardRef?.current?.getBoundingClientRect() ?? null,
      desiredDesktopWidth: desiredW,
      cssZoom: getActiveCssZoom(),
    });
    if (!res) return;
    setIsMobileSheet(res.isMobileSheet);
    const next = res.style;
    setBoxStyle((prev) =>
      prev &&
      prev.left === next.left &&
      prev.right === next.right &&
      prev.top === next.top &&
      prev.bottom === next.bottom &&
      prev.width === next.width &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }, [anchorRef, composerCardRef, dirMode, isMobile]);

  useComposerReflow(true, anchorRef, composerCardRef, measure);
  useComposerPopoverFocus({
    open: true,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: anchorRef,
    focusKey: dirMode,
    onEscape: () => {
      if (dirMode !== initialMode) {
        setDirMode(dirMode === 'browse' ? 'workspaces' : dirMode === 'runners' ? runnerParent : 'menu');
      } else {
        onClose();
      }
    },
  });

  const handleReconnectLocalHub = async () => {
    setReconnecting(true);
    try {
      if (isTauriDesktopHost()) await ensureDesktopLocalHub();
      await store.refreshBootstrap();
    } finally {
      setReconnecting(false);
    }
  };

  const handleRefreshGit = async () => {
    if (!store.refreshWorkspaceGit) return;
    gitRefreshAbortRef.current?.abort();
    const ctrl = new AbortController();
    gitRefreshAbortRef.current = ctrl;
    setRefreshingGit(true);
    setGitRefreshError(null);
    try {
      const res = await store.refreshWorkspaceGit(currentWsPath || undefined, ctrl.signal);
      if (ctrl.signal.aborted || gitRefreshAbortRef.current !== ctrl) return;
      if (res && !res.ok && !res.aborted) {
        setGitRefreshError(res.error || (isEn ? 'Failed to refresh Git status.' : '刷新 Git 状态失败，请重试'));
      }
    } catch (err) {
      if (ctrl.signal.aborted || gitRefreshAbortRef.current !== ctrl) return;
      const msg = err instanceof Error && err.message
        ? err.message
        : (isEn ? 'Failed to refresh Git status.' : '刷新 Git 状态失败，请重试');
      setGitRefreshError(msg);
    } finally {
      if (!ctrl.signal.aborted && gitRefreshAbortRef.current === ctrl) {
        gitRefreshAbortRef.current = null;
        setRefreshingGit(false);
      }
    }
  };

  const isAndroidStandalone = store.connectionMode === 'android-standalone';
  const isOfflineHub = store.connectionMode === 'browser-local';
  const canBrowseOrGit = store.connectionMode === 'server-hub';

  const handleSelectLocalWorkspace = useCallback(async (targetPath: string, skipStoreSelect = false) => {
    if (submission.current) return;
    const request = new AbortController();
    submission.current = request;
    try {
      await confirmWorkspaceSelection({
        path: targetPath,
        selectWorkspacePath: store.selectWorkspacePath,
        onClearRemoteTarget: () => onSelectRemoteLaunchTarget?.(null),
        onClose,
        signal: request.signal,
        skipStoreSelect,
      });
    } finally {
      if (!request.signal.aborted && submission.current === request) {
        submission.current = null;
      }
    }
  }, [onClose, onSelectRemoteLaunchTarget, store.selectWorkspacePath]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (imeGuard.isComposingKeyEvent(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setKeyboardNavActive(true);
      setHighlightIdx((idx) => (filteredWorkspaces.length > 0 ? (idx + 1) % filteredWorkspaces.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setKeyboardNavActive(true);
      setHighlightIdx((idx) =>
        filteredWorkspaces.length > 0 ? (idx - 1 + filteredWorkspaces.length) % filteredWorkspaces.length : 0,
      );
    } else if (e.key === 'Enter' && (keyboardNavActive || searchQuery.trim().length > 0) && filteredWorkspaces[safeHighlightIdx]) {
      e.preventDefault();
      imeGuard.reset();
      void handleSelectLocalWorkspace(filteredWorkspaces[safeHighlightIdx]!.path, isAndroidStandalone);
    }
  };

  const hostPlatform = store.hostCapabilities.platform;
  const resolvedActiveWs =
    activeWorkspace ??
    store.workspaces.find((entry) => isSameWorkspacePath(entry.path, currentWsPath, hostPlatform)) ??
    null;

  const activeWsPath = resolvedActiveWs?.path || currentWsPath || '';
  const canUseHostGitFallback =
    resolvedActiveWs?.isGitRepo !== false &&
    isSameWorkspacePath(activeWsPath, store.hostCapabilities.workspaceRoot, hostPlatform);
  const hostFallbackBranch = canUseHostGitFallback ? (store.hostCapabilities.gitBranch || null) : null;
  const dirtyCount =
    resolvedActiveWs?.isGitRepo === false
      ? null
      : (resolvedActiveWs?.gitDirtyCount ?? (canUseHostGitFallback ? (store.hostCapabilities.gitDirtyCount ?? null) : null));
  const onlineRunners = useMemo(
    () => uniqueRunnerDevices(agentHub?.onlineRunners ?? [], agentHub?.verifiedLocalRunnerId),
    [agentHub?.onlineRunners, agentHub?.verifiedLocalRunnerId],
  );
  const onlineRunnerLabels = useMemo(
    () => buildRunnerDeviceLabelMap(onlineRunners, isEn, agentHub?.verifiedLocalRunnerId),
    [onlineRunners, agentHub?.verifiedLocalRunnerId, isEn],
  );
  const canPortal = typeof document !== 'undefined';
  const fallbackStyle: CSSProperties | undefined = canPortal
    ? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }
    : dirMode !== 'menu'
      ? { width: 'min(340px, calc(100vw - 28px))' }
      : undefined;

  const panel = (
    <div
      ref={popoverRef}
      tabIndex={-1}
      role="dialog"
      data-composer-popover="workspace"
      className={`remote-attach-popover composer-ws-popover${canPortal ? ' is-portaled' : ''}${isMobileSheet ? ' is-mobile-sheet' : ''}`}
      style={boxStyle ?? fallbackStyle}
      aria-label={dirMode === 'git' ? (isEn ? 'Git repository status' : 'Git 仓库信息') : t.pickWorkspace}
    >
      {dirMode === 'menu' ? (
        <>
          <button
            type="button"
            className="remote-attach-menu-item"
            onClick={() => setDirMode('workspaces')}
          >
            <IconFolder size={16} />
            <span style={{ flex: 1 }}>{t.pickWorkspace}</span>
            {currentWsLabel ? <span className="pill">{currentWsLabel}</span> : <IconChevronRight size={13} />}
          </button>

          <button
            type="button"
            className="remote-attach-menu-item"
            {...intentPreloadHandlers(() => preloadContextPanel('review'))}
            onClick={() => {
              onClose();
              store.openContextSidebar('review');
            }}
          >
            <IconLayers size={16} />
            <span>{t.tabReview}</span>
          </button>

          {showMobileOnly ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => {
                onClose();
                store.openContextSidebar('devices');
              }}
            >
              <IconSpark size={16} />
              <span>{t.tabDevices}</span>
            </button>
          ) : null}

          {dovetPlugin?.config.enabled ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => setDirMode('dovet')}
            >
              <IconDovet size={16} />
              <span style={{ flex: 1 }}>{isEn ? 'Pick from Dovet Inbox' : '从 Dovet 收件箱选取'}</span>
              {dovetPlugin.totalUnread > 0 ? (
                <span className="pill pill-ok tabular">{dovetPlugin.totalUnread}</span>
              ) : (
                <IconChevronRight size={13} />
              )}
            </button>
          ) : null}

          {agentHub && onlineRunners.length > 0 && onDelegateToRunner ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => {
                if (onlineRunners.length === 1) {
                  onDelegateToRunner(onlineRunners[0]!);
                } else {
                  setRunnerParent('menu');
                  setDirMode('runners');
                }
              }}
            >
              <IconMonitor size={16} />
              <span style={{ flex: 1 }}>{isEn ? 'Hand off to PC Workstation' : '交给电脑继续 (AgentHub)'}</span>
              <span className="pill pill-ok">{onlineRunners.length}</span>
            </button>
          ) : null}
        </>
      ) : dirMode === 'dovet' && dovetPlugin ? (
        <DovetComposerPicker
          key={dovetPlugin.serviceRevision}
          store={store}
          dovetPlugin={dovetPlugin}
          onBack={() => setDirMode('menu')}
          onClose={onClose}
          onOpenDovetStage={onOpenDovetStage}
        />
      ) : dirMode === 'runners' && agentHub && onDelegateToRunner ? (
        <div className="composer-ws-browser">
          <div className="composer-ws-head">
            <strong>{isEn ? 'Choose PC Workstation' : '选择在线电脑工作站'}</strong>
            <button type="button" className="remote-card-mini-copy" onClick={() => setDirMode(runnerParent)}>
              <span>{t.backToList}</span>
            </button>
          </div>
          <div className="composer-ws-list">
            {onlineRunners.map((runner) => {
              const firstCleanWs = buildCleanRunnerWorkspaces(runner)[0];
              return (
                <button
                  key={runner.id}
                  type="button"
                  className="composer-ws-item"
                  onClick={() => onDelegateToRunner(runner)}
                >
                  <span className="composer-ws-item-main">
                    <strong>{onlineRunnerLabels.get(runner.id) ?? (runner.deviceName || runner.id)}</strong>
                    <small>{firstCleanWs?.displayPath || (isEn ? 'Browse folders…' : '浏览工作目录…')}</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              );
            })}
          </div>
        </div>
      ) : dirMode === 'git' ? (
        <ComposerWorkspaceGitCard
          workspace={resolvedActiveWs}
          fallbackLabel={currentWsLabel}
          fallbackBranch={hostFallbackBranch}
          dirtyCount={dirtyCount}
          isEn={isEn}
          canRefresh={canBrowseOrGit}
          refreshing={refreshingGit}
          error={gitRefreshError}
          tabReviewLabel={t.tabReview}
          tabFilesLabel={t.tabFiles}
          onRefresh={() => void handleRefreshGit()}
          onOpenSidebar={(panel) => {
            onClose();
            store.openContextSidebar(panel);
          }}
        />
      ) : dirMode === 'workspaces' ? (
        <div className="composer-ws-picker">
          {allowRemoteCreate && onSelectRemoteLaunchTarget && !isPlatformGateway ? (
            <div className="composer-scope-switch" role="tablist" aria-label={isEn ? 'Session target' : '会话运行位置'}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                const [local, workstations] = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                let next;
                if (event.key === 'Home') next = local;
                else if (event.key === 'End') next = workstations;
                else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = event.target === local ? workstations : local;
                if (!next) return;
                event.preventDefault();
                next.focus();
              }}>
              <button
                type="button"
                role="tab"
                className={`composer-scope-btn${targetScope === 'local' ? ' active' : ''}`}
                aria-selected={targetScope === 'local'}
                tabIndex={targetScope === 'local' ? 0 : -1}
                onClick={() => {
                  if (isAndroidStandalone && remoteLaunchTarget) {
                    onSelectRemoteLaunchTarget(null);
                    onClose();
                    return;
                  }
                  setTargetScope('local');
                }}
              >
                <IconFolder size={14} />
                <span>{isEn ? 'Local Osmat' : '本机 Osmat'}</span>
              </button>
              <button
                type="button"
                role="tab"
                className={`composer-scope-btn${targetScope === 'agenthub' ? ' active' : ''}`}
                aria-selected={targetScope === 'agenthub'}
                tabIndex={targetScope === 'agenthub' ? 0 : -1}
                onClick={() => setTargetScope('agenthub')}
              >
                <IconMonitor size={14} />
                <span>{isEn ? 'Workstations' : '电脑工作站'}</span>
                {onlineRunners.length > 0 ? (
                  <span className="composer-scope-count tabular">{onlineRunners.length}</span>
                ) : null}
              </button>
            </div>
          ) : null}

          {allowRemoteCreate && targetScope === 'agenthub' && onSelectRemoteLaunchTarget ? (
            <ComposerRemoteTargetPicker
              store={store}
              agentHub={agentHub}
              currentTarget={remoteLaunchTarget}
              isEn={isEn}
              isMobile={showMobileOnly}
              onSelectTarget={(next) => onSelectRemoteLaunchTarget(next)}
              onBrowseRemoteFolder={(runner, agentType) => onBrowseRemoteLaunchFolder?.(runner, agentType)}
              onOpenGatewaySettings={() => {
                if (onOpenGatewaySettings) onOpenGatewaySettings();
                else store.setSettingsOpen(true);
              }}
              onClose={onClose}
            />
          ) : isAndroidStandalone ? (
            <div className="composer-ws-list">
              <button
                type="button"
                className="composer-ws-item"
                aria-pressed={!remoteLaunchTarget}
                onClick={() => {
                  onSelectRemoteLaunchTarget?.(null);
                  onClose();
                }}
              >
                <IconFolder size={15} className="composer-ws-item-icon" />
                <span className="composer-ws-item-main">
                  <span className="composer-ws-item-title-row">
                    <strong>{isEn ? 'Local Osmat (Phone)' : '本机 Osmat'}</strong>
                  </span>
                  <small>{isEn ? 'Built-in phone sandbox workspace' : '手机端内置沙箱工作区'}</small>
                </span>
                {!remoteLaunchTarget ? <IconCheck size={14} className="composer-ws-item-check" /> : null}
              </button>
              {!allowRemoteCreate && agentHub && onlineRunners.length > 0 && onDelegateToRunner ? (
                <button
                  type="button"
                  className="composer-ws-item"
                  onClick={() => {
                    if (onlineRunners.length === 1) {
                      onDelegateToRunner(onlineRunners[0]!);
                    } else {
                      setRunnerParent('workspaces');
                      setDirMode('runners');
                    }
                  }}
                >
                  <IconMonitor size={15} className="composer-ws-item-icon" />
                  <span className="composer-ws-item-main">
                    <span className="composer-ws-item-title-row">
                      <strong>{isEn ? 'Hand off to PC Workstation' : '切到电脑工作站继续'}</strong>
                    </span>
                    <small>{isEn ? `${onlineRunners.length} workstation(s) online` : `${onlineRunners.length} 台电脑在线`}</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              ) : null}
            </div>
          ) : (
            <>
              <div className="composer-ws-search">
                <IconSearch size={14} className="composer-ws-search-icon" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  {...imeGuard.inputProps}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={isEn ? 'Search Projects' : '搜索工作区或分支…'}
                  aria-label={isEn ? 'Search Projects' : '搜索工作区'}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="remote-search-clear"
                    aria-label={isEn ? 'Clear search' : '清空搜索'}
                    onClick={() => {
                      setSearchQuery('');
                      searchInputRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <IconClose size={12} />
                  </button>
                ) : null}
              </div>

              {isOfflineHub ? (
                <div className="composer-ws-offline-strip">
                  <span>{isEn ? 'Local Osmat hub is offline.' : '本机控制面暂未连接，重连后可浏览本地目录与 Git 状态。'}</span>
                  <div className="composer-ws-offline-actions">
                    <button
                      type="button"
                      className="remote-card-mini-copy"
                      disabled={reconnecting}
                      onClick={() => void handleReconnectLocalHub()}
                    >
                      <IconRefresh size={12} className={reconnecting ? 'is-spinning' : undefined} />
                      <span>{reconnecting ? (isEn ? 'Connecting…' : '重连中…') : (isEn ? 'Start & Reconnect' : '重连本机服务')}</span>
                    </button>
                    <button
                      type="button"
                      className="remote-card-mini-copy"
                      onClick={() => {
                        onClose();
                        store.setSettingsOpen(true);
                      }}
                    >
                      <span>{isEn ? 'Settings' : '连接设置'}</span>
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="composer-ws-list">
                {filteredWorkspaces.length === 0 ? (
                  <div className="composer-ctx-empty">
                    <span>
                      {searchQuery.trim()
                        ? (isEn ? 'No matching projects.' : '没有匹配的工作区')
                        : (isEn ? 'No saved projects yet. Click "New Project" below to add a folder.' : '暂无已添加工作区，点击下方「添加项目目录」选择文件夹。')}
                    </span>
                  </div>
                ) : (
                  filteredWorkspaces.map((ws, idx) => {
                    const selected = !remoteLaunchTarget && isSameWorkspacePath(ws.path, currentWsPath, hostPlatform);
                    const dirty = ws.gitDirtyCount ?? 0;
                    return (
                      <button
                        key={ws.id}
                        type="button"
                        aria-pressed={selected}
                        className={`composer-ws-item${idx === safeHighlightIdx && (keyboardNavActive || Boolean(searchQuery)) ? ' is-highlighted' : ''}`}
                        title={ws.path}
                        onMouseEnter={() => {
                          setHighlightIdx(idx);
                          setKeyboardNavActive(false);
                        }}
                        onClick={() => {
                          void handleSelectLocalWorkspace(ws.path);
                        }}
                      >
                        <IconFolder size={15} className="composer-ws-item-icon" />
                        <span className="composer-ws-item-main">
                          <span className="composer-ws-item-title-row">
                            <strong>{ws.label}</strong>
                            {ws.gitBranch ? (
                              <span className={`composer-ws-git-tag${dirty > 0 ? ' is-dirty' : ''}`}>
                                <IconBranch size={10} />
                                <span>{ws.gitBranch}</span>
                                {dirty > 0 ? <span className="tabular">· {dirty}</span> : null}
                                {ws.gitAhead ? <span className="tabular">↑{ws.gitAhead}</span> : null}
                              </span>
                            ) : null}
                          </span>
                          <small>{formatCompactPath(ws.path)}</small>
                        </span>
                        {selected ? <IconCheck size={14} className="composer-ws-item-check" /> : null}
                      </button>
                    );
                  })
                )}
              </div>

              <div className="composer-ws-footer">
                <button
                  type="button"
                  className="composer-ws-footer-btn"
                  disabled={!canBrowseOrGit}
                  onClick={() => setDirMode('browse')}
                >
                  <IconFolderPlus size={15} />
                  <span>{isEn ? 'New Project' : '添加项目目录'}</span>
                </button>
                <div className="composer-ws-footer-divider" />
                <button
                  type="button"
                  className={`composer-ws-footer-btn${!remoteLaunchTarget && !currentWsPath ? ' active' : ''}`}
                  onClick={() => {
                    void handleSelectLocalWorkspace('');
                  }}
                >
                  <IconFolderOff size={15} />
                  <span>{isEn ? 'No Project' : '不使用工作区'}</span>
                  {!remoteLaunchTarget && !currentWsPath ? <IconCheck size={13} style={{ marginLeft: 'auto' }} /> : null}
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <ComposerWorkspaceBrowser
          initialPath={currentWsPath || undefined}
          activeSessionId={store.activeSession?.sessionId}
          browseWorkspaceDir={store.browseWorkspaceDir}
          selectWorkspacePath={store.selectWorkspacePath}
          onBack={() => setDirMode('workspaces')}
          onClearRemoteTarget={() => onSelectRemoteLaunchTarget?.(null)}
          onClose={onClose}
        />
      )}
    </div>
  );

  return canPortal ? createPortal(panel, document.body) : panel;
}
