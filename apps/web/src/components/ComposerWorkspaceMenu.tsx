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
import type { WorkspaceBrowseResult, WorkspaceDirectoryEntry } from '@osmat/protocol';
import {
  ensureDesktopLocalHub, getActiveCssZoom, isMobilePlatformContext, isTauriDesktopHost,
} from '../utils/tauriHostBridge';
import { intentPreloadHandlers, preloadContextPanel } from '../utils/viewPreloader';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { useI18n } from '../i18n/messages';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { buildCleanRunnerWorkspaces } from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { DovetPluginStore } from '../state/useDovetPluginStore';
import type { OsmatProductStore } from '../types/product';
import { DovetComposerPicker } from './DovetComposerPicker';
import { computeWorkspacePopoverLayout, useComposerReflow } from './ComposerModelPopover';
import { ComposerRemoteTargetPicker, type RemoteLaunchTarget } from './ComposerRemoteTargetPicker';
import {
  confirmWorkspaceSelection,
  filterSavedWorkspaces,
  formatCompactPath,
} from './composerWorkspaceSelection';
import {
  IconBranch, IconCheck, IconChevronRight, IconClose, IconDovet, IconFileText,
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
  const [browseState, setBrowseState] = useState<WorkspaceBrowseResult | null>(null);
  const [browsePath, setBrowsePath] = useState<string>();
  const [runnerParent, setRunnerParent] = useState<'menu' | 'workspaces'>('menu');
  const [customPathInput, setCustomPathInput] = useState<string>(currentWsPath);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [highlightIdx, setHighlightIdx] = useState<number>(0);
  const [keyboardNavActive, setKeyboardNavActive] = useState<boolean>(false);
  const [reconnecting, setReconnecting] = useState<boolean>(false);
  const [refreshingGit, setRefreshingGit] = useState<boolean>(false);
  const [submittingCustomPath, setSubmittingCustomPath] = useState<boolean>(false);
  const [customPathError, setCustomPathError] = useState<string>('');
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);
  const [isMobileSheet, setIsMobileSheet] = useState<boolean>(isMobile);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const imeGuard = useImeCompositionGuard({ scopeKey: dirMode });
  const submission = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setSubmittingCustomPath(false);
    return () => {
      submission.current?.abort();
      submission.current = null;
    };
  }, [dirMode, browsePath, store.activeSession?.sessionId]);
  const customPathDirtyRef = useRef(false);

  useEffect(() => {
    setDirMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (dirMode === 'browse') {
      let active = true;
      void store.browseWorkspaceDir(browsePath).then((res) => {
        if (!active) return;
        setBrowseState(res);
        if (res.ok && res.currentPath && !customPathDirtyRef.current) {
          setCustomPathInput(res.currentPath);
        } else if (!res.ok && res.message) {
          setCustomPathError(res.message);
        }
      });
      return () => { active = false; };
    } else if (dirMode === 'workspaces' && !isMobile) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
    }
  }, [dirMode, browsePath, isMobile, store.browseWorkspaceDir]);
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

  const loadBrowseDir = (targetPath?: string) => {
    customPathDirtyRef.current = false;
    setCustomPathError('');
    setDirMode('browse');
    if (targetPath) setCustomPathInput(targetPath);
    setBrowsePath(targetPath);
  };

  const handleConfirmCustomPath = async () => {
    imeGuard.reset();
    const target = customPathInput.trim();
    if (!target || submission.current) return;
    const request = new AbortController();
    submission.current = request;
    setSubmittingCustomPath(true);
    setCustomPathError('');
    try {
      const res = await store.selectWorkspacePath(target, request.signal);
      if (request.signal.aborted) return;
      if (!res.ok) return setCustomPathError(res.error ?? '');
      onSelectRemoteLaunchTarget?.(null);
      onClose();
    } finally {
      if (!request.signal.aborted) {
        submission.current = null;
        setSubmittingCustomPath(false);
      }
    }
  };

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
    setRefreshingGit(true);
    try {
      await store.refreshWorkspaceGit(currentWsPath || undefined);
    } finally {
      setRefreshingGit(false);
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

  const resolvedActiveWs =
    activeWorkspace ??
    store.workspaces.find((w) => w.path === store.selectedWorkspacePath || w.path === currentWsPath) ??
    null;

  const dirtyCount = resolvedActiveWs?.gitDirtyCount ?? store.hostCapabilities.gitDirtyCount ?? 0;
  const canPortal = typeof document !== 'undefined';
  const fallbackStyle: CSSProperties | undefined = canPortal
    ? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' }
    : dirMode !== 'menu'
      ? { width: 'min(340px, calc(100vw - 28px))' }
      : undefined;

  const panel = (
    <div
      data-composer-popover="workspace"
      className={`remote-attach-popover composer-ws-popover${canPortal ? ' is-portaled' : ''}${isMobileSheet ? ' is-mobile-sheet' : ''}`}
      style={boxStyle ?? fallbackStyle}
      aria-label={dirMode === 'git' ? (isEn ? 'Git repository status' : 'Git 仓库信息') : t.pickWorkspace}
    >
      {isMobileSheet ? <div className="ws-sheet-handle" aria-hidden="true" /> : null}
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

          {agentHub && agentHub.onlineRunners.length > 0 && onDelegateToRunner ? (
            <button
              type="button"
              className="remote-attach-menu-item"
              onClick={() => {
                if (agentHub.onlineRunners.length === 1) {
                  onDelegateToRunner(agentHub.onlineRunners[0]!);
                } else {
                  setRunnerParent('menu');
                  setDirMode('runners');
                }
              }}
            >
              <IconMonitor size={16} />
              <span style={{ flex: 1 }}>{isEn ? 'Hand off to PC Workstation' : '交给电脑继续 (AgentHub)'}</span>
              <span className="pill pill-ok">{agentHub.onlineRunners.length}</span>
            </button>
          ) : null}
        </>
      ) : dirMode === 'dovet' && dovetPlugin ? (
        <DovetComposerPicker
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
            {agentHub.onlineRunners.map((runner) => {
              const firstCleanWs = buildCleanRunnerWorkspaces(runner)[0];
              return (
                <button
                  key={runner.id}
                  type="button"
                  className="composer-ws-item"
                  onClick={() => onDelegateToRunner(runner)}
                >
                  <span className="composer-ws-item-main">
                    <strong>{runner.deviceName || runner.id}</strong>
                    <small>{firstCleanWs?.displayPath || (isEn ? 'Browse folders…' : '浏览工作目录…')}</small>
                  </span>
                  <IconChevronRight size={14} />
                </button>
              );
            })}
          </div>
        </div>
      ) : dirMode === 'git' ? (
        <div className="composer-ws-git-card">
          <div className="composer-ws-head">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <IconBranch size={14} />
              <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {resolvedActiveWs?.gitRepoName || currentWsLabel || 'Git'}
              </strong>
            </span>
            <button
              type="button"
              className="remote-card-mini-copy"
              disabled={refreshingGit || !canBrowseOrGit}
              onClick={() => void handleRefreshGit()}
            >
              <IconRefresh size={12} className={refreshingGit ? 'is-spinning' : undefined} />
              <span>{refreshingGit ? (isEn ? 'Refreshing…' : '刷新中…') : (isEn ? 'Refresh' : '刷新')}</span>
            </button>
          </div>
          <div className="composer-ws-git-meta">
            <div className="composer-ws-git-row">
              <span className="muted-text">{isEn ? 'Branch' : '当前分支'}</span>
              <span className="mono" style={{ fontWeight: 600 }}>
                {resolvedActiveWs?.gitBranch || store.hostCapabilities.gitBranch || 'HEAD'}
              </span>
            </div>
            <div className="composer-ws-git-row">
              <span className="muted-text">{isEn ? 'Working tree' : '工作区状态'}</span>
              <span className="tabular">
                {dirtyCount > 0
                  ? (isEn ? dirtyCount + ' changed' : dirtyCount + ' 处未提交改动')
                  : (isEn ? 'Clean' : '工作区干净')}
              </span>
            </div>
            {(resolvedActiveWs?.gitAhead || resolvedActiveWs?.gitBehind) ? (
              <div className="composer-ws-git-row">
                <span className="muted-text">{isEn ? 'Sync' : '远端同步'}</span>
                <span className="mono tabular">
                  {resolvedActiveWs?.gitAhead ? `↑${resolvedActiveWs.gitAhead}` : ''}
                  {resolvedActiveWs?.gitAhead && resolvedActiveWs?.gitBehind ? ' · ' : ''}
                  {resolvedActiveWs?.gitBehind ? `↓${resolvedActiveWs.gitBehind}` : ''}
                </span>
              </div>
            ) : null}
            {resolvedActiveWs?.gitLastCommitSubject ? (
              <div className="composer-ws-git-commit" title={resolvedActiveWs.gitLastCommitSubject}>
                <span className="mono composer-ws-git-sha">{resolvedActiveWs.gitLastCommitHash}</span>
                <span className="composer-ws-git-subj">{resolvedActiveWs.gitLastCommitSubject}</span>
              </div>
            ) : null}
          </div>
          <div className="composer-ws-footer">
            {(['review', 'files'] as const).map(panel => (
              <button key={panel} type="button" className="composer-ws-footer-btn"
                onClick={() => {
                  onClose();
                  store.openContextSidebar(panel);
                }}>
                {panel === 'review' ? <IconLayers size={14} /> : <IconFileText size={14} />}
                <span>{panel === 'review' ? t.tabReview : t.tabFiles}</span>
              </button>
            ))}
          </div>
        </div>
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
                {(agentHub?.onlineRunners.length ?? 0) > 0 ? (
                  <span className="composer-scope-count tabular">{agentHub!.onlineRunners.length}</span>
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
              {!allowRemoteCreate && agentHub && agentHub.onlineRunners.length > 0 && onDelegateToRunner ? (
                <button
                  type="button"
                  className="composer-ws-item"
                  onClick={() => {
                    if (agentHub.onlineRunners.length === 1) {
                      onDelegateToRunner(agentHub.onlineRunners[0]!);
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
                    <small>{isEn ? `${agentHub.onlineRunners.length} workstation(s) online` : `${agentHub.onlineRunners.length} 台电脑在线`}</small>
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
                    onClick={() => setSearchQuery('')}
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
                    const selected = !remoteLaunchTarget && (ws.path === store.selectedWorkspacePath || ws.path === currentWsPath);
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
                  onClick={() => loadBrowseDir(currentWsPath || undefined)}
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
        <div className="composer-ws-browser">
          <div className="composer-ws-head">
            <strong>{t.browseFolders}</strong>
            <button type="button" className="remote-card-mini-copy" onClick={() => setDirMode('workspaces')}>
              <span>{t.backToList}</span>
            </button>
          </div>
          {browseState?.roots && browseState.roots.length > 0 ? (
            <div className="composer-ws-roots">
              {browseState.roots.map((r) => (
                <button key={r} type="button" className="remote-card-mini-copy" onClick={() => loadBrowseDir(r)}>
                  <span>{r}</span>
                </button>
              ))}
              {browseState.parentPath ? (
                <button type="button" className="remote-card-mini-copy" onClick={() => loadBrowseDir(browseState.parentPath!)}>
                  <span>{t.parentDir}</span>
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="composer-ws-input-row">
            <input
              type="text"
              value={customPathInput}
              disabled={submittingCustomPath}
              onChange={(e) => {
                customPathDirtyRef.current = true;
                setCustomPathError('');
                setCustomPathInput(e.target.value);
              }}
              {...imeGuard.inputProps}
              onKeyDown={(e) => {
                if (imeGuard.isComposingKeyEvent(e)) return;
                if (e.key === 'Enter' && customPathInput.trim()) {
                  e.preventDefault();
                  void handleConfirmCustomPath();
                }
              }}
              placeholder={isEn ? 'Folder path (auto-created if missing)…' : '输入或选择文件夹路径（不存在将自动创建）…'}
              aria-label={t.pickWorkspace}
            />
            <button
              type="button"
              className="btn btn-compact btn-primary"
              style={{ minHeight: 34, padding: '0 12px' }}
              disabled={submittingCustomPath || !customPathInput.trim()}
              onClick={() => void handleConfirmCustomPath()}
            >
              {submittingCustomPath ? (isEn ? 'Saving…' : '处理中…') : t.confirmBtn}
            </button>
          </div>
          {customPathError && <div role="alert" className="muted-text">{customPathError}</div>}
          <div className="composer-ws-dirs">
            {(browseState?.entries ?? []).map((dir) => (
              <button
                key={dir.path}
                type="button"
                className="composer-ws-dir-row"
                onClick={() => loadBrowseDir(dir.path)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <IconFolder size={14} style={{ flexShrink: 0, opacity: 0.72 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dir.name}</span>
                  {dir.isGitRepo ? (
                    <span className="composer-ws-git-tag">
                      <IconBranch size={10} />
                      <span>git</span>
                    </span>
                  ) : null}
                </span>
                <IconChevronRight size={13} />
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  if (canPortal) {
    return createPortal(
      isMobileSheet ? (
        <>
          <div className="ws-sheet-backdrop" aria-hidden="true" onPointerDown={onClose} />
          {panel}
        </>
      ) : (
        panel
      ),
      document.body,
    );
  }
  return panel;
}
