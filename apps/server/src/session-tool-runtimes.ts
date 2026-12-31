/**
 * Per-session extra tool runtime composition (`session-tool-runtimes.ts`).
 * Extracted from `routes-product-runtime.ts` to keep route handlers cohesive and <= 800 lines.
 * Author: Tanner
 */
import { buildBgProcessToolsRuntime, formatBgProcessScopeKey } from './bg-process-manager.js';
import { buildCrossDeviceAgentToolsRuntime } from './cross-device-bridge.js';
import { buildDovetAgentToolsRuntime, type ExtraToolRuntime } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import { buildBoardToolsRuntime } from './routes-board.js';
import type { CollabToolRestriction, PrepareRunWorkspaceResult } from './routes-collab.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { buildScheduleToolsRuntime } from './routes-schedules.js';
import { buildTeamToolsRuntime } from './routes-teams.js';

export function sessionToolRuntimes(
  options: OsmatProductRouteOptions,
  workspaceRoot: string,
  sessionId: string,
  signal?: AbortSignal,
  lease?: PrepareRunWorkspaceResult,
): Array<ExtraToolRuntime | null> {
  const { fetchImpl, dovetPluginStore, productStore, crossDeviceBridge } = options;
  const session = productStore.getSessionRunSettings(sessionId);
  const collabRestriction: CollabToolRestriction | undefined = lease?.restricted
    ? { mode: lease.mode, ...(lease.slotId ? { slotId: lease.slotId } : {}) }
    : undefined;
  const automationDefaults = {
    ...(session?.modelId ? { modelId: session.modelId } : {}),
    workspacePath: workspaceRoot,
    ...(collabRestriction ? { collabRestriction } : {}),
  };

  return [
    buildLocalMcpToolsRuntime({
      osmatHomeDir: productStore.osmatHome?.rootDir ?? productStore.dataDir,
      workspaceRoot,
      fetchImpl,
      signal,
    }),
    buildBgProcessToolsRuntime({
      workspaceRoot,
      sessionId,
      scopeKey: formatBgProcessScopeKey(lease),
      shellError: lease?.shellError,
      readonly: lease?.mode === 'readonly',
    }),
    buildDovetAgentToolsRuntime({
      dovetPluginStore,
      workspaceRoot,
      sessionId,
      dataDir: productStore.dataDir,
      fetchImpl,
      workspace: lease?.workspace,
    }),
    buildCrossDeviceAgentToolsRuntime(crossDeviceBridge),
    buildScheduleToolsRuntime(options.schedules, sessionId, {
      ...automationDefaults,
      ...(options.bots?.forSession(sessionId) ? { target: 'session' as const } : {}),
    }),
    buildTeamToolsRuntime(options.teams, sessionId, {
      workspacePath: workspaceRoot,
      ...(collabRestriction ? { collabRestriction } : {}),
    }),
    buildBoardToolsRuntime(options.board, automationDefaults),
  ];
}
