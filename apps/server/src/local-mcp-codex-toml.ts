/**
 * Osmat Codex `config.toml` MCP Table Parser (`local-mcp-codex-toml.ts`):
 * - Extracts `[mcp_servers.<name>]` tables and `.env` / `.http_headers` / `.headers` subtables
 * - Supports multi-line string arrays (with trailing commas and inline `#` comments)
 * - Supports single-line inline tables (`env = { ... }`, `http_headers = { ... }`)
 * - Flags `malformed = true` on unclosed arrays, invalid inline tables, or unparseable MCP fields
 *
 * Author: Tanner
 */

const MCP_SERVERS_ROOT_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')$/;
const MCP_SERVERS_PREFIX_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')(?:\s*\.|$)/;
const MCP_SERVER_TABLE_RE = /^("[^"]+"|'[^']+'|[^.\s]+)(?:\s*\.\s*(["']?)(env|http_headers|headers)\2)?$/;
const MCP_SERVERS_TOP_LEVEL_KEY_RE = /^(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*(?:=|\.)/;
const TOML_BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function unquoteTomlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return null;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    const inner = trimmed.slice(1, -1);
    return inner.includes("'") ? null : inner;
  }
  return null;
}

function findUnquotedChar(raw: string, target: string): number {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
    else if (!inDouble && !inSingle && ch === target) return i;
  }
  return -1;
}

function stripTomlInlineComment(raw: string): string {
  const hashIdx = findUnquotedChar(raw, '#');
  return (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
}

function hasUnclosedStringOnLine(raw: string): boolean {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') inDouble = !inDouble;
    else if (!inDouble && ch === "'") inSingle = !inSingle;
  }
  return inDouble || inSingle || escaped;
}

function inspectArrayLiteral(raw: string): 'complete' | 'incomplete' | 'invalid' {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inDouble || inSingle) continue;
    if (ch === '[') {
      depth += 1;
    } else if (ch === ']') {
      depth -= 1;
      if (depth < 0) return 'invalid';
      if (depth === 0) {
        return raw.slice(i + 1).trim().length === 0 ? 'complete' : 'invalid';
      }
    }
  }
  if (inDouble || inSingle || escaped) return 'invalid';
  return depth > 0 ? 'incomplete' : 'invalid';
}

function parseTomlStringArray(val: string): string[] | undefined {
  if (inspectArrayLiteral(val) !== 'complete') return undefined;
  const inner = val.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let buf = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) { buf += ch; escaped = false; continue; }
    if (inDouble && ch === '\\') { buf += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; buf += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; buf += ch; continue; }
    if (!inDouble && !inSingle && ch === ',') {
      const token = buf.trim();
      if (!token) return undefined;
      const parsed = unquoteTomlScalar(token);
      if (parsed === null) return undefined;
      items.push(parsed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (inDouble || inSingle || escaped) return undefined;
  const tail = buf.trim();
  if (tail) {
    const parsed = unquoteTomlScalar(tail);
    if (parsed === null) return undefined;
    items.push(parsed);
  }
  return items;
}

function parseTomlInlineKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const unquoted = unquoteTomlScalar(trimmed);
    return unquoted && unquoted.length > 0 ? unquoted : null;
  }
  return TOML_BARE_KEY_RE.test(trimmed) ? trimmed : null;
}

function parseTomlInlineTable(val: string): Record<string, string> | undefined {
  if (!val.startsWith('{') || !val.endsWith('}')) return undefined;
  const inner = val.slice(1, -1).trim();
  if (!inner) return {};

  const parts: string[] = [];
  let buf = '';
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (escaped) { buf += ch; escaped = false; continue; }
    if (inDouble && ch === '\\') { buf += ch; escaped = true; continue; }
    if (!inSingle && ch === '"') { inDouble = !inDouble; buf += ch; continue; }
    if (!inDouble && ch === "'") { inSingle = !inSingle; buf += ch; continue; }
    if (!inDouble && !inSingle) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth < 0) return undefined;
      } else if (ch === '[') bracketDepth += 1;
      else if (ch === ']') {
        bracketDepth -= 1;
        if (bracketDepth < 0) return undefined;
      } else if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
        parts.push(buf);
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  if (inDouble || inSingle || escaped || braceDepth !== 0 || bracketDepth !== 0) return undefined;
  parts.push(buf);

  const out: Record<string, string> = {};
  for (const part of parts) {
    const entry = part.trim();
    if (!entry) return undefined;
    const eqIdx = findUnquotedChar(entry, '=');
    if (eqIdx <= 0) return undefined;
    const key = parseTomlInlineKey(entry.slice(0, eqIdx));
    if (!key) return undefined;
    const parsedVal = unquoteTomlScalar(entry.slice(eqIdx + 1));
    if (parsedVal === null) return undefined;
    out[key] = parsedVal;
  }
  return out;
}

function parseTomlValue(rawValue: string): unknown {
  const val = stripTomlInlineComment(rawValue);
  if (!val) return undefined;
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return Number(val);
  const str = unquoteTomlScalar(val);
  if (str !== null) return str;
  if (val.startsWith('[')) return parseTomlStringArray(val);
  if (val.startsWith('{')) return parseTomlInlineTable(val);
  return undefined;
}

