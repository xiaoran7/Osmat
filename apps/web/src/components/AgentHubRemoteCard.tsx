/**
 * Unified Real AgentHub v2.8.42 Insights, Runner Sidecar & Quick Stage Jumper (`AgentHubRemoteCard.tsx`).
 * Live full-screen remote sessions now live in the main conversation stage (`AgentHubMainStage`) and
 * left sidebar (`SidebarWorkstationSection`). This card focuses on:
 * 1. Real Remote Insights (Multi-PC Token/Cost Usage, Heatmap, Trend, MCP/Skills/Hooks, Plugins)
 * 2. Desktop Official `agenthub-runner` Sidecar Lifecycle Hosting
 * 3. One-tap jump from right drawer into full-screen main stage sessions
 * Author: Tanner
 */
import { useMemo, useState } from 'react';
import { formatCompactTokens, type RemoteRunnerInfo } from '../lib/agenthubRemoteClient';
import { collectDuplicateRunnerNames, formatRunnerDisplayLabel } from '../lib/agenthubRunnerLabels';
import { isLiveWaitingExecutionState, isRemoteSessionRunning } from '../lib/agenthubSessionTree';
import { formatAgentHubBannerError } from '../lib/agenthubWorkspaceFormat';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { OsmatProductStore } from '../types/product';
import { AgentHubInsightsPanel } from './AgentHubInsightsPanel';
import { AgentHubRemoteFolderModal } from './AgentHubRemoteFolderModal';
import { AgentHubRunnerSidecarCard } from './AgentHubRunnerSidecarCard';
import { IconAlertFence, IconCheck, IconChevronRight, IconFolder, IconMonitor, IconRefresh } from './Icons';
import { SegmentedControl } from './Primitives';

type HubCardTab = 'insights' | 'sessions' | 'runner';

export function buildRunnerDisplayLabelMap(
  runners: ReadonlyArray<Pick<RemoteRunnerInfo, 'id' | 'deviceName'>>,
): Map<string, string> {
  const uniqueRunners: Array<Pick<RemoteRunnerInfo, 'id' | 'deviceName'>> = [];
  const seenIds = new Set<string>();
  for (const runner of runners) {
    if (seenIds.has(runner.id)) continue;
    seenIds.add(runner.id);
    uniqueRunners.push(runner);
  }

  const duplicateNames = collectDuplicateRunnerNames(
    uniqueRunners.map((r) => (r.deviceName ?? '').trim() || r.id),
  );
  const initialLabels = uniqueRunners.map((r) => ({
    runner: r,
    label: formatRunnerDisplayLabel(r.deviceName, r.id, duplicateNames),
  }));

  const labelCounts = new Map<string, number>();
  for (const { label } of initialLabels) {
    const key = label.trim().toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }

  const map = new Map<string, string>();
  for (const { runner, label } of initialLabels) {
    const key = label.trim().toLowerCase();
    if ((labelCounts.get(key) ?? 0) > 1) {
      const base = (runner.deviceName ?? '').trim() || runner.id;
      const cleanId = runner.id.trim();
      map.set(runner.id, base === cleanId ? base : `${base} (${cleanId})`);
    } else {
      map.set(runner.id, label);
    }
  }
  return map;
}

