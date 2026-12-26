/**
 * Osmat v2.6.4 — Multi-Level Usage Statistics & Insights Panel inside Settings (`SettingsUsagePanel.tsx`).
 * Consolidates multi-PC AgentHub usage analytics, Magpie quota ledger, and local Osmat session stats
 * so usage telemetry lives cleanly in Settings rather than cluttering the sidebar or a standalone lobby.
 * Author: Tanner
 */
import { Suspense, lazy } from 'react';
import '../i18n/registerMagpieMessages';
import { useI18n } from '../i18n/messages';
import { knownSessionEntryCount } from '../state/productSessionTree';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import type { MagpiePluginStore } from '../state/useMagpiePluginStore';
import type { OsmatProductStore } from '../types/product';
import { IconBarChart, IconChat, IconSpark } from './Icons';
import { SettingsDivider, SettingsInfoRow, SettingsNavRow, SettingsSection } from './Primitives';
import { formatHostSummary } from './SettingsConnectionPanel';

const AgentHubInsightsPanel = lazy(() =>
  import('./AgentHubInsightsPanel').then((m) => ({ default: m.AgentHubInsightsPanel })),
);

const MagpieTelemetrySheet = lazy(() =>
  import('./MagpieTelemetrySheet').then((m) => ({ default: m.MagpieTelemetrySheet })),
);

export type UsageSubView = 'root' | 'workstations' | 'magpie' | 'local';

export interface SettingsUsagePanelProps {
  store: OsmatProductStore;
  agentHub?: AgentHubGlobalStore;
  magpiePlugin?: MagpiePluginStore;
  subView: UsageSubView;
  onNavigate: (view: UsageSubView) => void;
  onOpenPlatformLogin?: () => void;
  onOpenMagpieConfig?: () => void;
}

function getMagpieRowBadge(
  magpiePlugin: MagpiePluginStore,
  isEn: boolean,
  m: ReturnType<typeof useI18n>['m'],
): { value: string; badgeTone: 'ok' | 'warn' | 'muted' } {
  const { config, dashboard, statusline, dashboardError, statuslineError } = magpiePlugin;
  if (!config.enabled) {
    return { value: isEn ? 'Off' : '未启用', badgeTone: 'muted' };
  }
  if (!config.effectiveBaseUrl) {
    return { value: isEn ? 'Unconfigured' : '未配置', badgeTone: 'warn' };
  }
  const hasHealthySnapshot = Boolean(dashboard?.ok || statusline?.ok);
  const hasError = Boolean(
    dashboardError ||
    statuslineError ||
    (dashboard && !dashboard.ok) ||
    (statusline && !statusline.ok),
  );
  if (hasError) {
    return {
      value: hasHealthySnapshot ? m.mpStaleData : m.mpSyncFailed,
      badgeTone: 'warn',
    };
  }
  if (hasHealthySnapshot) {
    return { value: isEn ? 'Connected' : '已接入', badgeTone: 'ok' };
  }
  return { value: isEn ? 'Pending' : '待同步', badgeTone: 'muted' };
}

