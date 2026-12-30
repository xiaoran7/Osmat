/**
 * Osmat v2.6.4 — Multi-Level Usage Statistics & Insights Panel inside Settings (`SettingsUsagePanel.tsx`).
 * Consolidates multi-PC AgentHub usage analytics, Magpie quota ledger, and local Osmat session stats
 * so usage telemetry lives cleanly in Settings rather than cluttering the sidebar or a standalone lobby.
 * Author: Tanner
 */
import { Suspense, lazy } from 'react';
import { useI18n } from '../i18n/messages';
import { useResolvedHostPluginRegistry, type HostPluginRegistry } from '../plugins';
import { formatCompactTokens } from '../lib/agenthubRemoteClient';
import { formatOptionalUsd } from '../lib/usageCost';
import { getSessionReportedRunCount, useLocalUsageAggregate, useSessionRunUsage } from '../state/ephemeralStores';
import { knownSessionEntryCount } from '../state/productSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { useSettingsSubViewFocus } from '../utils/useSettingsSubViewFocus';
import { IconBarChart, IconChat, IconPlugins } from './Icons';
import { SettingsDivider, SettingsInfoRow, SettingsNavRow, SettingsSection } from './Primitives';
import { formatHostSummary } from './SettingsConnectionPanel';

const AgentHubInsightsPanel = lazy(() =>
  import('./AgentHubInsightsPanel').then((m) => ({ default: m.AgentHubInsightsPanel })),
);

export type UsageSubView = 'root' | 'workstations' | 'local' | (string & {});

export interface SettingsUsagePanelProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  magpieAvailable?: boolean;
  pluginRegistry?: HostPluginRegistry;
  settingsOpen?: boolean;
  subView: UsageSubView;
  onNavigate: (view: UsageSubView) => void;
  onOpenPlatformLogin?: () => void;
  onOpenMagpieConfig?: () => void;
  onOpenPluginConfig?: (pluginId: string) => void;
}

interface LocalUsageMetricsSummary {
  totalTokens: number;
  runCount: number;
  reportedRunCount: number;
  hasUnreportedRuns: boolean;
  hasUnpricedRuns: boolean;
  totalCostUsd: number | null;
}

function formatLocalTokensMetric(metrics: LocalUsageMetricsSummary | undefined, isEn: boolean): string {
  if (!metrics || metrics.runCount <= 0) return '--';
  if (metrics.totalTokens > 0) {
    return `${formatCompactTokens(metrics.totalTokens)}${metrics.hasUnreportedRuns ? (isEn ? ' (partial)' : '（部分）') : ''}`;
  }
  if (metrics.reportedRunCount === 0 && metrics.hasUnreportedRuns) {
    return isEn ? 'Unavailable' : '未提供';
  }
  return '--';
}

function formatLocalCostMetric(metrics: LocalUsageMetricsSummary | undefined, isEn: boolean): string {
  if (!metrics || metrics.runCount <= 0) return '--';
  if (metrics.totalCostUsd !== null) {
    return `${formatOptionalUsd(metrics.totalCostUsd)}${metrics.hasUnpricedRuns ? (isEn ? ' (partial)' : '（部分）') : ''}`;
  }
  if (metrics.reportedRunCount === 0 && metrics.hasUnreportedRuns) {
    return isEn ? 'Unavailable' : '未提供';
  }
  return '--';
}