export function AgentHubRemoteCard({
  store,
  agentHub,
}: {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
}) {
  const [activeTab, setActiveTab] = useState<HubCardTab>('insights');
  const [folderRunner, setFolderRunner] = useState<RemoteRunnerInfo | null>(null);

  const configured = agentHub?.configured ?? Boolean(store.settings.agentHubBaseUrl?.trim());
  const loading = agentHub?.loading ?? false;
  const errorMsg = agentHub?.error ?? '';
  const runners = agentHub?.runners ?? [];
  const onlineRunners = agentHub?.onlineRunners ?? [];
  const sessions = agentHub?.sessions ?? [];
  const runnerDisplayLabelById = useMemo(
    () => buildRunnerDisplayLabelMap([...runners, ...onlineRunners]),
    [runners, onlineRunners],
  );
  const formattedError = useMemo(
    () => (errorMsg ? formatAgentHubBannerError(errorMsg, false) : null),
    [errorMsg],
  );
  const discoveryItems = onlineRunners.flatMap((r) =>
    r.candidates.slice(0, 6).map((c) => ({ runner: r, cand: c })),
  );

  const openInMainStage = (runnerId: string, hubSessionId: string) => {
    agentHub?.selectRemoteSession(runnerId, hubSessionId);
    store.setRightSidebarOpen(false);
  };

  return (
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-label="AgentHub 远端工作站与用量洞察">
      <div className="card-header-row" style={{ marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <IconMonitor size={16} />
          <h2 className="section-title">AgentHub 洞察与执行器</h2>
          <span className={`pill ${configured && !errorMsg ? 'pill-ok' : 'pill-muted'}`}>
            {!configured ? '未配置网关' : errorMsg ? '连接异常' : `${onlineRunners.length} 台在线`}
          </span>
        </div>
        {agentHub ? (
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void agentHub.refreshSnapshot()}>
            <IconRefresh size={13} />
            <span>{loading ? '同步中…' : '刷新'}</span>
          </button>
        ) : null}
      </div>

      <SegmentedControl<HubCardTab>
        ariaLabel="AgentHub 功能分区"
        compact
        value={activeTab}
        onChange={setActiveTab}
        options={[
          { value: 'insights', label: '用量洞察' },
          { value: 'sessions', label: '工作站会话', ...(sessions.length > 0 ? { badge: String(sessions.length) } : {}) },
          { value: 'runner', label: '本机 Runner' },
        ]}
      />

      {activeTab === 'runner' ? (
        <AgentHubRunnerSidecarCard store={store} target={agentHub?.activeTarget} />
      ) : !configured ? (
        <div className="muted-text" style={{ fontSize: 13, lineHeight: 1.6 }}>
          尚未配置外部 AgentHub 网关。请前往「设置 → 连接与模型 → AgentHub」填写网关地址并登录账号或配置 Token，即可在左侧栏和主舞台直接操控电脑工作站并查看多机用量。
        </div>
      ) : activeTab === 'insights' ? (
        <AgentHubInsightsPanel key={agentHub?.endpointKey ?? 'none'} runners={runners} onToast={store.pushToast} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {errorMsg ? (
            <div
              className="stat-tile"
              role="alert"
              style={{ gap: 6, minWidth: 0, overflow: 'hidden', borderColor: 'var(--danger-border)' }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', width: '100%' }}>
                <span className="pill pill-danger"><IconAlertFence size={12} /><span>无法拉取远端会话</span></span>
                {agentHub ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={loading}
                    onClick={() => void agentHub.refreshSnapshot()}
                  >
                    <IconRefresh size={13} />
                    <span>{loading ? '重试中…' : '重试'}</span>
                  </button>
                ) : null}
              </div>
              <span className="muted-text" style={{ fontSize: 12, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                {formattedError?.summary || errorMsg}
              </span>
              {formattedError?.detail && formattedError.detail !== formattedError.summary ? (
                <span className="muted-text mono" style={{ fontSize: 11, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                  {formattedError.detail}
                </span>
              ) : null}
            </div>
          ) : null}

          {onlineRunners.length > 0 ? (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {onlineRunners.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className="btn btn-compact btn-subtle"
                  disabled={agentHub?.launchingKey === r.id}
                  onClick={() => setFolderRunner(r)}
                >
                  <IconFolder size={13} />
                  <span>{runnerDisplayLabelById.get(r.id) || r.deviceName || r.id} · 选目录新建</span>
                </button>
              ))}
            </div>
          ) : null}

          {sessions.length === 0 ? (
            errorMsg ? null : (
              <div className="muted-text" style={{ fontSize: 13 }}>
                已连接 AgentHub（{runners.length} 个 Runner），当前暂无远端活跃会话。点击左侧「新建对话」并在输入框顶部选择工作站即可启动。
              </div>
            )
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {sessions.slice(0, 12).map((s) => {
                const key = `${s.runnerId}::${s.hubSessionId}`;
                const pending = agentHub?.pendingCountForSession(s.runnerId, s.hubSessionId) ?? 0;
                const runnerLabel = runnerDisplayLabelById.get(s.runnerId) || s.runnerId;
                const stateLabel = isRemoteSessionRunning(s)
                  ? '运行中'
                  : s.online && (pending > 0 || isLiveWaitingExecutionState(s.executionState))
                    ? '待确认'
                    : s.online
                      ? '在线'
                      : '离线';
                return (
                  <button
                    key={key}
                    type="button"
                    className="stat-tile"
                    style={{ textAlign: 'left', cursor: 'pointer', gap: 4, minWidth: 0, overflow: 'hidden' }}
                    onClick={() => openInMainStage(s.runnerId, s.hubSessionId)}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, width: '100%', minWidth: 0 }}>
                      <strong style={{ fontSize: 13, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.title}</strong>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        {pending > 0 ? <span className="pill pill-danger tabular">{pending} 待确认</span> : null}
                        <span className={`pill ${s.controlConnected ? 'pill-ok' : 'pill-muted'}`}>
                          {s.controlConnected ? <IconCheck size={11} /> : null}
                          <span>{stateLabel}</span>
                        </span>
                        <IconChevronRight size={13} />
                      </span>
                    </div>
                    <span className="muted-text mono" style={{ fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {runnerLabel} · {s.agent} · 点击在主舞台全屏打开
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {discoveryItems.length > 0 && agentHub ? (
            <details className="workspace-disclosure">
              <summary className="workspace-summary" style={{ fontSize: 13 }}>
                <span>可恢复的本机历史会话 ({discoveryItems.length})</span>
              </summary>
              <div className="workspace-body" style={{ gap: 6 }}>
                {discoveryItems.slice(0, 8).map(({ runner, cand }) => (
                  <div key={`${runner.id}-${cand.providerSessionId}`} className="stat-tile" style={{ gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{cand.title}</strong>
                      <button
                        type="button"
                        className="btn btn-compact btn-subtle"
                        disabled={agentHub.launchingKey !== null}
                        onClick={() => {
                          void agentHub.resumeCandidate(runner, cand).then((id) => {
                            if (id) store.setRightSidebarOpen(false);
                          });
                        }}
                      >
                        <span>{agentHub.launchingKey === cand.providerSessionId ? '恢复中…' : '在主舞台恢复'}</span>
                      </button>
                    </div>
                    <span className="muted-text mono" style={{ fontSize: 11 }}>
                      {runnerDisplayLabelById.get(runner.id) || runner.deviceName || runner.id} · {cand.provider}
                      {cand.totalTokens ? ` · ${formatCompactTokens(cand.totalTokens)} tok` : ''}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </div>
      )}

      {agentHub ? (
        <AgentHubRemoteFolderModal
          open={folderRunner !== null}
          runnerId={folderRunner?.id ?? ''}
          runnerLabel={folderRunner ? (runnerDisplayLabelById.get(folderRunner.id) || folderRunner.deviceName || folderRunner.id) : ''}
          onClose={() => setFolderRunner(null)}
          onToast={store.pushToast}
          onSelected={({ workspacePath, label }) => {
            if (folderRunner) {
              void agentHub.launchWorkspaceSession(folderRunner, workspacePath, label).then((id) => {
                if (id) store.setRightSidebarOpen(false);
              });
            }
          }}
        />
      ) : null}
    </section>
  );
}
