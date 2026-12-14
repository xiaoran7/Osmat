/**
 * Osmat — Main-Screen AgentHub Remote Session Target Picker & Inline Agent Switcher (`ComposerRemoteTargetPicker.tsx`).
 * - Supports switching cleanly across ALL online & offline runner devices (never hardcoded to one host).
 * - Displays clean, deduplicated, human-readable folder names and paths (never dumps `ws-...` internal IDs).
 * - Removes redundant `自动` (Auto) option and manual refresh button: defaults to an explicit concrete Agent
 *   and syncs Agent choices immediately into the composer bar with unmistakable feedback.
 * Author: Tanner
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import {
  buildCleanRunnerWorkspaces,
  resolveEffectiveRemoteAgent,
  resolveRunnerRemoteAgents,
  writeRememberedRemoteAgent,
  type RemoteAgentChoice,
} from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { getActiveCssZoom, isMobilePlatformContext } from '../utils/tauriHostBridge';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { computeComposerPopoverBounds } from './ComposerModelPopover';
import {
  IconCheck,
  IconClose,
  IconFolder,
  IconFolderPlus,
  IconMonitor,
  IconSearch,
  IconSliders,
} from './Icons';

export interface RemoteLaunchTarget {
  runnerId: string;
  runnerName: string;
  /** Exact wire workspace ID (`ws-...`) or authorized path sent to runner `connect`. */
  workspacePath: string;
  /** Human-readable normalized path (`D:/DemoSpace/Project/Example-App`). */
  displayPath?: string;
  /** Clean folder basename (`Example-App`). */
  label: string;
  /** Explicit wire agent ID (e.g. `claude_code`, `codex`, `antigravity`, `osmat`). Never `auto`. */
  agentType: string;
  /** Short display label for the selected agent (e.g. `Claude`, `Codex`). */
  agentLabel?: string;
}

