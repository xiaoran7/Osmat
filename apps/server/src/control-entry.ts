import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { invokeLocalMcpServer } from './mcp-client.js';
import type { McpInvokeResult } from './mcp-pool.js';

export type ControlComponentStatus = Record<string, unknown> & {
  ok?: boolean;
  state?: string;
  error?: string;
};

export interface ControlProbeResult {
  ok: boolean;
  desktopOk?: boolean;
  browserOk?: boolean;
  partial?: boolean;
  desktop?: ControlComponentStatus;
  browser?: ControlComponentStatus;
  error?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function extractMcpToolError(payload: string | undefined): string {
  const trimmed = payload?.trim();
  if (!trimmed) return '控制组件执行失败，请重试。';
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) {
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
    }
  } catch {
    // Plain-text MCP tool error payload.
  }
  return trimmed;
}

export function parseControlStatusReply(reply: McpInvokeResult): ControlProbeResult {
  if (!reply.ok) {
    const message = typeof reply.error === 'string' && reply.error.trim()
      ? reply.error.trim()
      : '控制组件连接失败，请重试。';
    return { ok: false, error: message };
  }
  const data = isPlainRecord(reply.result) ? reply.result : undefined;
  const firstContent = Array.isArray(data?.content) && isPlainRecord(data.content[0]) ? data.content[0] : undefined;
  const payload = typeof firstContent?.text === 'string' ? firstContent.text : undefined;
  if (data?.isError === true) {
    return { ok: false, error: extractMcpToolError(payload) };
  }
  if (!payload) return { ok: false, error: '控制组件连接失败，请重试。' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { ok: false, error: '控制组件返回了无法解析的 JSON 状态响应，请重试。' };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, error: '控制组件返回了无效的状态对象，请重试。' };
  }

  const desktop = isPlainRecord(parsed.desktop) ? (parsed.desktop as ControlComponentStatus) : undefined;
  const browser = isPlainRecord(parsed.browser) ? (parsed.browser as ControlComponentStatus) : undefined;
  const desktopOk = Boolean(desktop?.ok);
  const browserOk = Boolean(browser?.ok);
  const anyComponentOk = desktopOk || browserOk;
  const partial = anyComponentOk && !(desktopOk && browserOk);
  return { ok: anyComponentOk, desktopOk, browserOk, partial, desktop, browser };
}

export function controlMcpEntry() {
  const bundled = import.meta.url.endsWith('.mjs');
  return fileURLToPath(new URL(bundled ? './osmat-control.mjs' : './control-mcp.js', import.meta.url));
}

async function checkControl(): Promise<ControlProbeResult> {
  const entry = controlMcpEntry();
  if (process.platform !== 'win32' || !existsSync(entry)) {
    return { ok: false, error: '未找到 Windows 控制组件，请检查 Osmat 安装。' };
  }
  const reply = await invokeLocalMcpServer({
    transport: 'stdio', name: 'osmat_control', command: process.execPath, args: [entry], timeoutMs: 20_000,
  }, 'tools/call', { name: 'control_status', arguments: {} }, { pooled: false });
  return parseControlStatusReply(reply);
}

let probe: ReturnType<typeof checkControl> | undefined;

export function probeControl() {
  probe ??= checkControl().finally(() => { probe = undefined; });
  return probe;
}
