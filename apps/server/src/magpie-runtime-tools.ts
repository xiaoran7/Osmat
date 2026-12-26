/**
 * Runtime tool factory for the `magpie_mcp` agent tool (`magpie-runtime-tools.ts`).
 * - Re-reads live `MagpiePluginStore` config and effective connection on every invocation so mid-run
 *   plugin disable, MCP server removal, or credential revocation takes effect immediately with zero outbound fetch.
 * Author: Tanner
 */
import { MagpieCloudClient } from '@osmat/plugins';
import type { ExtraToolRuntime } from './dovet-agent-tools.js';
import { magpieToolSchema, type MagpiePluginStore } from './magpie-plugin-store.js';
import { createProxyAwareServerFetch } from './outbound-http.js';

export function createMagpieMcpToolRuntime(
  magpiePluginStore: MagpiePluginStore | undefined,
  fetchImpl?: typeof fetch,
): ExtraToolRuntime | null {
  if (!magpiePluginStore?.getRawConfig().enabled) return null;
  const initialRaw = magpiePluginStore.getRawConfig();
  const initialEff = magpiePluginStore.resolveEffectiveConnection();
  if (!initialEff.baseUrl || initialRaw.enabledMcpServers.length === 0) return null;

  return {
    runtimeId: 'magpie_mcp',
    tools: [magpieToolSchema(initialRaw.enabledMcpServers)],
    execute: async (call) => {
      if (call.name !== 'magpie_mcp') return null;
      const rawMp = magpiePluginStore.getRawConfig();
      if (!rawMp.enabled) {
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({
            ok: false,
            code: 'MAGPIE_PLUGIN_DISABLED',
            error: 'Magpie plugin is disabled.',
          }),
        };
      }
      const server = typeof call.input.server === 'string' ? call.input.server.trim() : '';
      if (!rawMp.enabledMcpServers.includes(server)) {
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({
            ok: false,
            code: 'MAGPIE_MCP_SERVER_NOT_ENABLED',
            error: `MCP server "${server}" is not enabled in Magpie plugin settings.`,
          }),
        };
      }
      const effMp = magpiePluginStore.resolveEffectiveConnection();
      if (!effMp.baseUrl) {
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({
            ok: false,
            code: 'MAGPIE_NOT_CONFIGURED',
            error: 'Magpie Gateway URL is not configured.',
          }),
        };
      }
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
          const listed = await mpClient.listMcpTools(server);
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
        const out = await mpClient.callMcpTool(server, tool, args);
        return {
          ok: out.ok,
          isError: !out.ok,
          content: (out.ok ? out.contentText : JSON.stringify(out)).slice(0, 16_000),
        };
      } catch (err) {
        return {
          ok: false,
          isError: true,
          content: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        };
      }
    },
  };
}
