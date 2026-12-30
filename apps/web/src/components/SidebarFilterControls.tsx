/**
 * Osmat — Focused sidebar filter controls (`SidebarFilterControls.tsx`).
 * Renders device, agent, and canonical workspace `CdsSelect` filters plus the search trigger
 * inside `.ah-sb-controls`, keeping `SidebarAgentHubPanel.tsx` modular and well under 800 lines.
 * Author: Tanner
 */
import type { ReactNode, RefObject } from 'react';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { LOCAL_DEVICE, shouldShowWorkspaceFilter, type WorkspaceFilterOption } from '../lib/conversationList';
import { intentPreloadHandlers, preloadCommandPalette } from '../utils/viewPreloader';
import { AgentHubBrandIcon } from './AgentHubBrandIcon';
import { CdsSelect, type CdsSelectOption } from './CdsSelect';
import { formatCompactPath } from './composerWorkspaceSelection';
import { IconClose, IconFolder, IconMonitor, IconSearch } from './Icons';

export interface SidebarAgentOption {
  id: string;
  label: string;
  count: number;
}

export interface SidebarFilterControlsProps {
  isEn: boolean;
  device: string;
  deviceCount: number;
  hasSeparateLocal: boolean;
  sortedRunners: readonly RemoteRunnerInfo[];
  runnerLabels: ReadonlyMap<string, string>;
  selectedAgentId: string;
  agentOptions: readonly SidebarAgentOption[];
  selectedWorkspaceKey: string;
  workspaceOptions: readonly WorkspaceFilterOption[];
  searchQuery: string;
  searchShortcutTitle: string;
  searchInputRef: RefObject<HTMLButtonElement | null>;
  onChangeDevice: (nextDevice: string) => void;
  onChangeAgent: (nextAgent: string) => void;
  onChangeWorkspace: (nextWorkspace: string) => void;
  onOpenSearch: () => void;
  onClearSearch: () => void;
  children?: ReactNode;
}

export function SidebarFilterControls({
  isEn,
  device,
  deviceCount,
  hasSeparateLocal,
  sortedRunners,
  runnerLabels,
  selectedAgentId,
  agentOptions,
  selectedWorkspaceKey,
  workspaceOptions,
  searchQuery,
  searchShortcutTitle,
  searchInputRef,
  onChangeDevice,
  onChangeAgent,
  onChangeWorkspace,
  onOpenSearch,
  onClearSearch,
  children,
}: SidebarFilterControlsProps) {
  const deviceOptions: CdsSelectOption[] = [];
  if (deviceCount > 1 || device !== 'all') {
    const onlineDeviceCount = sortedRunners.filter((runner) => runner.online).length + Number(hasSeparateLocal);
    const anyOnline = onlineDeviceCount > 0;
    deviceOptions.push({
      value: 'all',
      label: isEn ? 'All devices' : '全部设备',
      badge: `${onlineDeviceCount}/${deviceCount}`,
      icon: <span className={`remote-status-dot ${anyOnline ? 'online' : ''}`} />,
    });
  }
  if (hasSeparateLocal) {
    deviceOptions.push({ value: LOCAL_DEVICE, label: isEn ? 'This device' : '本机', icon: <IconMonitor size={14} /> });
  }
  for (const r of sortedRunners) {
    const name = runnerLabels.get(r.id) ?? (r.deviceName || r.id);
    const stateLabel = r.online ? (isEn ? 'Online' : '在线') : (isEn ? 'Offline' : '离线');
    deviceOptions.push({
      value: r.id,
      label: name,
      badge: stateLabel,
      icon: <span className={`remote-status-dot ${r.online ? 'online' : ''}`} />,
    });
  }
  if (device !== 'all' && !deviceOptions.some((opt) => opt.value === device)) {
    deviceOptions.push({
      value: device,
      label: device === LOCAL_DEVICE ? (isEn ? 'This device' : '本机') : device,
      badge: device === LOCAL_DEVICE ? undefined : (isEn ? 'Offline' : '离线'),
      icon: device === LOCAL_DEVICE ? <IconMonitor size={14} /> : <span className="remote-status-dot" />,
    });
  }

  const agentSelectOptions: CdsSelectOption[] = agentOptions.map((opt) => ({
    value: opt.id,
    label: opt.label,
    badge: String(opt.count),
    icon: opt.id === 'all' ? undefined : <AgentHubBrandIcon agent={opt.id} size={14} />,
  }));

  const workspaceSelectOptions: CdsSelectOption[] = workspaceOptions.map((opt) => ({
    value: opt.id,
    label: opt.label,
    badge: String(opt.count),
    description: opt.duplicateLabel && opt.displayPath ? formatCompactPath(opt.displayPath) : undefined,
    icon: <IconFolder size={13} />,
  }));

  return (
    <div className="ah-sb-controls">
      {deviceCount > 1 || device !== 'all' ? (
        <div className="ah-sb-device-bar">
          <div className="ah-sb-device-select">
            <CdsSelect
              label={isEn ? 'Filter by device' : '按设备筛选'}
              variant="compact"
              value={device}
              options={deviceOptions}
              onChange={onChangeDevice}
            />
          </div>
        </div>
      ) : null}

      {agentOptions.length > 2 || selectedAgentId !== 'all' ? (
        <div className="ah-sb-agent-select">
          <CdsSelect
            label={isEn ? 'Filter by Agent' : '按 Agent 筛选'}
            variant="compact"
            value={selectedAgentId}
            options={agentSelectOptions}
            onChange={onChangeAgent}
          />
        </div>
      ) : null}

      {shouldShowWorkspaceFilter(workspaceOptions, selectedWorkspaceKey) ? (
        <div className="ah-sb-workspace-select">
          <CdsSelect
            label={isEn ? 'Filter by workspace' : '按工作区筛选'}
            variant="compact"
            value={selectedWorkspaceKey}
            options={workspaceSelectOptions}
            onChange={onChangeWorkspace}
          />
        </div>
      ) : null}

      <div className="ah-sb-search-box">
        <span className="ah-sb-lead-slot" aria-hidden="true">
          <IconSearch size={13} className="ah-sb-search-icon" />
        </span>
        <button
          ref={searchInputRef}
          type="button"
          className="ah-sb-open-search"
          {...intentPreloadHandlers(preloadCommandPalette)}
          onClick={onOpenSearch}
          title={searchShortcutTitle}
        >{searchQuery || (isEn ? 'Search chats and messages' : '搜索会话和消息')}</button>
        {searchQuery ? (
          <button
            type="button"
            className="remote-search-clear"
            aria-label={isEn ? 'Clear search' : '清空搜索'}
            onClick={onClearSearch}
          >
            <IconClose size={11} />
          </button>
        ) : null}
      </div>

      {children}
    </div>
  );
}
