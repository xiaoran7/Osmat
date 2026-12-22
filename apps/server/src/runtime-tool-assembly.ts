/**
 * Shared server runtime tool assembly (`runtime-tool-assembly.ts`).
 * Single source of truth for composing extra tool runtimes (`magpie_mcp`, `local_mcp`,
 * `bg_process`, `dovet_*`, `crossDeviceRuntime`) and computing the active/deferred/registered
 * tool inventory via `initializeLoopToolSurface` for both `POST /v1/prompt/compile`
 * and `POST /v1/runs/stream`.
 * Author: Tanner
 */
import type { HarnessDecision, SessionTreeEntry, WireToolSchema } from '@osmat/protocol';
import { initializeLoopToolSurface } from '@osmat/harness';
import { MagpieCloudClient } from '@osmat/plugins';
import { buildBgProcessToolsRuntime } from './bg-process-manager.js';
import { buildCrossDeviceAgentToolsRuntime } from './cross-device-bridge.js';
import { buildDovetAgentToolsRuntime, composeExtraToolRuntimes, type ExtraToolExecutor, type ExtraToolRuntime } from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import type { OsmatProductRouteOptions } from './routes-product.js';
import { hasSameUrlOrigin } from './routes-v2.js';

export interface AssembleRuntimeExtraToolsParams {
  options: OsmatProductRouteOptions;
  workspaceRoot: string;
  sessionId: string;
  endpointBase?: string;
  signal?: AbortSignal;
}

export interface AssembledRuntimeExtraTools {
  extraTools?: WireToolSchema[];
  extraToolExecutor?: ExtraToolExecutor;
  magpieExtraHeaders?: Record<string, string>;
}

export function assembleRuntimeExtraTools(params: AssembleRuntimeExtraToolsParams): AssembledRuntimeExtraTools {
  const { options, workspaceRoot, sessionId, endpointBase, signal } = params;
  let magpieExtraHeaders: Record<string, string> | undefined;
  let magpieRuntime: ExtraToolRuntime | null = null;

  if (options.magpiePluginStore?.getRawConfig().enabled) {
    const rawMp = options.magpiePluginStore.getRawConfig();
    const effMp = options.magpiePluginStore.resolveEffectiveConnection();
    if (endpointBase && effMp.baseUrl && hasSameUrlOrigin(endpointBase, effMp.baseUrl)) {
      const hdrs: Record<string, string> = {};
      if (effMp.pinnedAccount) hdrs['X-Magpie-Account'] = effMp.pinnedAccount;
      if (endpointBase.toLowerCase().startsWith('https://') && effMp.cfClientId && effMp.cfClientSecret) {
        hdrs['CF-Access-Client-Id'] = effMp.cfClientId;
        hdrs['CF-Access-Client-Secret'] = effMp.cfClientSecret;
      }
      if (Object.keys(hdrs).length > 0) magpieExtraHeaders = hdrs;
    }
    if (effMp.baseUrl && rawMp.enabledMcpServers.length > 0) {
      const allowedServers = rawMp.enabledMcpServers;
      const tools: WireToolSchema[] = [
        {
          name: 'magpie_mcp',
          description: `Invoke an enabled read-only Magpie cloud MCP server (${allowedServers.join(', ')}). Pass action="list_tools" to inspect tools on a server, or action="call_tool" with tool and arguments.`,
          inputSchema: {
            type: 'object',
            properties: {
              server: { type: 'string', enum: allowedServers, description: 'Enabled Magpie cloud MCP server name.' },
              action: { type: 'string', enum: ['list_tools', 'call_tool'], description: 'list_tools or call_tool (default call_tool).' },
              tool: { type: 'string', description: 'MCP tool name when action=call_tool.' },
              arguments: { type: 'object', description: 'JSON object arguments for the MCP tool.' },
            },
            required: ['server'],
          },
        },
      ];
      const execute: ExtraToolExecutor = async (call) => {
        if (call.name !== 'magpie_mcp') return null;
        const server = typeof call.input.server === 'string' ? call.input.server.trim() : '';
        if (!allowedServers.includes(server)) {
          return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: `MCP server "${server}" is not enabled in Magpie plugin settings.` }) };
        }
        try {
          const mpClient = new MagpieCloudClient({
            baseUrl: effMp.baseUrl,
            apiKey: effMp.apiKey,
            cfClientId: effMp.cfClientId,
            cfClientSecret: effMp.cfClientSecret,
            fetchImpl: createProxyAwareServerFetch(options.fetchImpl),
          });
          const action = typeof call.input.action === 'string' ? call.input.action : 'call_tool';
          if (action === 'list_tools') {
            const listed = await mpClient.listMcpTools(server);
            return { ok: listed.ok, isError: !listed.ok, content: JSON.stringify(listed).slice(0, 12_000) };
          }
          const tool = typeof call.input.tool === 'string' ? call.input.tool.trim() : '';
          if (!tool) {
            return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: 'tool name is required for action=call_tool' }) };
          }
          const args = call.input.arguments && typeof call.input.arguments === 'object' && !Array.isArray(call.input.arguments)
            ? (call.input.arguments as Record<string, unknown>)
            : {};
          const out = await mpClient.callMcpTool(server, tool, args);
          return { ok: out.ok, isError: !out.ok, content: (out.ok ? out.contentText : JSON.stringify(out)).slice(0, 16_000) };
        } catch (err) {
          return { ok: false, isError: true, content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) };
        }
      };
      magpieRuntime = { tools, execute };
    }
  }

  const dovetToolRuntime = buildDovetAgentToolsRuntime({
    dovetPluginStore: options.dovetPluginStore,
    workspaceRoot,
    sessionId,
    dataDir: options.productStore.dataDir,
    fetchImpl: options.fetchImpl,
  });
  const crossDeviceRuntime = buildCrossDeviceAgentToolsRuntime(options.crossDeviceBridge);
  const localMcpRuntime = buildLocalMcpToolsRuntime({
    fetchImpl: options.fetchImpl,
    signal,
  });
  const bgProcessRuntime = buildBgProcessToolsRuntime({
    workspaceRoot,
  });

  const composed = composeExtraToolRuntimes([
    magpieRuntime,
    localMcpRuntime,
    bgProcessRuntime,
    dovetToolRuntime,
    crossDeviceRuntime,
  ]);

  return {
    ...(composed.extraTools ? { extraTools: composed.extraTools } : {}),
    ...(composed.extraToolExecutor ? { extraToolExecutor: composed.extraToolExecutor } : {}),
    ...(magpieExtraHeaders ? { magpieExtraHeaders } : {}),
  };
}