export function SettingsUsagePanel({
  store,
  agentHub,
  magpiePlugin,
  magpieAvailable,
  pluginRegistry,
  settingsOpen = true,
  subView,
  onNavigate,
  onOpenPlatformLogin,
  onOpenMagpieConfig,
  onOpenPluginConfig,
}: SettingsUsagePanelProps) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';
  const localUsage = useLocalUsageAggregate();
  const activeSessionRunUsage = useSessionRunUsage(store.activeSession?.sessionId);
  const { containerRef, captureOpener } = useSettingsSubViewFocus({
    subView,
    rootView: 'root',
    settingsOpen,
  });
  const registry = useResolvedHostPluginRegistry({
    pluginRegistry,
    connectionMode: store.connectionMode,
    store,
    magpiePlugin,
    magpieAvailable,
    messages: m,
  });
  const usagePlugins = registry.resolveSlots('usage', { includeDisabled: true });

  const runners = agentHub?.runners ?? [];
  const onlineRunners = runners.filter((r) => r.online).length;
  const remoteSessionsCount = agentHub?.sessions.length ?? 0;
  const localSessions = store.sessions.filter((s) => !s.archived);
  const localEntriesCount = localSessions.reduce((acc, s) => acc + knownSessionEntryCount(s), 0);
  const agentHubConnected = Boolean(agentHub?.configured && store.settings.hasAgentHubAuth);
  const hasRemoteSnapshot = Boolean(
    agentHub &&
    (agentHub.lastSyncedAt !== null || agentHub.fromCache || runners.length > 0 || remoteSessionsCount > 0),
  );
  const remoteCountsKnown = agentHubConnected && hasRemoteSnapshot;

  if (subView === 'workstations') {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        {!agentHubConnected ? (
          <SettingsSection title={isEn ? 'Platform Account Required' : '需要先登录统一平台账号'}>
            <div className="settings-inline-pad settings-inline-form">
              <p className="muted-text" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
                {isEn
                  ? 'Sign in with your AgentHub account to inspect real token, cost, cache hit-rate, and workstation capability metrics across all online PCs.'
                  : '登录 AgentHub 统一账号后，即可查看名下全部在线工作站的真实 Token、预估费用、缓存命中率与 MCP/Skills 能力统计。'}
              </p>
              {onOpenPlatformLogin ? (
                <div className="settings-inline-actions" style={{ justifyContent: 'flex-start' }}>
                  <button type="button" className="btn btn-compact btn-primary" onClick={onOpenPlatformLogin}>
                    {isEn ? 'Sign In Now' : '前往账号登录'}
                  </button>
                </div>
              ) : null}
            </div>
          </SettingsSection>
        ) : (
          <SettingsSection title={isEn ? 'Multi-Workstation Analytics' : '多机工作站真实用量'}>
            <div className="settings-inline-pad">
              <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} />}>
                <AgentHubInsightsPanel key={agentHub?.endpointKey ?? 'none'} endpointKey={agentHub?.endpointKey} runners={runners} verifiedLocalRunnerId={agentHub?.verifiedLocalRunnerId} onToast={store.pushToast} />
              </Suspense>
            </div>
          </SettingsSection>
        )}
      </div>
    );
  }

  const activeUsagePlugin =
    subView !== 'root' && subView !== 'local'
      ? usagePlugins.find((plugin) => plugin.id === subView)
      : undefined;

  if (activeUsagePlugin?.usage) {
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        {activeUsagePlugin.usage.render({
          isEn,
          onOpenPluginConfig: (pluginId) => {
            if (onOpenPluginConfig) {
              onOpenPluginConfig(pluginId);
            } else if (pluginId === 'magpie') {
              onOpenMagpieConfig?.();
            }
          },
        })}
      </div>
    );
  }

  if (subView === 'local') {
    const archivedCount = store.sessions.filter((s) => s.archived).length;
    const totalCheckpoints = store.checkpoints.length;
    const activeSessionCumulative = activeSessionRunUsage?.sessionUsage;
    const activeReportedRunCount = getSessionReportedRunCount(store.activeSession?.sessionId);
    const activeSessionMetrics: LocalUsageMetricsSummary | undefined = activeSessionCumulative
      ? {
          totalTokens: activeSessionCumulative.inputTokens + activeSessionCumulative.outputTokens,
          runCount: activeSessionCumulative.runCount,
          reportedRunCount: activeReportedRunCount,
          hasUnreportedRuns: activeReportedRunCount < activeSessionCumulative.runCount,
          hasUnpricedRuns: activeSessionCumulative.hasUnpricedRuns,
          totalCostUsd: activeSessionCumulative.totalCostUsd,
        }
      : undefined;
    const activeTokensValue = formatLocalTokensMetric(activeSessionMetrics, isEn);
    const activeCostValue = formatLocalCostMetric(activeSessionMetrics, isEn);
    const workspaceTokensValue = formatLocalTokensMetric(localUsage, isEn);
    const workspaceCostValue = formatLocalCostMetric(localUsage, isEn);
    return (
      <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
        <SettingsSection title={isEn ? 'Local Workspace Summary' : '本机会话与上下文概览'}>
          <SettingsInfoRow title={isEn ? 'Active Local Sessions' : '活跃本机会话'} value={String(localSessions.length)} />
          <SettingsDivider />
          <SettingsInfoRow title={isEn ? 'Archived Sessions' : '已归档会话'} value={String(archivedCount)} />
          <SettingsDivider />
          <SettingsInfoRow title={isEn ? 'Timeline Entries' : '累计对话条目'} value={String(localEntriesCount)} />
          <SettingsDivider />
          <SettingsInfoRow title={isEn ? 'Saved Checkpoints' : '已保存检查点'} value={String(totalCheckpoints)} />
          <SettingsDivider />
          <SettingsInfoRow title={isEn ? 'Available Models' : '可用模型数'} value={String(store.models.length)} />
          <SettingsDivider />
          <SettingsInfoRow
            title={isEn ? 'Active Session Tokens (In-Memory)' : '当前会话 Token（内存统计）'}
            value={activeTokensValue}
          />
          <SettingsDivider />
          <SettingsInfoRow
            title={isEn ? 'Active Session Est. Spend (In-Memory)' : '当前会话预估费用（内存统计）'}
            value={activeCostValue}
          />
          <SettingsDivider />
          <SettingsInfoRow
            title={isEn ? 'Workspace Tokens (In-Memory)' : '工作区累计 Token（内存统计）'}
            value={workspaceTokensValue}
          />
          <SettingsDivider />
          <SettingsInfoRow
            title={isEn ? 'Workspace Est. Spend (In-Memory)' : '工作区预估费用（内存统计）'}
            value={workspaceCostValue}
          />
        </SettingsSection>
      </div>
    );
  }

  return (
    <div ref={containerRef} tabIndex={-1} className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Usage Overview' : '实时概览'}>
        <div className="settings-inline-pad">
          <div className="settings-usage-metrics">
            <div className="settings-usage-card">
              <span className="settings-usage-card-label">{isEn ? 'Online Workstations' : '在线工作站'}</span>
              <span className="settings-usage-card-val">{remoteCountsKnown ? `${onlineRunners} / ${runners.length}` : '--'}</span>
            </div>
            <div className="settings-usage-card">
              <span className="settings-usage-card-label">{isEn ? 'AgentHub Sessions' : '工作站会话'}</span>
              <span className="settings-usage-card-val">{remoteCountsKnown ? remoteSessionsCount : '--'}</span>
            </div>
            <div className="settings-usage-card">
              <span className="settings-usage-card-label">{isEn ? 'Local Sessions' : '本机会话'}</span>
              <span className="settings-usage-card-val">{localSessions.length}</span>
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title={isEn ? 'Detailed Usage Panels' : '分类统计看板'}>
        <SettingsNavRow
          icon={<IconBarChart size={15} />}
          title={isEn ? 'Multi-PC Workstation Usage' : '工作站 Token 与费用统计'}
          detail={isEn ? 'Token burn, estimated cost, heatmap, cache hit rate & MCP/Skills' : '查看各工作站 Token 消耗、预估费用、活跃热力图与能力快照'}
          value={
            agentHubConnected
              ? (remoteCountsKnown ? (isEn ? `${onlineRunners} online` : `${onlineRunners} 台在线`) : '--')
              : (isEn ? 'Sign In' : '待登录')
          }
          badgeTone={agentHubConnected ? 'ok' : 'muted'}
          onClick={() => {
            captureOpener();
            onNavigate('workstations');
          }}
        />
        {usagePlugins.map((plugin) => {
          const usageSlot = plugin.manifest.uiSlots?.find((s) => s.slot === 'usage');
          const title = isEn
            ? (plugin.usage?.titleEn ?? usageSlot?.labelEn ?? plugin.usage?.title ?? usageSlot?.label ?? plugin.manifest.name)
            : (plugin.usage?.title ?? usageSlot?.label ?? plugin.manifest.name);
          const detail = isEn
            ? (plugin.usage?.detailEn ?? usageSlot?.descriptionEn ?? plugin.usage?.detail ?? usageSlot?.description ?? plugin.manifest.description)
            : (plugin.usage?.detail ?? usageSlot?.description ?? plugin.manifest.description);
          const badge = plugin.usage?.badge
            ? plugin.usage.badge(isEn)
            : {
                value: plugin.manifest.enabled ? (isEn ? 'Enabled' : '已启用') : (isEn ? 'Off' : '未启用'),
                tone: (plugin.manifest.enabled ? 'ok' : 'muted') as 'ok' | 'muted',
              };
          return (
            <div key={plugin.id}>
              <SettingsDivider />
              <SettingsNavRow
                icon={plugin.icon ?? <IconPlugins size={15} />}
                title={title}
                detail={detail}
                value={badge.value}
                badgeTone={badge.tone}
                onClick={() => {
                  if (!plugin.manifest.enabled) {
                    if (onOpenPluginConfig) return onOpenPluginConfig(plugin.id);
                    if (plugin.id === 'magpie' && onOpenMagpieConfig) return onOpenMagpieConfig();
                  }
                  captureOpener();
                  onNavigate(plugin.id);
                }}
              />
            </div>
          );
        })}
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconChat size={15} />}
          title={isEn ? 'Local Osmat Activity' : '本机 Osmat 会话统计'}
          detail={isEn ? 'Local conversations, timeline entries, checkpoints & models' : '查看本机对话数量、历史条目、检查点与已配置模型'}
          value={isEn ? `${localSessions.length} chats` : `${localSessions.length} 个会话`}
          onClick={() => {
            captureOpener();
            onNavigate('local');
          }}
        />
        <SettingsDivider />
        <SettingsInfoRow
          title={isEn ? 'Unified Account Source' : '统计数据源'}
          value={
            agentHubConnected
              ? formatHostSummary(store.settings.agentHubBaseUrl) || 'AgentHub'
              : (isEn ? 'Local Only' : '仅本机')
          }
        />
      </SettingsSection>
    </div>
  );
}
