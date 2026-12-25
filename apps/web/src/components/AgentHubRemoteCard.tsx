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
import { useI18n } from '../i18n/messages';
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
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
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
    () => (errorMsg ? formatAgentHubBannerError(errorMsg, isEn) : null),
    [errorMsg, isEn],
  );
  const discoveryItems = onlineRunners.flatMap((r) =>
    r.candidates.slice(0, 6).map((c) => ({ runner: r, cand: c })),
  );

  const openInMainStage = (runnerId: string, hubSessionId: string) => {
    agentHub?.selectRemoteSession(runnerId, hubSessionId);
    store.setRightSidebarOpen(false);
  };

  return (
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }} aria-label={m.ahCardAria}>
      <div className="card-header-row" style={{ marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <IconMonitor size={16} />
          <h2 className="section-title">{m.ahCardTitle}</h2>
          <span className={`pill ${configured && !errorMsg ? 'pill-ok' : 'pill-muted'}`}>
            {!configured ? m.ahGatewayUnconfigured : errorMsg ? m.ahConnectionError : m.ahOnlineRunnersCount(onlineRunners.length)}
          </span>
        </div>
        {agentHub ? (
          <button type="button" className="btn btn-compact btn-subtle" disabled={loading} onClick={() => void agentHub.refreshSnapshot()}>
            <IconRefresh size={13} />
            <span>{loading ? m.ahSyncing : m.ahRefresh}</span>
          </button>
        ) : null}
      </div>

      <SegmentedControl<HubCardTab>
        ariaLabel={m.ahTabsAria}
        compact
        value={activeTab}
        onChange={setActiveTab}
        options={[
          { value: 'insights', label: m.ahTabInsights },
          { value: 'sessions', label: m.ahTabSessions, ...(sessions.length > 0 ? { badge: String(sessions.length) } : {}) },
          { value: 'runner', label: m.ahTabRunner },
        ]}
      />

      {activeTab === 'runner' ? (
        <AgentHubRunnerSidecarCard store={store} target={agentHub?.activeTarget} />
      ) : !configured ? (
        <div className="muted-text" style={{ fontSize: 13, lineHeight: 1.6 }}>
          {m.ahUnconfiguredHint}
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
                <span className="pill pill-danger"><IconAlertFence size={12} /><span>{m.ahSessionsLoadFailed}</span></span>
                {agentHub ? (
                  <button
                    type="button"
                    className="btn btn-compact btn-subtle"
                    disabled={loading}
                    onClick={() => void agentHub.refreshSnapshot()}
                  >
                    <IconRefresh size={13} />
                    <span>{loading ? m.ahRetrying : m.ahRetry}</span>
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
                  <span>{runnerDisplayLabelById.get(r.id) || r.deviceName || r.id} · {m.ahPickFolderNew}</span>
                </button>
              ))}
            </div>
          ) : null}

          {sessions.length === 0 ? (
            errorMsg ? null : (
              <div className="muted-text" style={{ fontSize: 13 }}>
                {m.ahNoActiveSessions(runners.length)}
              </div>
            )
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {sessions.slice(0, 12).map((s) => {
                const key = `${s.runnerId}::${s.hubSessionId}`;
                const pending = agentHub?.pendingCountForSession(s.runnerId, s.hubSessionId) ?? 0;
                const runnerLabel = runnerDisplayLabelById.get(s.runnerId) || s.runnerId;
                const stateLabel = isRemoteSessionRunning(s)
                  ? m.ahStateRunning
                  : s.online && (pending > 0 || isLiveWaitingExecutionState(s.executionState))
                    ? m.ahStateWaiting
                    : s.online
                      ? m.ahStateOnline
                      : m.ahStateOffline;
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
                        {pending > 0 ? <span className="pill pill-danger tabular">{m.ahPendingCount(pending)}</span> : null}
                        <span className={`pill ${s.controlConnected ? 'pill-ok' : 'pill-muted'}`}>
                          {s.controlConnected ? <IconCheck size={11} /> : null}
                          <span>{stateLabel}</span>
                        </span>
                        <IconChevronRight size={13} />
                      </span>
                    </div>
                    <span className="muted-text mono" style={{ fontSize: 11.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {runnerLabel} · {s.agent} · {m.ahClickOpenFullScreen}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {discoveryItems.length > 0 && agentHub ? (
            <details className="workspace-disclosure">
              <summary className="workspace-summary" style={{ fontSize: 13 }}>
                <span>{m.ahRecoverableHistory(discoveryItems.length)}</span>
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
                        <span>{agentHub.launchingKey === cand.providerSessionId ? m.ahResuming : m.ahResumeInStage}</span>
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
