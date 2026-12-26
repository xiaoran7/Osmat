/**
 * Osmat — Shared Stateless Cloud MCP Server List for Magpie Stage & Telemetry Sheet (`MagpieMcpServerList.tsx`).
 * Author: Tanner
 */
import type { MagpieDashboardSnapshot } from '@osmat/protocol';
import { useI18n } from '../i18n/messages';
import { pickMagpieUnavailableMessage, type MagpieSectionAvailability } from '../lib/magpieStageHelpers';
import { IconCheck } from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

export interface MagpieMcpServerListProps {
  variant: 'stage' | 'sheet';
  availability: MagpieSectionAvailability;
  enabled: boolean;
  mcpServers: NonNullable<MagpieDashboardSnapshot['mcpServers']>;
  enabledMcpServers: readonly string[];
  testingServer: string | null;
  mcpTestOutput: string | null;
  savingConfig: boolean;
  onTestServer: (serverName: string) => void | Promise<void>;
  onToggleServer: (serverName: string) => void | Promise<void>;
}

export function MagpieMcpServerList({
  variant,
  availability,
  enabled,
  mcpServers,
  enabledMcpServers,
  testingServer,
  mcpTestOutput,
  savingConfig,
  onTestServer,
  onToggleServer,
}: MagpieMcpServerListProps) {
  const { m } = useI18n();
  const isStage = variant === 'stage';

  return (
    <>
      {availability !== 'ready' ? (
        <div className="mp-empty">
          {pickMagpieUnavailableMessage(availability, enabled, {
            disabled: m.mpEnableInSettingsHint,
            unconfigured: m.mpUnconfiguredGatewayHint,
            loading: m.mpLoadingSection,
            degraded: m.mpMcpDegraded,
            unsynced: m.mpMcpUnavailable,
          })}
        </div>
      ) : mcpServers.length === 0 ? (
        <div className="mp-empty">{m.mpNoMcpServers}</div>
      ) : (
        <div className="mp-ledger-list">
          {mcpServers.map((srv) => {
            const serverEnabled = enabledMcpServers.includes(srv.name);
            const isTesting = testingServer === srv.name;
            return (
              <div key={srv.name} className="mp-mcp-row">
                {isStage ? (
                  <div className="mp-ledger-main">
                    <strong>{srv.name}</strong>
                    <span className="mp-muted mono">{srv.description || srv.endpoint}</span>
                  </div>
                ) : (
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <strong className="mono" style={{ fontSize: 13 }}>{srv.name}</strong>
                      {serverEnabled ? <span className="pill pill-ok"><IconCheck size={10} /> {m.mpEnabledBadge}</span> : null}
                    </div>
                    <div className="muted-text" style={{ fontSize: 12 }}>
                      {srv.description || srv.endpoint}
                    </div>
                  </div>
                )}
                <div
                  className={isStage ? 'mp-mcp-actions' : undefined}
                  style={isStage ? undefined : { display: 'inline-flex', gap: 6, flexShrink: 0 }}
                >
                  {serverEnabled ? (
                    <button
                      type="button"
                      className="btn btn-compact btn-subtle"
                      disabled={isTesting}
                      onClick={() => void onTestServer(srv.name)}
                    >
                      {isStage
                        ? (isTesting ? m.mpProbing : m.mpListToolsBtn)
                        : <span>{isTesting ? m.mpTestingShort : m.mpTestBtn}</span>}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`btn btn-compact ${
                      isStage
                        ? (serverEnabled ? 'btn-primary' : 'btn-subtle')
                        : (serverEnabled ? 'btn-subtle' : 'btn-primary')
                    }`}
                    disabled={savingConfig}
                    onClick={() => void onToggleServer(srv.name)}
                  >
                    {isStage ? (
                      serverEnabled
                        ? <><IconCheck size={12} /><span>{m.mpEnabledBadge}</span></>
                        : <span>{m.mpEnableBtn}</span>
                    ) : (
                      <span>{serverEnabled ? m.mpDisableBtn : m.mpEnableBtn}</span>
                    )}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      {mcpTestOutput ? (
        <ScrollableCodeRegion
          className={isStage ? 'mp-mcp-output mono' : 'ah-code-pre mono'}
          aria-label={m.mpMcpTestOutputAria}
        >
          {mcpTestOutput}
        </ScrollableCodeRegion>
      ) : null}
    </>
  );
}
