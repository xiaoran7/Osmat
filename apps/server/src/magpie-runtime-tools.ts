/**
 * Runtime tool factory for the `magpie_mcp` agent tool (`magpie-runtime-tools.ts`).
 * - Re-reads live `MagpiePluginStore` config and effective connection on every invocation so mid-run
 *   plugin disable, MCP server removal, or credential revocation takes effect immediately with zero outbound fetch.
 * Author: Tanner
 */
import { MagpieCloudClient, MagpieCloudError } from '@osmat/plugins';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { hasSameUrlOrigin } from './http-security.js';
import { magpieToolSchema, type MagpiePluginStore } from './magpie-plugin-store.js';
import { createProxyAwareServerFetch } from './outbound-http.js';

function makeToolError(code: string, error: string): { ok: false; isError: true; content: string } {
  return {
    ok: false,
    isError: true,
    content: JSON.stringify({ ok: false, code, error }),
  };
}

export function createMagpieMcpToolRuntime(
  magpiePluginStore: MagpiePluginStore | undefined,
  fetchImpl?: typeof fetch,
): ExtraToolRuntime | null {
  if (!magpiePluginStore?.getRawConfig().enabled) return null;
  const initialRaw = magpiePluginStore.getRawConfig();
  const initialEff = magpiePluginStore.resolveEffectiveConnection();
  if (!initialEff.originBound || !initialEff.baseUrl || initialRaw.enabledMcpServers.length === 0) return null;

  const checkLiveState = (
    server: string,
    signal?: AbortSignal,
    expectedOriginUrl?: string,
  ):
    | { ok: true; effMp: ReturnType<MagpiePluginStore['resolveEffectiveConnection']> }
    | { ok: false; response: { ok: false; isError: true; content: string } } => {
    if (signal?.aborted) {
      return { ok: false, response: makeToolError('MAGPIE_REQUEST_ABORTED', 'Magpie MCP request aborted.') };
    }
    const rawMp = magpiePluginStore.getRawConfig();
    if (!rawMp.enabled) {
      return { ok: false, response: makeToolError('MAGPIE_PLUGIN_DISABLED', 'Magpie plugin is disabled.') };
    }
    if (!rawMp.enabledMcpServers.includes(server)) {
      return {
        ok: false,
        response: makeToolError(
          'MAGPIE_MCP_SERVER_NOT_ENABLED',
          `MCP server "${server}" is not enabled in Magpie plugin settings.`,
        ),
      };
    }
    const effMp = magpiePluginStore.resolveEffectiveConnection();
    if (!effMp.originBound || !effMp.baseUrl) {
      return { ok: false, response: makeToolError('MAGPIE_NOT_CONFIGURED', 'Magpie Gateway URL is not configured.') };
    }
    if (expectedOriginUrl && !hasSameUrlOrigin(effMp.baseUrl, expectedOriginUrl)) {
      return {
        ok: false,
        response: makeToolError('MAGPIE_ORIGIN_CHANGED', 'Magpie Gateway origin changed while request was in flight.'),
      };
    }
    return { ok: true, effMp };
  };

  return {
    runtimeId: 'magpie_mcp',
    tools: [magpieToolSchema(initialRaw.enabledMcpServers)],
    execute: async (call, options) => {
      if (call.name !== 'magpie_mcp') return null;
      const server = typeof call.input.server === 'string' ? call.input.server.trim() : '';
      const preCheck = checkLiveState(server, options?.signal);
      if (!preCheck.ok) return preCheck.response;
      const { effMp } = preCheck;
      try {
        const mpClient = new MagpieCloudClient({
          baseUrl: effMp.baseUrl,
          apiKey: effMp.apiKey,
          cfClientId: effMp.cfClientId,
          cfClientSecret: effMp.cfClientSecret,
          fetchImpl: createProxyAwareServerFetch(fetchImpl),
        });
        const action = typeof call.input.action === 'string' ? call.input.action : 'call_tool';
        if (action === 'list_tools') {
          const listed = await mpClient.listMcpTools(server, options?.signal);
          const postCheck = checkLiveState(server, options?.signal, effMp.baseUrl);
          if (!postCheck.ok) return postCheck.response;
          return { ok: listed.ok, isError: !listed.ok, content: JSON.stringify(listed).slice(0, 12_000) };
        }
        const tool = typeof call.input.tool === 'string' ? call.input.tool.trim() : '';
        if (!tool) {
          return {
            ok: false,
            isError: true,
            content: JSON.stringify({ ok: false, error: 'tool name is required for action=call_tool' }),
          };
        }
        const args =
          call.input.arguments && typeof call.input.arguments === 'object' && !Array.isArray(call.input.arguments)
            ? (call.input.arguments as Record<string, unknown>)
            : {};
        const out = await mpClient.callMcpTool(server, tool, args, options?.signal);
        const postCheck = checkLiveState(server, options?.signal, effMp.baseUrl);
        if (!postCheck.ok) return postCheck.response;
        return {
          ok: out.ok,
          isError: !out.ok,
          content: (out.ok ? out.contentText : JSON.stringify(out)).slice(0, 16_000),
        };
      } catch (err) {
        if ((err instanceof MagpieCloudError && err.errorCode === 'MAGPIE_REQUEST_ABORTED') || options?.signal?.aborted) {
          return makeToolError('MAGPIE_REQUEST_ABORTED', err instanceof Error ? err.message : 'Magpie MCP request aborted.');
        }
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        };
      }
    },
  };
}
