/**
 * Osmat — Main-Screen AgentHub Remote Session Target Picker & Inline Agent Switcher (`ComposerRemoteTargetPicker.tsx`).
 * - Supports switching cleanly across ALL online & offline runner devices (never hardcoded to one host).
 * - Displays clean, deduplicated, human-readable folder names and paths (never dumps `ws-...` internal IDs).
 * - Removes redundant `自动` (Auto) option and manual refresh button: defaults to an explicit concrete Agent
 *   and syncs Agent choices immediately into the composer bar with unmistakable feedback.
 * Author: Tanner
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { buildRunnerDeviceLabelMap, formatLocalDeviceLabel, uniqueRunnerDevices } from '../lib/agenthubRunnerLabels';
import {
  buildCleanRunnerWorkspaces,
  resolveEffectiveRemoteAgent,
  resolveRunnerRemoteAgents,
  type RemoteAgentChoice,
} from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { isMobilePlatformContext } from '../utils/tauriHostBridge';
import { handleRovingSelectionKeyDown, resolveRovingTabIndex } from '../utils/useAccessibleOverlay';
import { useImeCompositionGuard } from '../utils/useImeCompositionGuard';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { useComposerPopoverFocus, useComposerPopoverStyle } from './ComposerModelPopover';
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
  /** Human-readable normalized path (`D:/Workspace/Project/Example-App`). */
  displayPath?: string;
  /** Clean folder basename (`Agent-Nexus`). */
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
    return uniqueRunnerDevices(raw, agentHub?.verifiedLocalRunnerId).sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (a.deviceName || a.id).localeCompare(b.deviceName || b.id);
    });
  }, [agentHub?.runners, agentHub?.verifiedLocalRunnerId]);

  const runnerLabelById = useMemo(
    () => buildRunnerDeviceLabelMap(allRunners, isEn, agentHub?.verifiedLocalRunnerId),
    [allRunners, isEn, agentHub?.verifiedLocalRunnerId],
  );

  const [pickedRunnerId, setPickedRunnerId] = useState<string>(
    () => currentTarget?.runnerId || allRunners[0]?.id || '',
  );
  const [wsSearch, setWsSearch] = useState<string>('');

  const activeRunner = useMemo<RemoteRunnerInfo | null>(() => {
    if (allRunners.length === 0) return null;
    return allRunners.find((r) => r.id === pickedRunnerId) ?? allRunners[0] ?? null;
  }, [allRunners, pickedRunnerId]);
  const imeGuard = useImeCompositionGuard({ scopeKey: activeRunner?.id ?? null });

  const shouldExcludeOsmat = useCallback(
    (runner: RemoteRunnerInfo | null | undefined) => !isMobileHost && Boolean(runner?.localDirect),
    [isMobileHost],
  );

  const excludeOsmat = shouldExcludeOsmat(activeRunner);

  const agentChoices = useMemo<RemoteAgentChoice[]>(
    () => resolveRunnerRemoteAgents(activeRunner, { excludeOsmat, includeUnavailable: true }),
    [activeRunner, excludeOsmat],
  );

  const [pickedAgent, setPickedAgent] = useState<string>(
    () => currentTarget?.agentType || resolveEffectiveRemoteAgent(undefined, activeRunner, { excludeOsmat }),
  );

  const effectiveAgent = useMemo(() => {
    if (pickedAgent && agentChoices.some((choice) => choice.id === pickedAgent && choice.launchable)) {
      return pickedAgent;
    }
    return resolveEffectiveRemoteAgent(undefined, activeRunner, { excludeOsmat });
  }, [activeRunner, agentChoices, excludeOsmat, pickedAgent]);

  useEffect(() => {
    if (pickedAgent !== effectiveAgent) {
      setPickedAgent(effectiveAgent);
    }
  }, [effectiveAgent, pickedAgent]);

  const effectiveAgentChoice = useMemo(
    () => agentChoices.find((choice) => choice.id === effectiveAgent && choice.launchable),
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
    const isPlatformGateway = store.connectionMode === 'platform-gateway';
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
        <button
          type="button"
          className="btn btn-compact btn-primary"
          onClick={() => {
            onClose();
            onOpenGatewaySettings();
          }}
        >
          <IconSliders size={13} />
          <span>
            {isPlatformGateway
              ? (isEn ? 'Pair a Computer' : '前往绑定电脑设备')
              : (isEn ? 'Open Workstation Settings' : '前往工作站设置')}
          </span>
        </button>
        <span className="remote-session-shimmer-label">
          {isEn ? 'Auto-syncing workstations…' : '正在后台自动同步工作站…'}
        </span>
      </div>
    );
  }

  const runnerName = runnerLabelById.get(activeRunner.id) ?? (activeRunner.deviceName || activeRunner.id);

  const handleSelectDevice = (runner: RemoteRunnerInfo) => {
    setPickedRunnerId(runner.id);
    setWsSearch('');
    const excl = shouldExcludeOsmat(runner);
    const nextAgentId = resolveEffectiveRemoteAgent(undefined, runner, { excludeOsmat: excl });
    setPickedAgent(nextAgentId);
  };

  const handleSelectAgent = (choice: RemoteAgentChoice) => {
    setPickedAgent(choice.id);
    if (!activeRunner.online) return;
    if (currentTarget && currentTarget.runnerId === activeRunner.id) {
      onSelectTarget({
        ...currentTarget,
        agentType: choice.id,
        agentLabel: choice.shortLabel,
      });
      return;
    }
    const defaultWs = workspaces.length === 1 ? workspaces[0] : undefined;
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

  const runnerRovingStates = allRunners.map((runner) => ({ active: runner.id === activeRunner.id }));
  const agentRovingStates = agentChoices.map((choice) => ({
    active: effectiveAgent === choice.id,
    disabled: !activeRunner.online || !choice.launchable,
  }));
  const enabledAgentChoices = agentChoices.filter((choice) => activeRunner.online && choice.launchable);

  return (
    <div className="composer-remote-picker">
      {/* 1. Multi-Device Selector Strip (all online & offline runners) */}
      <div className="composer-remote-section-label">
        <span>{isEn ? 'Workstation' : '目标工作站'}</span>
        <span className="tabular muted-text">
          {allRunners.filter((r) => r.online).length}/{allRunners.length} {isEn ? 'online' : '在线'}
        </span>
      </div>
      <div
        className="composer-remote-chips"
        role="radiogroup"
        aria-label={isEn ? 'Workstations' : '工作站设备'}
        onKeyDown={(event) => {
          handleRovingSelectionKeyDown(event, {
            mode: 'radiogroup',
            onSelect: (_el, idx) => {
              const next = allRunners[idx];
              if (next) handleSelectDevice(next);
            },
          });
        }}
      >
        {allRunners.map((runner, idx) => {
          const active = runner.id === activeRunner.id;
          return (
            <button
              key={runner.id}
              type="button"
              role="radio"
              tabIndex={resolveRovingTabIndex(runnerRovingStates, idx)}
              aria-checked={active}
              className={`composer-remote-chip${!runner.online ? ' is-offline' : ''}`}
              onClick={() => handleSelectDevice(runner)}
            >
              <span className={`remote-status-dot ${runner.online ? 'online' : ''}`} />
              <span>{runnerLabelById.get(runner.id) ?? (runner.deviceName || runner.id)}</span>
              {active ? <IconCheck size={13} /> : null}
              {!runner.online ? (
                <span className="composer-remote-chip-state">{isEn ? 'Offline' : '离线'}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* 2. Explicit Concrete Agent Selector (No "Auto" button) */}
      <div className="composer-remote-section-label">
        <span>Agent</span>
        <span className="composer-remote-active-agent-hint">{effectiveAgentChoice?.label}</span>
      </div>
      <div
        className="composer-remote-agent-bar"
        role="radiogroup"
        aria-label={isEn ? 'Remote agent' : '远端启动引擎'}
        onKeyDown={(event) => {
          handleRovingSelectionKeyDown(event, {
            mode: 'radiogroup',
            disabled: !activeRunner.online,
            onSelect: (_el, idx) => {
              const next = enabledAgentChoices[idx];
              if (next) handleSelectAgent(next);
            },
          });
        }}
      >
        {agentChoices.map((choice, idx) => {
          const active = effectiveAgent === choice.id;
          return (
            <button
              key={choice.id}
              type="button"
              role="radio"
              tabIndex={resolveRovingTabIndex(agentRovingStates, idx)}
              aria-checked={active}
              className="composer-remote-agent-pill"
              disabled={!activeRunner.online || !choice.launchable}
              title={unavailableReason(choice, isEn)}
              onClick={() => handleSelectAgent(choice)}
            >
              <AgentHubBrandIcon agent={choice.brandId} size={15} />
              <span>{choice.shortLabel}</span>
              {active ? <IconCheck size={13} /> : null}
            </button>
          );
        })}
      </div>
      {activeRunner.online && !effectiveAgentChoice ? (
        <div className="composer-remote-offline-note">
          {isEn ? 'No agent is ready on this device.' : '这台设备暂时没有可启动的 Agent。'}
        </div>
      ) : null}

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
            {...imeGuard.inputProps}
            onChange={(e) => setWsSearch(e.target.value)}
            onKeyDown={(e) => {
              if (imeGuard.isComposingKeyEvent(e)) {
                e.stopPropagation?.();
              }
            }}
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
                disabled={!activeRunner.online || !effectiveAgentChoice}
                className="composer-ws-item"
                aria-pressed={selected}
                title={ws.displayPath}
                onClick={() => {
                  if (!activeRunner.online || !effectiveAgentChoice) return;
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
          disabled={!activeRunner.online || !effectiveAgentChoice || !activeRunner.remoteFsSupported}
          title={!activeRunner.remoteFsSupported ? (isEn ? 'Remote folder browsing is not supported on this workstation.' : '该工作站不支持远端目录浏览') : undefined}
          onClick={() => {
            if (!activeRunner.online || !activeRunner.remoteFsSupported) return;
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

function unavailableReason(choice: RemoteAgentChoice, isEn: boolean) {
  if (choice.launchable) return undefined;
  if (choice.brandId === 'antigravity' && choice.reason === 'runtime_not_found') {
    return isEn ? 'This workstation could not find the Antigravity desktop service or the agy CLI.' : '工作站未检测到 Antigravity 桌面服务或 agy 命令行工具。';
  }
  if (choice.brandId === 'claude' && choice.reason === 'binary_not_found') {
    return isEn
      ? 'Claude Code CLI not found. Install the claude CLI or open the Code tab once in Claude Desktop.'
      : '未检测到 Claude Code 命令行工具，请安装 claude CLI 或在 Claude Desktop 中打开一次 Code 标签页。';
  }
  if (choice.reason === 'binary_not_found') return isEn ? 'Not detected on this device' : '这台设备上未检测到该 Agent';
  return isEn ? 'Unavailable for new chats' : '暂时无法新建对话';
}

export function ComposerRemoteAgentPopover({
  runners,
  localAgents,
  verifiedLocalRunnerId,
  hideLocalAgents = false,
  currentRunnerId,
  currentAgentId,
  desktop,
  isEn,
  isMobile,
  anchorRef,
  onSelectRemote,
  onSelectLocal,
  onOpenWorkstationSettings,
  onClose,
}: {
  runners: readonly RemoteRunnerInfo[];
  localAgents: OsmatProductStore['agents'];
  verifiedLocalRunnerId?: string | null;
  hideLocalAgents?: boolean;
  currentRunnerId?: string;
  currentAgentId: string;
  desktop: boolean;
  isEn: boolean;
  isMobile: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  onSelectRemote: (runner: RemoteRunnerInfo, choice: RemoteAgentChoice) => void;
  onSelectLocal: (id: string) => void;
  onOpenWorkstationSettings?: () => void;
  onClose?: () => void;
}) {
  const autoId = useId();
  const listboxId = `osmat-remote-agent-lb-${autoId}`;
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const boxStyle = useComposerPopoverStyle({ anchorRef, isMobile, desiredDesktopWidth: 298 });
  useComposerPopoverFocus({
    open: true,
    ready: Boolean(boxStyle),
    containerRef: popoverRef,
    triggerRef: anchorRef,
    onEscape: onClose,
  });
  const devices = uniqueRunnerDevices(runners, verifiedLocalRunnerId).sort((left, right) =>
    Number(right.id === verifiedLocalRunnerId) - Number(left.id === verifiedLocalRunnerId) || Number(right.online) - Number(left.online));
  const runnerLabelById = useMemo(
    () => buildRunnerDeviceLabelMap(devices, isEn, verifiedLocalRunnerId),
    [devices, isEn, verifiedLocalRunnerId],
  );
  const runnerGroups = devices.flatMap((runner) => {
    const choices = resolveRunnerRemoteAgents(runner, { excludeOsmat: desktop && runner.localDirect, includeUnavailable: true });
    if (!choices.length && runner.localDirect) return [];
    return [{ runner, choices, offline: !runner.online ? (isEn ? 'Device offline' : '设备离线') : undefined }];
  });
  const populatedRunners = runnerGroups.filter((group) => group.choices.length > 0);
  const emptyRunners = runnerGroups.filter((group) => group.choices.length === 0);
  const hasLocalOptions = !hideLocalAgents && localAgents.length > 0;
  const hasAnyOptions = hasLocalOptions || populatedRunners.length > 0;
  const localRunner = devices.find(runner => runner.id === verifiedLocalRunnerId);
  const localLabel = localRunner ? runnerLabelById.get(localRunner.id) : formatLocalDeviceLabel(undefined, isEn);

  const rovingOptionStates: Array<{ key: string; active: boolean; disabled: boolean }> = [];
  if (hasLocalOptions) {
    for (const agent of localAgents) {
      rovingOptionStates.push({
        key: `local:${agent.id}`,
        active: currentRunnerId === undefined && currentAgentId === agent.id,
        disabled: !agent.available,
      });
    }
  }
  for (const { runner, choices, offline } of populatedRunners) {
    for (const choice of choices) {
      rovingOptionStates.push({
        key: `${runner.id}:${choice.id}`,
        active: runner.id === currentRunnerId && currentAgentId === choice.id,
        disabled: Boolean(offline ?? unavailableReason(choice, isEn)),
      });
    }
  }
  const rovingIndexByKey = new Map(rovingOptionStates.map((item, idx) => [item.key, idx]));

  const option = (id: string, label: string, reason: string | undefined, select: () => void, runnerId?: string) => {
    const selected = runnerId === currentRunnerId && currentAgentId === id;
    const optIdx = rovingIndexByKey.get(`${runnerId ?? 'local'}:${id}`) ?? -1;
    return (
      <button
        key={id}
        id={`${listboxId}-opt-${runnerId ?? 'local'}-${id}`}
        type="button"
        role="option"
        tabIndex={resolveRovingTabIndex(rovingOptionStates, optIdx)}
        aria-selected={selected}
        disabled={!!reason}
        className="composer-tier-option"
        onClick={select}
      >
        <span className="composer-tier-option-main is-model-row">
          <AgentHubBrandIcon agent={id} size={16} />
          <span className="composer-agent-copy"><strong>{label}</strong>{reason ? <small>{reason}</small> : null}</span>
        </span>
        {selected ? <IconCheck size={14} /> : null}
      </button>
    );
  };

  const panel = (
    <div
      ref={popoverRef}
      tabIndex={-1}
      data-composer-popover="remote-agent"
      className={`composer-model-popover composer-remote-agent-popover${typeof document !== 'undefined' ? ' is-portaled' : ''}`}
      style={boxStyle ?? (typeof document !== 'undefined' ? { position: 'fixed', left: 12, right: 12, bottom: 92, visibility: 'hidden' } : undefined)}
      role="dialog"
      aria-label={isEn ? 'Choose agent' : '选择 Agent'}
    >
      {hasAnyOptions ? (
        <div
          className="composer-tier-list"
          role="listbox"
          aria-label={isEn ? 'Choose agent' : '选择 Agent'}
          onKeyDown={(event) => {
            handleRovingSelectionKeyDown(event, { mode: 'listbox' });
          }}
        >
          {hasLocalOptions ? (
            <div role="group" aria-labelledby={`${listboxId}-grp-local`}>
              <div id={`${listboxId}-grp-local`} className="composer-tier-section-label" role="presentation">{localLabel}</div>
              {localAgents.map(agent => option(agent.id, agent.label,
                agent.available ? undefined : (isEn ? 'Unavailable' : '暂不可用'), () => onSelectLocal(agent.id)))}
            </div>
          ) : null}
          {populatedRunners.map(({ runner, choices, offline }) => {
            const labelId = `${listboxId}-grp-${runner.id}`;
            const runnerLabel = runnerLabelById.get(runner.id) ?? (runner.deviceName || runner.id);
            const sharesNativeHeading = hasLocalOptions && runner.id === localRunner?.id;
            return (
              <div
                key={runner.id}
                role="group"
                aria-labelledby={!sharesNativeHeading ? labelId : undefined}
                aria-label={sharesNativeHeading ? runnerLabel : undefined}
              >
                {!sharesNativeHeading ? <div id={labelId} className="composer-tier-section-label" role="presentation">{runnerLabel}</div> : null}
                {choices.map(choice => option(choice.id, choice.label, offline ?? unavailableReason(choice, isEn),
                  () => onSelectRemote(runner, choice), runner.id))}
              </div>
            );
          })}
        </div>
      ) : null}
      {emptyRunners.map(({ runner, offline }) => (
        <div key={`empty-${runner.id}`} className="composer-tier-list">
          <div className="composer-tier-section-label">
            {runnerLabelById.get(runner.id) ?? (runner.deviceName || runner.id)}
          </div>
          <div className="composer-ctx-empty">{offline ?? (isEn ? 'No agents reported' : '尚未获取到 Agent 列表')}</div>
        </div>
      ))}
      {devices.length === 0 && hideLocalAgents ? (
        <div className="composer-remote-empty">
          <strong>{isEn ? 'No workstations bound yet' : '尚未绑定在线工作站'}</strong>
          <p>
            {isEn
              ? 'Pair a computer in Settings to choose an online workstation and agent.'
              : '在设置中绑定电脑设备后，即可选择在线工作站与 Agent。'}
          </p>
          {onOpenWorkstationSettings ? (
            <button
              type="button"
              className="btn btn-compact btn-primary"
              onClick={onOpenWorkstationSettings}
            >
              <IconSliders size={13} />
              <span>{isEn ? 'Pair a Computer' : '前往绑定电脑设备'}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (typeof document !== 'undefined') {
    return createPortal(panel, document.body);
  }
  return panel;
}
