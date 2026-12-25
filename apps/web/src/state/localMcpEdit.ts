/**
 * Edits to single servers of an `mcp.json` text (`localMcpEdit.ts`). Everything else in the file is kept.
 * Author: Tanner
 */
import { validateLocalMcpJsonClient } from './localMcpApi';

export type LocalMcpEdit =
  | { type: 'add'; name: string; entry: Record<string, unknown> }
  | { type: 'toggle'; name: string; enabled: boolean }
  | { type: 'remove'; name: string };

export interface LocalMcpDraft {
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  /** One argument per line, so that a path with spaces needs no quoting. */
  args: string;
  url: string;
  /** Environment variables as `NAME=value` lines, or request headers as `Name: value` lines. */
  pairs: string;
}

type Result<T> = ({ ok: true } & T) | { ok: false; message: string };

export function buildLocalMcpEntry(draft: LocalMcpDraft, isEn: boolean): Result<{ entry: Record<string, unknown> }> {
  const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean);
  const isHttp = draft.transport === 'http';
  const pairs: Array<[string, string]> = [];
  for (const [index, line] of lines(draft.pairs).entries()) {
    const at = line.indexOf(isHttp ? ':' : '=');
    if (at <= 0) {
      // The line may hold a key, so only its number is shown.
      return {
        ok: false,
        message: isHttp
          ? (isEn ? `Header line ${index + 1} must look like "Name: value".` : `第 ${index + 1} 行请求头应写成 "名称: 值"。`)
          : (isEn ? `Variable line ${index + 1} must look like "NAME=value".` : `第 ${index + 1} 行环境变量应写成 "名称=值"。`),
      };
    }
    pairs.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  const extra = pairs.length > 0 ? { [isHttp ? 'headers' : 'env']: Object.fromEntries(pairs) } : {};
  if (isHttp) return { ok: true, entry: { url: draft.url.trim(), ...extra } };
  const args = lines(draft.args);
  return { ok: true, entry: { command: draft.command.trim(), ...(args.length > 0 ? { args } : {}), ...extra } };
}

export function editLocalMcpJson(text: string, edit: LocalMcpEdit, isEn: boolean): Result<{ content: string }> {
  const current = validateLocalMcpJsonClient(text, isEn);
  if (!current.ok) return { ok: false, message: current.message ?? '' };
  const config = JSON.parse(text.replace(/^\uFEFF/, '')) as { mcpServers: Record<string, Record<string, unknown>> };
  const name = edit.name.trim();
  const entries = Object.entries(config.mcpServers);
  const exists = entries.some(([key]) => key.trim() === name);
  if (edit.type === 'add' ? exists : !exists) {
    return {
      ok: false,
      message: exists
        ? (isEn ? `"${name}" already exists in this mcp.json.` : `这份 mcp.json 里已有 "${name}"。`)
        : (isEn ? `"${name}" is no longer in this mcp.json. Refresh and try again.` : `这份 mcp.json 里已没有 "${name}"，请刷新后再试。`),
    };
  }
  const next = edit.type === 'add'
    ? [...entries, [name, edit.entry] as const]
    : entries.flatMap(([key, value]) => {
        if (key.trim() !== name) return [[key, value] as const];
        if (edit.type === 'remove') return [];
        const { disabled: _disabled, enabled: _enabled, ...rest } = value;
        // Without a connection the entry can only switch off a global server, so enabling removes it.
        if (edit.enabled && rest.command === undefined && rest.url === undefined) return [];
        return [[key, edit.enabled ? rest : { ...rest, disabled: true }] as const];
      });
  const content = `${JSON.stringify({ ...config, mcpServers: Object.fromEntries(next) }, null, 2)}\n`;
  const checked = validateLocalMcpJsonClient(content, isEn);
  return checked.ok ? { ok: true, content } : { ok: false, message: checked.message ?? '' };
}
