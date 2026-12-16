/**
 * Osmat v2.4.8 — First-Class Left Sidebar Workstation Section (`SidebarWorkstationSection.tsx`).
 * Displays online AgentHub PC Runners, active remote sessions with live approval/question badges,
 * one-tap folder launcher, and collapsible native history resume candidates.
 * Author: Tanner
 */
import { useState } from 'react';
import { formatCompactTokens, type RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { AgentHubRemoteFolderModal } from './AgentHubRemoteFolderModal';
import { IconChevronRight, IconFolder, IconMonitor, IconPlus } from './Icons';

export interface SidebarWorkstationSectionProps {
  store: OsmatProductStore;
  agentHub: AgentHubGlobalStore;
  isMobile: boolean;
  onOpenRemoteSession?: (runnerId: string, hubSessionId: string) => void;
}

export function SidebarWorkstationSection({
  store,
  agentHub,
  isMobile,
  onOpenRemoteSession,
}: SidebarWorkstationSectionProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [folderRunner, setFolderRunner] = useState<RemoteRunnerInfo | null>(null);

  const discoveryItems = agentHub.onlineRunners.flatMap((runner) =>
    runner.candidates.slice(0, 5).map((cand) => ({ runner, cand })),
  );

  const totalPending = agentHub.allPendingApprovals.length + agentHub.allPendingQuestions.length;

  // Avoid duplicating AgentHub setup entry in the chat sidebar when unconfigured;
  // users configure and launch workstations from the single top-bar AgentHub stage.
  if (!agentHub.configured) {
    return null;
  }

  return (
    <section className="sidebar-workstation-section" aria-label="电脑工作站">
      <div className="sidebar-ws-head">
        <button
          type="button"
          className="sidebar-ws-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((p) => !p)}
        >
          <span style={{ display: 'inline-flex', transform: collapsed ? 'none' : 'rotate(90deg)', transition: 'transform 0.16s ease' }}>
            <IconChevronRight size={13} />
          </span>
          <IconMonitor size={13} />
          <span className="sidebar-ws-title">工作站</span>
          {agentHub.configured ? (
            <span className={`sidebar-ws-count tabular${agentHub.onlineRunners.length > 0 ? ' online' : ''}`}>
              {agentHub.onlineRunners.length} 在线
            </span>
          ) : null}
          {totalPending > 0 ? (
            <span className="sidebar-ws-pending-badge tabular" title="有待审批或待回复的远端任务">
              {totalPending}
            </span>
          ) : null}
        </button>
      </div>

      {!collapsed ? (
        !agentHub.configured ? (
          <button
            type="button"
            className="sidebar-ws-setup-btn"
            onClick={() => {
              if (isMobile) store.setDrawerOpen(false);
              store.setSettingsOpen(true);
            }}
          >
            <span>配置 AgentHub 远程电脑</span>
            <IconChevronRight size={13} />
          </button>
        ) : agentHub.error ? (
          <div className="sidebar-ws-error">
            <span>工作站连接异常</span>
            <button type="button" className="sidebar-ws-retry" onClick={() => void agentHub.refreshSnapshot()}>
              重试
            </button>
          </div>
        ) : (
          <div className="sidebar-ws-body">
            {/* Online Runner Quick-Launch Chips */}
            {agentHub.onlineRunners.length > 0 ? (
              <div className="sidebar-ws-runners">
                {agentHub.onlineRunners.map((runner) => (
                  <div key={runner.id} className="sidebar-ws-runner-row">
                    <span className="sidebar-ws-runner-info">
                      <span className="remote-status-dot online" />
                      <span className="sidebar-ws-runner-name">{runner.deviceName || runner.id}</span>
                    </span>
                    <button
                      type="button"
                      className="sidebar-ws-new-btn"
                      disabled={agentHub.launchingKey === runner.id}
                      title="在该电脑上选择目录新建会话"
                      onClick={() => setFolderRunner(runner)}
                    >
                      <IconPlus size={12} />
                      <span>新建</span>
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="sidebar-ws-empty">暂无在线工作站，请确认电脑端 Osmat 已启动。</div>
            )}

            {/* Active Remote Sessions */}
            {agentHub.sessions.length > 0 ? (
              <div className="sidebar-ws-sessions">
                {agentHub.sessions.slice(0, 14).map((sess) => {
                  const selected =
                    agentHub.activeTarget?.runnerId === sess.runnerId &&
                    agentHub.activeTarget?.hubSessionId === sess.hubSessionId;
                  const pendingCount = agentHub.pendingCountForSession(sess.runnerId, sess.hubSessionId);
                  const runnerName =
                    agentHub.runners.find((r) => r.id === sess.runnerId)?.deviceName || sess.runnerId;
                  return (
                    <button
                      key={`${sess.runnerId}::${sess.hubSessionId}`}
                      type="button"
                      className={`sidebar-ws-session-row${selected ? ' selected' : ''}`}
                      onClick={() => {
                        if (onOpenRemoteSession) onOpenRemoteSession(sess.runnerId, sess.hubSessionId);
                        else agentHub.selectRemoteSession(sess.runnerId, sess.hubSessionId);
                        if (isMobile) store.setDrawerOpen(false);
                      }}
                    >
                      <span className="sidebar-ws-session-top">
                        <span className={`sidebar-ws-state-dot ${sess.online ? 'online' : ''}`} />
                        <span className="sidebar-ws-session-title">{sess.title}</span>
                        {pendingCount > 0 ? (
                          <span className="sidebar-ws-pending-badge tabular">{pendingCount}</span>
                        ) : null}
                      </span>
                      <span className="sidebar-ws-session-meta">
                        <span>{runnerName}</span>
                        <span>·</span>
                        <span>{sess.agent}</span>
                        <span>·</span>
                        <span>{isRemoteSessionRunning(sess) ? '运行中' : sess.online ? '在线' : '离线'}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : agentHub.onlineRunners.length > 0 ? (
              <div className="sidebar-ws-empty">点击上方「+ 新建」直接在电脑目录启动会话。</div>
            ) : null}

            {/* Collapsible Native Resumable History Candidates */}
            {discoveryItems.length > 0 ? (
              <div className="sidebar-ws-history">
                <button
                  type="button"
                  className="sidebar-ws-history-toggle"
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((p) => !p)}
                >
                  <IconFolder size={12} />
                  <span>可恢复的电脑历史 ({discoveryItems.length})</span>
                  <span style={{ marginLeft: 'auto', display: 'inline-flex', transform: historyOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.16s ease' }}>
                    <IconChevronRight size={12} />
                  </span>
                </button>
                {historyOpen ? (
                  <div className="sidebar-ws-history-list">
                    {discoveryItems.slice(0, 8).map(({ runner, cand }) => (
                      <button
                        key={`${runner.id}-${cand.providerSessionId}`}
                        type="button"
                        className="sidebar-ws-history-item"
                        disabled={agentHub.launchingKey !== null}
                        onClick={() => {
                          void agentHub.resumeCandidate(runner, cand).then((id) => {
                            if (id && isMobile) store.setDrawerOpen(false);
                          });
                        }}
                      >
                        <span className="sidebar-ws-history-title">{cand.title}</span>
                        <span className="sidebar-ws-history-sub tabular">
                          {cand.provider}
                          {cand.totalTokens ? ` · ${formatCompactTokens(cand.totalTokens)} tok` : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      ) : null}

      <AgentHubRemoteFolderModal
        open={folderRunner !== null}
        runnerId={folderRunner?.id ?? ''}
        runnerLabel={folderRunner?.deviceName || folderRunner?.id || ''}
        onClose={() => setFolderRunner(null)}
        onToast={store.pushToast}
        onSelected={({ workspacePath, label }) => {
          if (folderRunner) {
            void agentHub.launchWorkspaceSession(folderRunner, workspacePath, label).then((id) => {
              if (id && isMobile) store.setDrawerOpen(false);
            });
          }
        }}
      />
    </section>
  );
}