export function SettingsUsagePanel({
  store,
  agentHub,
  magpiePlugin,
  subView,
  onNavigate,
  onOpenPlatformLogin,
  onOpenMagpieConfig,
}: SettingsUsagePanelProps) {
  const { locale, m } = useI18n();
  const isEn = locale === 'en';

  const runners = agentHub?.runners ?? [];
  const onlineRunners = runners.filter((r) => r.online).length;
  const remoteSessionsCount = agentHub?.sessions.length ?? 0;
  const localSessions = store.sessions.filter((s) => !s.archived);
  const localEntriesCount = localSessions.reduce((acc, s) => acc + knownSessionEntryCount(s), 0);
  const agentHubConnected = Boolean(agentHub?.configured && store.settings.hasAgentHubAuth);

  if (subView === 'workstations') {
    return (
      <div className="settings-pane-stack">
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
                <AgentHubInsightsPanel key={agentHub?.endpointKey ?? 'none'} runners={runners} onToast={store.pushToast} />
              </Suspense>
            </div>
          </SettingsSection>
        )}
      </div>
    );
  }

  if (subView === 'magpie' && magpiePlugin) {
    return (
      <div className="settings-pane-stack">
        {!magpiePlugin.config.enabled ? (
          <SettingsSection title={isEn ? 'Magpie Plugin Disabled' : 'Magpie 插件未启用'}>
            <div className="settings-inline-pad settings-inline-form">
              <p className="muted-text" style={{ margin: 0, fontSize: 13, lineHeight: 1.55 }}>
                {m.mpEnableInSettingsHint}
              </p>
              {onOpenMagpieConfig ? (
                <div className="settings-inline-actions" style={{ justifyContent: 'flex-start' }}>
                  <button type="button" className="btn btn-compact btn-primary" onClick={onOpenMagpieConfig}>
                    {isEn ? 'Configure Magpie' : '前往配置 Magpie'}
                  </button>
                </div>
              ) : null}
            </div>
          </SettingsSection>
        ) : (
          <SettingsSection title={isEn ? 'Magpie Cloud Telemetry' : 'Magpie 云端只读遥测'}>
            <div className="settings-inline-pad">
              <Suspense fallback={<div className="osmat-skeleton-card" style={{ height: 220 }} />}>
                <MagpieTelemetrySheet
                  inline
                  magpiePlugin={magpiePlugin}
                  onOpenSettings={() => onOpenMagpieConfig?.()}
                />
              </Suspense>
            </div>
          </SettingsSection>
        )}
      </div>
    );
  }

  if (subView === 'local') {
    const archivedCount = store.sessions.filter((s) => s.archived).length;
    const totalCheckpoints = store.checkpoints.length;
    return (
      <div className="settings-pane-stack">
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
        </SettingsSection>
      </div>
    );
  }

  return (
    <div className="settings-pane-stack">
      <SettingsSection title={isEn ? 'Usage Overview' : '实时概览'}>
        <div className="settings-inline-pad">
          <div className="settings-usage-metrics">
            <div className="settings-usage-card">
              <span className="settings-usage-card-label">{isEn ? 'Online Workstations' : '在线工作站'}</span>
              <span className="settings-usage-card-val">{onlineRunners} / {runners.length}</span>
            </div>
            <div className="settings-usage-card">
              <span className="settings-usage-card-label">{isEn ? 'AgentHub Sessions' : '工作站会话'}</span>
              <span className="settings-usage-card-val">{remoteSessionsCount}</span>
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
          value={agentHubConnected ? (isEn ? `${onlineRunners} online` : `${onlineRunners} 台在线`) : (isEn ? 'Sign In' : '待登录')}
          badgeTone={agentHubConnected ? 'ok' : 'muted'}
          onClick={() => onNavigate('workstations')}
        />
        {magpiePlugin ? (() => {
          const magpieBadge = getMagpieRowBadge(magpiePlugin, isEn, m);
          return (
            <>
              <SettingsDivider />
              <SettingsNavRow
                icon={<IconSpark size={15} />}
                title={isEn ? 'Magpie Quotas & Ledger' : 'Magpie 配额与用量账本'}
                detail={isEn ? 'Upstream gateway remaining quota, route latency & daily ledger' : '查看 Magpie 云端网关配额余量、通道健康与每日调用账本'}
                value={magpieBadge.value}
                badgeTone={magpieBadge.badgeTone}
                onClick={() => onNavigate('magpie')}
              />
            </>
          );
        })() : null}
        <SettingsDivider />
        <SettingsNavRow
          icon={<IconChat size={15} />}
          title={isEn ? 'Local Osmat Activity' : '本机 Osmat 会话统计'}
          detail={isEn ? 'Local conversations, timeline entries, checkpoints & models' : '查看本机对话数量、历史条目、检查点与已配置模型'}
          value={isEn ? `${localSessions.length} chats` : `${localSessions.length} 个会话`}
          onClick={() => onNavigate('local')}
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
