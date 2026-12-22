/**
 * Shared Server Extra-Tools Descriptor Builder & Side-Effect-Free Prompt Preview (`prompt-preview.ts`).
 * - Composes `magpie_mcp`, local MCP, `bg_process`, `dovet`, and `crossDevice` tool runtimes from a single source
 *   so `/v1/prompt/compile` and `/v1/runs/stream` always resolve identical tool surfaces.
 * - Keeps `/v1/prompt/compile` strictly side-effect-free on the live `SessionPromptCache`, peeking active
 *   live entries and isolating cold preview-only session freezes in a separate preview cache.
 * Author: Tanner
 */
import type { CompiledSystemPrompt, PromptCachePort, WireToolSchema } from '@osmat/protocol';
import {
  SessionPromptCache,
  compileThreeTierSystemPrompt,
  computePromptConfigurationHash,
  peekSessionPromptCache,
  type CompileSystemPromptParams,
} from '@osmat/harness';
import { MagpieCloudClient } from '@osmat/plugins';
import { buildBgProcessToolsRuntime } from './bg-process-manager.js';
import { buildCrossDeviceAgentToolsRuntime } from './cross-device-bridge.js';
import {
  buildDovetAgentToolsRuntime,
  composeExtraToolRuntimes,
  type ExtraToolExecutor,
  type ExtraToolRuntime,
} from './dovet-agent-tools.js';
import { buildLocalMcpToolsRuntime } from './mcp-client.js';
import { createProxyAwareServerFetch } from './outbound-http.js';
import type { OsmatProductRouteOptions } from './routes-product.js';

const isolatedPreviewCaches = new WeakMap<PromptCachePort, SessionPromptCache>();

function getIsolatedPreviewCache(liveCache: PromptCachePort): SessionPromptCache {
  let previewCache = isolatedPreviewCaches.get(liveCache);
  if (!previewCache) {
    previewCache = new SessionPromptCache();
    isolatedPreviewCaches.set(liveCache, previewCache);
  }
  return previewCache;
}

function buildMagpieMcpToolRuntime(options: OsmatProductRouteOptions): ExtraToolRuntime | null {
  const store = options.magpiePluginStore;
  if (!store?.getRawConfig().enabled) return null;
  const rawMp = store.getRawConfig();
  const effMp = store.resolveEffectiveConnection();
  if (!effMp.baseUrl || rawMp.enabledMcpServers.length === 0) return null;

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
  return { tools, execute };
}

export function buildServerExtraToolRuntimes(params: {
  options: OsmatProductRouteOptions;
  workspaceRoot: string;
  sessionId: string;
  signal?: AbortSignal;
}): { extraTools?: WireToolSchema[]; extraToolExecutor?: ExtraToolExecutor } {
  const { options, workspaceRoot, sessionId, signal } = params;
  const magpieRuntime = buildMagpieMcpToolRuntime(options);
  const localMcpRuntime = buildLocalMcpToolsRuntime({
    fetchImpl: options.fetchImpl,
    signal,
  });
  const bgProcessRuntime = buildBgProcessToolsRuntime({
    workspaceRoot,
  });
  const dovetToolRuntime = buildDovetAgentToolsRuntime({
    dovetPluginStore: options.dovetPluginStore,
    workspaceRoot,
    sessionId,
    dataDir: options.productStore.dataDir,
    fetchImpl: options.fetchImpl,
  });
  const crossDeviceRuntime = buildCrossDeviceAgentToolsRuntime(options.crossDeviceBridge);

  return composeExtraToolRuntimes([
    magpieRuntime,
    localMcpRuntime,
    bgProcessRuntime,
    dovetToolRuntime,
    crossDeviceRuntime,
  ]);
}

export function resolvePreviewPrompt(params: {
  liveCache: PromptCachePort;
  sessionId?: string;
  compileParams: CompileSystemPromptParams;
  invalidate?: boolean;
}): { prompt: CompiledSystemPrompt; fromCache: boolean } {
  const { liveCache, sessionId, compileParams, invalidate } = params;
  if (!sessionId) {
    const configurationHash = computePromptConfigurationHash(compileParams);
    const prompt = compileThreeTierSystemPrompt(compileParams);
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Active live session: strictly read-only on `liveCache` (never write or invalidate).
  if (liveCache.has(sessionId)) {
    if (!invalidate) {
      const peeked = peekSessionPromptCache(liveCache, sessionId, compileParams);
      if (peeked.fromCache && peeked.prompt) {
        return { prompt: peeked.prompt, fromCache: true };
      }
      const prompt = compileThreeTierSystemPrompt({
        ...compileParams,
        previousStablePrefixHash: compileParams.previousStablePrefixHash ?? liveCache.getLastPrefixHash?.(sessionId),
      });
      prompt.configurationHash = peeked.configurationHash;
      return { prompt, fromCache: false };
    }
    const configurationHash = computePromptConfigurationHash(compileParams);
    const prompt = compileThreeTierSystemPrompt({
      ...compileParams,
      previousStablePrefixHash: compileParams.previousStablePrefixHash ?? liveCache.getLastPrefixHash?.(sessionId),
    });
    prompt.configurationHash = configurationHash;
    return { prompt, fromCache: false };
  }

  // Cold preview-only session (no live cache entry): preserve preview freeze/invalidation
  // in an isolated preview cache without ever writing to `liveCache`.
  const previewCache = getIsolatedPreviewCache(liveCache);
  if (invalidate) previewCache.invalidate(sessionId);
  const lastLivePrefixHash = liveCache.getLastPrefixHash?.(sessionId);
  return previewCache.getOrCompile(
    sessionId,
    lastLivePrefixHash && !compileParams.previousStablePrefixHash
      ? { ...compileParams, previousStablePrefixHash: lastLivePrefixHash }
      : compileParams,
  );
}
