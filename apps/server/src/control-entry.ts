import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { invokeLocalMcpServer } from './mcp-client.js';

export function controlMcpEntry() {
  const bundled = import.meta.url.endsWith('.mjs');
  return fileURLToPath(new URL(bundled ? './osmat-control.mjs' : './control-mcp.js', import.meta.url));
}

async function checkControl() {
  const entry = controlMcpEntry();
  if (process.platform !== 'win32' || !existsSync(entry)) {
    return { ok: false, error: '未找到 Windows 控制组件，请检查 Osmat 安装。' };
  }
  const reply = await invokeLocalMcpServer({
    transport: 'stdio', name: 'osmat_control', command: process.execPath, args: [entry], timeoutMs: 20_000,
  }, 'tools/call', { name: 'control_status', arguments: {} }, { pooled: false });
  const data = reply.result as { content?: { text?: string }[] } | undefined;
  const payload = data?.content?.[0]?.text;
  if (!reply.ok || !payload) return { ok: false, error: '控制组件连接失败，请重试。' };
  const { desktop, browser } = JSON.parse(payload);
  return { ok: Boolean(desktop?.ok && browser?.ok), desktop, browser };
}

let probe: ReturnType<typeof checkControl> | undefined;

export function probeControl() {
  probe ??= checkControl().finally(() => { probe = undefined; });
  return probe;
}