export function parseCodexTomlMcpServers(rawText: string): {
  servers: Record<string, Record<string, unknown>>;
  hasMcpDeclaration: boolean;
  malformed: boolean;
} {
  const servers: Record<string, Record<string, unknown>> = {};
  let hasMcpDeclaration = false;
  let malformed = false;
  let currentServer: string | null = null;
  let currentSubtable: 'env' | 'http_headers' | 'headers' | null = null;
  let inRootMcpTable = false;
  let inOtherTable = false;
  let pendingArray: { key: string; buffer: string } | null = null;

  const assignParsedField = (key: string, val: unknown): void => {
    if (!currentServer || val === undefined) {
      malformed = true;
      return;
    }
    if (currentSubtable) {
      if (typeof val !== 'string') {
        malformed = true;
        return;
      }
      const targetKey = currentSubtable === 'http_headers' ? 'headers' : currentSubtable;
      const map = servers[currentServer]![targetKey] as Record<string, unknown>;
      map[key] = val;
      return;
    }
    const targetKey = key === 'http_headers' ? 'headers' : key;
    if ((targetKey === 'env' || targetKey === 'headers') && !isPlainRecord(val)) {
      malformed = true;
      return;
    }
    servers[currentServer]![targetKey] = val;
  };

  for (const line of rawText.replace(/\r\n/g, '\n').split('\n')) {
    if (pendingArray) {
      const chunk = stripTomlInlineComment(line);
      if (!chunk) continue;
      if (hasUnclosedStringOnLine(chunk)) {
        malformed = true;
        pendingArray = null;
        continue;
      }
      pendingArray.buffer = `${pendingArray.buffer}\n${chunk}`;
      const state = inspectArrayLiteral(pendingArray.buffer);
      if (state === 'incomplete') continue;
      const key = pendingArray.key;
      const buffer = pendingArray.buffer;
      pendingArray = null;
      if (state === 'invalid') {
        malformed = true;
        continue;
      }
      assignParsedField(key, parseTomlStringArray(buffer));
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const arrayHeaderMatch = /^\[\[\s*([^\]]+?)\s*\]\]\s*(?:#.*)?$/.exec(trimmed);
    const headerMatch = !arrayHeaderMatch ? /^\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(trimmed) : null;
    if (arrayHeaderMatch || headerMatch) {
      const pathRaw = (arrayHeaderMatch ?? headerMatch)![1]!.trim();
      currentServer = null;
      currentSubtable = null;
      inRootMcpTable = false;
      inOtherTable = false;
      if (headerMatch && MCP_SERVERS_ROOT_RE.test(pathRaw)) {
        hasMcpDeclaration = true;
        inRootMcpTable = true;
        continue;
      }
      const mcpPrefix = MCP_SERVERS_PREFIX_RE.exec(pathRaw);
      const subMatch = headerMatch && mcpPrefix
        ? MCP_SERVER_TABLE_RE.exec(pathRaw.slice(mcpPrefix[0].length).trimStart())
        : null;
      if (subMatch) {
        const name = parseTomlInlineKey(subMatch[1]!)?.trim();
        const sub = (subMatch[3] as 'env' | 'http_headers' | 'headers' | undefined) ?? null;
        if (name) {
          hasMcpDeclaration = true;
          currentServer = name;
          currentSubtable = sub;
          servers[name] ??= {};
          if (sub) {
            const targetKey = sub === 'http_headers' ? 'headers' : sub;
            if (!isPlainRecord(servers[name]![targetKey])) servers[name]![targetKey] = {};
          }
          continue;
        }
      }
      if (mcpPrefix) {
        hasMcpDeclaration = true;
        malformed = true;
      } else {
        inOtherTable = true;
      }
      continue;
    }

    if (inRootMcpTable) {
      malformed = true;
      continue;
    }
    if (!inOtherTable && !currentServer && MCP_SERVERS_TOP_LEVEL_KEY_RE.test(trimmed)) {
      hasMcpDeclaration = true;
      const eqIdx = findUnquotedChar(trimmed, '=');
      const lhs = eqIdx > 0 ? trimmed.slice(0, eqIdx).trim() : '';
      const rhs = eqIdx > 0 ? stripTomlInlineComment(trimmed.slice(eqIdx + 1)) : '';
      if (!MCP_SERVERS_ROOT_RE.test(lhs) || !/^\{\s*\}$/.test(rhs)) {
        malformed = true;
      }
      continue;
    }
    if (!currentServer) continue;

    const eqIdx = findUnquotedChar(trimmed, '=');
    if (eqIdx <= 0) {
      malformed = true;
      continue;
    }
    const rawKey = trimmed.slice(0, eqIdx).trim();
    const key = parseTomlInlineKey(rawKey);
    if (!key) {
      malformed = true;
      continue;
    }
    const rhsClean = stripTomlInlineComment(trimmed.slice(eqIdx + 1));
    if (!rhsClean || hasUnclosedStringOnLine(rhsClean)) {
      malformed = true;
      continue;
    }
    if (rhsClean.startsWith('[')) {
      const state = inspectArrayLiteral(rhsClean);
      if (state === 'incomplete') {
        pendingArray = { key, buffer: rhsClean };
        continue;
      }
      if (state === 'invalid') {
        malformed = true;
        continue;
      }
      assignParsedField(key, parseTomlStringArray(rhsClean));
      continue;
    }
    assignParsedField(key, parseTomlValue(rhsClean));
  }

  if (pendingArray) {
    malformed = true;
  }
  return { servers, hasMcpDeclaration, malformed };
}