export function ComposerRemoteTargetPicker({
  store,
  agentHub,
  currentTarget,
  isEn,
  isMobile = false,
  onSelectTarget,
  onBrowseRemoteFolder,
  onOpenGatewaySettings,
  onClose,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  currentTarget: RemoteLaunchTarget | null;
  isEn: boolean;
  isMobile?: boolean;
  onSelectTarget: (next: RemoteLaunchTarget) => void;
  onBrowseRemoteFolder: (runner: RemoteRunnerInfo, agentType: string) => void;
  onOpenGatewaySettings: () => void;
  onClose: () => void;
}) {
  const isMobileHost = isMobilePlatformContext(store.hostCapabilities?.platform, store.connectionMode, isMobile);
  const allRunners = useMemo<RemoteRunnerInfo[]>(() => {
    const raw = agentHub?.runners ?? [];
    return [...raw].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (a.deviceName || a.id).localeCompare(b.deviceName || b.id);
    });
  }, [agentHub?.runners]);

  const [pickedRunnerId, setPickedRunnerId] = useState<string>(
    () => currentTarget?.runnerId || allRunners[0]?.id || '',
  );
  const [wsSearch, setWsSearch] = useState<string>('');

  const activeRunner = useMemo<RemoteRunnerInfo | null>(() => {
    if (allRunners.length === 0) return null;
    return allRunners.find((r) => r.id === pickedRunnerId) ?? allRunners[0] ?? null;
  }, [allRunners, pickedRunnerId]);

  const shouldExcludeOsmat = useCallback(
    (runner: RemoteRunnerInfo | null | undefined) => !isMobileHost && Boolean(runner?.localDirect),
    [isMobileHost],
  );

  const excludeOsmat = shouldExcludeOsmat(activeRunner);

  const agentChoices = useMemo<RemoteAgentChoice[]>(
    () => resolveRunnerRemoteAgents(activeRunner, { excludeOsmat }),
    [activeRunner, excludeOsmat],
  );

  const [pickedAgent, setPickedAgent] = useState<string>(
    () => resolveEffectiveRemoteAgent(currentTarget?.agentType, activeRunner, { excludeOsmat }),
  );

  const effectiveAgent = useMemo(
    () => resolveEffectiveRemoteAgent(pickedAgent, activeRunner, { excludeOsmat }),
    [activeRunner, excludeOsmat, pickedAgent],
  );

  const effectiveAgentChoice = useMemo(
    () => agentChoices.find((c) => c.id === effectiveAgent) ?? agentChoices[0]!,
    [agentChoices, effectiveAgent],
  );

  const workspaces = useMemo(
    () => buildCleanRunnerWorkspaces(activeRunner, currentTarget?.workspacePath),
    [activeRunner, currentTarget?.workspacePath],
  );

  const filteredWorkspaces = useMemo(() => {
    const q = wsSearch.trim().toLowerCase();
    if (!q) return workspaces;
    return workspaces.filter(
      (ws) => ws.name.toLowerCase().includes(q) || ws.displayPath.toLowerCase().includes(q),
    );
  }, [workspaces, wsSearch]);

  if (!agentHub || !agentHub.configured) {
    return (
      <div className="composer-remote-empty">
        <span className="composer-remote-empty-icon" aria-hidden="true">
          <IconMonitor size={18} />
        </span>
        <strong>{isEn ? 'Sign in to AgentHub' : '登录 AgentHub 平台账号'}</strong>
        <p>
          {isEn
            ? 'Sign in with your AgentHub account in Settings to launch workstation sessions directly from here.'
            : '在设置中登录 AgentHub 账号后，即可直接在此选择在线电脑目录新建远端会话。'}
        </p>
        <button
          type="button"
          className="btn btn-compact btn-primary"
          onClick={() => {
            onClose();
            onOpenGatewaySettings();
          }}
        >
          <IconSliders size={13} />
          <span>{isEn ? 'Sign In in Settings' : '前往登录账号'}</span>
        </button>
      </div>
    );
  }

  if (!activeRunner) {
    return (
      <div className="composer-remote-empty">
        <span className="composer-remote-empty-icon" aria-hidden="true">
          <IconMonitor size={18} />
        </span>
        <strong>{isEn ? 'No Workstation Found' : '暂未发现电脑工作站'}</strong>
        <p>
          {isEn
            ? 'Start Osmat on your PC to bring osmat-runner online; this list updates automatically.'
            : '在电脑端启动 Osmat（自动随启 osmat-runner）后将自动出现在此列表。'}
        </p>
        <span className="remote-session-shimmer-label">
          {isEn ? 'Auto-syncing workstations…' : '正在后台自动同步工作站…'}
        </span>
      </div>
    );
  }

  const runnerName = activeRunner.deviceName || activeRunner.id;

  const handleSelectDevice = (runner: RemoteRunnerInfo) => {
    setPickedRunnerId(runner.id);
    setWsSearch('');
    const excl = shouldExcludeOsmat(runner);
    const nextAgentId = resolveEffectiveRemoteAgent(effectiveAgent, runner, { excludeOsmat: excl });
    setPickedAgent(nextAgentId);
    if (runner.online && currentTarget) {
      const nextWs = buildCleanRunnerWorkspaces(runner)[0];
      if (nextWs) {
        const nextChoice = resolveRunnerRemoteAgents(runner, { excludeOsmat: excl }).find((c) => c.id === nextAgentId);
        onSelectTarget({
          runnerId: runner.id,
          runnerName: runner.deviceName || runner.id,
          workspacePath: nextWs.wireWorkspaceId,
          displayPath: nextWs.displayPath,
          label: nextWs.name,
          agentType: nextAgentId,
          agentLabel: nextChoice?.shortLabel ?? nextAgentId,
        });
      }
    }
  };

  const handleSelectAgent = (choice: RemoteAgentChoice) => {
    setPickedAgent(choice.id);
    writeRememberedRemoteAgent(choice.id);
    if (!activeRunner.online) return;
    if (currentTarget && currentTarget.runnerId === activeRunner.id) {
      onSelectTarget({
        ...currentTarget,
        agentType: choice.id,
        agentLabel: choice.shortLabel,
      });
      return;
    }
    const defaultWs = workspaces[0];
    if (defaultWs) {
      onSelectTarget({
        runnerId: activeRunner.id,
        runnerName,
        workspacePath: defaultWs.wireWorkspaceId,
        displayPath: defaultWs.displayPath,
        label: defaultWs.name,
        agentType: choice.id,
        agentLabel: choice.shortLabel,
      });
    }
  };

  return (
    <div className="composer-remote-picker">
      {/* 1. Multi-Device Selector Strip (all online & offline runners) */}
      <div className="composer-remote-section-label">
        <span>{isEn ? 'Workstation' : '目标工作站'}</span>
        <span className="tabular muted-text">
          {agentHub.onlineRunners.length}/{allRunners.length} {isEn ? 'online' : '在线'}
        </span>
      </div>
      <div className="composer-remote-chips" role="radiogroup" aria-label={isEn ? 'Workstations' : '工作站设备'}>
        {allRunners.map((runner) => {
          const active = runner.id === activeRunner.id;
          return (
            <button
              key={runner.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`composer-remote-chip${active ? ' active' : ''}${!runner.online ? ' is-offline' : ''}`}
              onClick={() => handleSelectDevice(runner)}
            >
              <span className={`remote-status-dot ${runner.online ? 'online' : ''}`} />
              <span>{runner.deviceName || runner.id}</span>
              {!runner.online ? (
                <span className="composer-remote-chip-state">{isEn ? 'Offline' : '离线'}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* 2. Explicit Concrete Agent Selector (No "Auto" button) */}
      <div className="composer-remote-section-label">
        <span>{isEn ? 'Launch Agent' : '启动引擎'}</span>
        <span className="composer-remote-active-agent-hint">{effectiveAgentChoice.label}</span>
      </div>
      <div className="composer-remote-agent-bar" role="radiogroup" aria-label={isEn ? 'Remote agent' : '远端启动引擎'}>
        {agentChoices.map((choice) => {
          const active = effectiveAgent === choice.id;
          return (
            <button
              key={choice.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`composer-remote-agent-pill${active ? ' active' : ''}`}
              onClick={() => handleSelectAgent(choice)}
            >
              <AgentHubBrandIcon agent={choice.brandId} size={15} />
              <span>{choice.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {/* 3. Offline Notice or Clean Human-Readable Workspaces */}
      {!activeRunner.online ? (
        <div className="composer-remote-offline-note">
          {isEn
            ? `${runnerName} is currently offline. Switch to an online workstation or bring it online to start a session.`
            : `${runnerName} 当前离线，可切换其他在线工作站或等待该电脑恢复在线后发起会话。`}
        </div>
      ) : null}

      {workspaces.length > 6 ? (
        <div className="composer-ws-search composer-remote-ws-search">
          <IconSearch size={13} className="composer-ws-search-icon" />
          <input
            type="search"
            value={wsSearch}
            onChange={(e) => setWsSearch(e.target.value)}
            placeholder={isEn ? 'Filter folders…' : '筛选工作目录…'}
            aria-label={isEn ? 'Filter workstation folders' : '筛选工作站目录'}
          />
          {wsSearch ? (
            <button
              type="button"
              className="remote-search-clear"
              aria-label={isEn ? 'Clear search' : '清空搜索'}
              onClick={() => setWsSearch('')}
            >
              <IconClose size={11} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="composer-ws-list">
        {filteredWorkspaces.length === 0 ? (
          <div className="composer-ctx-empty">
            <span>
              {wsSearch.trim()
                ? (isEn ? 'No matching folders.' : '没有匹配的工作目录。')
                : (isEn
                    ? 'No saved folders yet. Browse the PC filesystem below.'
                    : '该工作站暂无常用目录，点击下方按钮浏览电脑文件夹。')}
            </span>
          </div>
        ) : (
          filteredWorkspaces.map((ws) => {
            const selected =
              currentTarget?.runnerId === activeRunner.id &&
              currentTarget?.workspacePath === ws.wireWorkspaceId;
            return (
              <button
                key={ws.wireWorkspaceId}
                type="button"
                disabled={!activeRunner.online}
                className={`composer-ws-item${selected ? ' active' : ''}`}
                title={ws.displayPath}
                onClick={() => {
                  if (!activeRunner.online) return;
                  writeRememberedRemoteAgent(effectiveAgent);
                  onSelectTarget({
                    runnerId: activeRunner.id,
                    runnerName,
                    workspacePath: ws.wireWorkspaceId,
                    displayPath: ws.displayPath,
                    label: ws.name,
                    agentType: effectiveAgent,
                    agentLabel: effectiveAgentChoice.shortLabel,
                  });
                  onClose();
                }}
              >
                <IconFolder size={15} className="composer-ws-item-icon" />
                <span className="composer-ws-item-main">
                  <span className="composer-ws-item-title-row">
                    <strong>{ws.name}</strong>
                  </span>
                  <small>{ws.displayPath}</small>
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
          disabled={!activeRunner.online}
          onClick={() => {
            if (!activeRunner.online) return;
            writeRememberedRemoteAgent(effectiveAgent);
            onClose();
            onBrowseRemoteFolder(activeRunner, effectiveAgent);
          }}
        >
          <IconFolderPlus size={15} />
          <span>{isEn ? `Browse ${runnerName} Folders…` : `浏览 ${runnerName} 目录…`}</span>
        </button>
      </div>
    </div>
  );
}

/**
 * Compact viewport-clamped popover for switching the explicit remote Agent directly from the composer toolbar.
 */
export function ComposerRemoteAgentPopover({
  runner,
  currentAgentId,
  excludeOsmat = false,
  isEn,
  isMobile,
  anchorRef,
  composerCardRef,
  onSelectAgent,
  onClose,
}: {
  runner: RemoteRunnerInfo | null;
  currentAgentId: string;
  excludeOsmat?: boolean;
  isEn: boolean;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  composerCardRef: RefObject<HTMLElement | null>;
  onSelectAgent: (choice: RemoteAgentChoice) => void;
  onClose: () => void;
}) {
  const choices = useMemo(() => resolveRunnerRemoteAgents(runner, { excludeOsmat }), [excludeOsmat, runner]);
  const resolvedId = resolveEffectiveRemoteAgent(currentAgentId, runner, { excludeOsmat });
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);

  const measure = useCallback(() => {
    if (typeof window === 'undefined') return;
    const z = getActiveCssZoom();
    const rawTrigger = anchorRef.current?.getBoundingClientRect();
    const rawCard = composerCardRef.current?.getBoundingClientRect();
    const bounds = computeComposerPopoverBounds({
      vpW: Math.round(window.visualViewport?.width ?? window.innerWidth),
      vpH: Math.round(window.visualViewport?.height ?? window.innerHeight),
      windowInnerH: window.innerHeight,
      isMobile,
      triggerRect: rawTrigger ? { left: rawTrigger.left, top: rawTrigger.top, width: rawTrigger.width, right: rawTrigger.right } : null,
      cardRect: rawCard ? { left: rawCard.left, top: rawCard.top, width: rawCard.width, right: rawCard.right } : null,
      desiredDesktopWidth: 236,
      cssZoom: z,
    });
    if (!bounds) return;
    setBoxStyle({
      position: 'fixed',
      left: `${bounds.left}px`,
      right: bounds.right !== undefined ? `${bounds.right}px` : 'auto',
      bottom: `${bounds.bottom}px`,
      top: 'auto',
      width: bounds.width === 'auto' ? 'auto' : `${bounds.width}px`,
      maxHeight: `${bounds.maxHeight}px`,
    });
  }, [anchorRef, composerCardRef, isMobile]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    const onResize = () => measure();
    window.addEventListener('resize', onResize, { passive: true });
    return () => window.removeEventListener('resize', onResize);
  }, [measure]);

  const panel = (
    <div
      data-composer-popover="remote-agent"
      className={`composer-model-popover composer-remote-agent-popover${typeof document !== 'undefined' ? ' is-portaled' : ''}`}
      style={boxStyle ?? (typeof document !== 'undefined' ? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' } : undefined)}
      role="listbox"
      aria-label={isEn ? 'Choose launch agent' : '选择启动引擎'}
    >
      <div className="composer-tier-section-label">
        {isEn ? 'AgentHub Launch Agent' : '选择 AgentHub 启动引擎'}
      </div>
      <div className="composer-tier-list">
        {choices.map((choice) => {
          const selected = choice.id === resolvedId;
          return (
            <button
              key={choice.id}
              type="button"
              role="option"
              aria-selected={selected}
              className={`composer-tier-option${selected ? ' selected' : ''}`}
              onClick={() => {
                writeRememberedRemoteAgent(choice.id);
                onSelectAgent(choice);
                onClose();
              }}
            >
              <span className="composer-tier-option-main is-model-row">
                <AgentHubBrandIcon agent={choice.brandId} size={15} />
                <strong>{choice.label}</strong>
              </span>
              {selected ? <IconCheck size={14} /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(panel, document.body);
  }
  return panel;
}