export interface AssembleRuntimeToolInventoryParams extends AssembleRuntimeExtraToolsParams {
  decision: HarnessDecision;
  surface: 'desktop' | 'android';
  adbConnected: boolean;
  tieredTools?: boolean;
  priorEntries?: SessionTreeEntry[];
  activeLeafId?: string | null;
}

export interface AssembledRuntimeToolInventory extends AssembledRuntimeExtraTools {
  activeTools: WireToolSchema[];
  deferredTools: WireToolSchema[];
  registeredTools: WireToolSchema[];
  activeToolNames: string[];
  deferredToolNames: string[];
}

export function assembleRuntimeToolInventory(params: AssembleRuntimeToolInventoryParams): AssembledRuntimeToolInventory {
  const extras = assembleRuntimeExtraTools(params);
  const { activeTools, deferredToolPool, toolSchemaMap } = initializeLoopToolSurface({
    options: {
      tieredTools: params.tieredTools,
      extraTools: extras.extraTools,
      extraToolExecutor: extras.extraToolExecutor,
      priorEntries: params.priorEntries,
      activeLeafId: params.activeLeafId,
    },
    decision: params.decision,
    surface: params.surface,
    adbConnected: params.adbConnected,
    subagentDepth: 0,
    readonlySubagent: false,
  });
  const deferredTools = deferredToolPool.filter((tool) => !toolSchemaMap.has(tool.name));
  const registeredTools = [...activeTools, ...deferredTools];
  return {
    ...extras,
    activeTools,
    deferredTools,
    registeredTools,
    activeToolNames: activeTools.map((tool) => tool.name),
    deferredToolNames: deferredTools.map((tool) => tool.name),
  };
}
