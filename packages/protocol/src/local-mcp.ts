/**
 * Osmat Local MCP Wire Types & Bilingual JSON Config Validator (`local-mcp.ts`):
 * - Shared zero-dependency wire contracts for local MCP config/status APIs across server and web
 * - Pure `mcp.json` syntax + `mcpServers` schema validation with BOM stripping, LF normalization,
 *   workspace disable overrides, and bilingual English/Chinese error messages
 *
 * Author: Tanner
 */

export type LocalMcpScope = 'global' | 'workspace';

export type LocalMcpConfigSource = 'env' | 'home' | 'project';

export interface LocalMcpToolSummary {
  name: string;
  description: string;
}

export interface LocalMcpServerStatus {
  name: string;
  scope: LocalMcpScope;
  source: LocalMcpConfigSource;
  transport: 'stdio' | 'http';
  status: 'connected' | 'failed' | 'disabled' | 'unapproved';
  toolCount: number;
  tools: LocalMcpToolSummary[];
  error: string | null;
  checkedAt: string;
}

export interface LocalMcpConfigError {
  scope: LocalMcpScope;
  path: string;
  message: string;
  messageZh: string;
}

export interface LocalMcpConfigReadResult {
  scope: LocalMcpScope;
  path: string;
  exists: boolean;
  content: string;
  valid: boolean;
  error?: string;
  errorZh?: string;
  line?: number;
  column?: number;
}

export interface LocalMcpStatusSnapshot {
  servers: LocalMcpServerStatus[];
  configPaths: {
    global: string;
    workspace: string | null;
  };
  configErrors: LocalMcpConfigError[];
  checkedAt: string;
}

export interface LocalMcpValidationError {
  ok: false;
  code: string;
  path?: string;
  line?: number;
  column?: number;
  message: string;
  messageZh: string;
}

export interface LocalMcpValidationSuccess {
  ok: true;
  serverCount: number;
  normalizedJson: string;
}

export type LocalMcpValidationResult = LocalMcpValidationSuccess | LocalMcpValidationError;

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

export function extractLineColumn(rawText: string, errMessage: string): { line?: number; column?: number } {
  const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(errMessage);
  if (lineColMatch) {
    return { line: Number(lineColMatch[1]), column: Number(lineColMatch[2]) };
  }
  const posMatch = /position\s+(\d+)/i.exec(errMessage);
  if (posMatch) {
    const pos = Math.max(0, Math.min(rawText.length, Number(posMatch[1])));
    const prefix = rawText.slice(0, pos);
    const lines = prefix.split('\n');
    return { line: lines.length, column: (lines[lines.length - 1]?.length ?? 0) + 1 };
  }
  return {};
}

export function validateLocalMcpJsonText(rawText: string): LocalMcpValidationResult {
  if (typeof rawText !== 'string') {
    return {
      ok: false,
      code: 'invalid_content',
      message: 'Config content must be a JSON string.',
      messageZh: '配置内容必须为 JSON 字符串。',
    };
  }
  const cleaned = rawText.replace(/^\uFEFF/, '');
  if (!cleaned.trim()) {
    return {
      ok: false,
      code: 'empty_json',
      message: 'Config cannot be empty. Expected an object with "mcpServers".',
      messageZh: '配置不能为空，请输入包含 "mcpServers" 的 JSON 对象。',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const loc = extractLineColumn(cleaned, rawMsg);
    const locEn = loc.line ? ` (line ${loc.line}, column ${loc.column ?? 1})` : '';
    const locZh = loc.line ? `（第 ${loc.line} 行，第 ${loc.column ?? 1} 列）` : '';
    return {
      ok: false,
      code: 'invalid_json',
      ...loc,
      message: `Invalid JSON syntax${locEn}: ${rawMsg}`,
      messageZh: `JSON 语法错误${locZh}：${rawMsg}`,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: 'invalid_root',
      message: 'Root value must be a JSON object with a "mcpServers" map.',
      messageZh: '根节点必须是包含 "mcpServers" 对象的 JSON 对象。',
    };
  }

  if (!Object.prototype.hasOwnProperty.call(parsed, 'mcpServers') || !isPlainRecord(parsed.mcpServers)) {
    return {
      ok: false,
      code: 'invalid_mcp_servers',
      path: 'mcpServers',
      message: 'Top-level "mcpServers" property is required and must be a JSON object.',
      messageZh: '顶层必须包含 "mcpServers" 字段且其值必须为 JSON 对象。',
    };
  }

  const entries = Object.entries(parsed.mcpServers);
  for (const [rawName, val] of entries) {
    const name = rawName.trim();
    if (!name) {
      return {
        ok: false,
        code: 'empty_server_name',
        path: 'mcpServers',
        message: 'Server names under "mcpServers" must be non-empty strings.',
        messageZh: '"mcpServers" 中的服务名称不能为空。',
      };
    }
    const basePath = `mcpServers.${name}`;
    if (!isPlainRecord(val)) {
      return {
        ok: false,
        code: 'invalid_server_entry',
        path: basePath,
        message: `Server "${name}" must be a JSON object.`,
        messageZh: `服务 "${name}" 的配置必须是 JSON 对象。`,
      };
    }

    if (val.disabled !== undefined && typeof val.disabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_disabled',
        path: `${basePath}.disabled`,
        message: `"${basePath}.disabled" must be a boolean.`,
        messageZh: `"${basePath}.disabled" 必须是布尔值。`,
      };
    }
    if (val.enabled !== undefined && typeof val.enabled !== 'boolean') {
      return {
        ok: false,
        code: 'invalid_enabled',
        path: `${basePath}.enabled`,
        message: `"${basePath}.enabled" must be a boolean.`,
        messageZh: `"${basePath}.enabled" 必须是布尔值。`,
      };
    }
    if (val.timeoutMs !== undefined && (typeof val.timeoutMs !== 'number' || !Number.isFinite(val.timeoutMs) || val.timeoutMs <= 0)) {
      return {
        ok: false,
        code: 'invalid_timeout',
        path: `${basePath}.timeoutMs`,
        message: `"${basePath}.timeoutMs" must be a positive number.`,
        messageZh: `"${basePath}.timeoutMs" 必须是正数。`,
      };
    }

    const hasCommand = val.command !== undefined;
    const hasUrl = val.url !== undefined;
    if (hasCommand && (typeof val.command !== 'string' || !val.command.trim())) {
      return {
        ok: false,
        code: 'invalid_command',
        path: `${basePath}.command`,
        message: `"${basePath}.command" must be a non-empty string.`,
        messageZh: `"${basePath}.command" 必须是非空字符串。`,
      };
    }
    if (hasUrl) {
      if (typeof val.url !== 'string' || !/^https?:\/\//i.test(val.url.trim())) {
        return {
          ok: false,
          code: 'invalid_url',
          path: `${basePath}.url`,
          message: `"${basePath}.url" must be a valid http:// or https:// URL.`,
          messageZh: `"${basePath}.url" 必须是有效的 http:// 或 https:// 地址。`,
        };
      }
      try {
        new URL(val.url.trim());
      } catch {
        return {
          ok: false,
          code: 'invalid_url',
          path: `${basePath}.url`,
          message: `"${basePath}.url" is not a valid URL.`,
          messageZh: `"${basePath}.url" 不是合法的 URL。`,
        };
      }
    }

    if (hasCommand && hasUrl) {
      return {
        ok: false,
        code: 'ambiguous_transport',
        path: basePath,
        message: `Server "${name}" cannot specify both "command" and "url".`,
        messageZh: `服务 "${name}" 不能同时配置 "command" 和 "url"。`,
      };
    }
    // A workspace may switch off a global server by name alone.
    if (!hasCommand && !hasUrl && val.disabled !== true && val.enabled !== false) {
      return {
        ok: false,
        code: 'missing_transport',
        path: basePath,
        message: `Server "${name}" must specify either "command" (stdio) or "url" (HTTP).`,
        messageZh: `服务 "${name}" 必须配置 "command"（stdio）或 "url"（HTTP）之一。`,
      };
    }

    if (val.args !== undefined) {
      if (!Array.isArray(val.args) || !val.args.every((item) => typeof item === 'string')) {
        return {
          ok: false,
          code: 'invalid_args',
          path: `${basePath}.args`,
          message: `"${basePath}.args" must be an array of strings.`,
          messageZh: `"${basePath}.args" 必须是字符串数组。`,
        };
      }
    }
    if (val.cwd !== undefined && typeof val.cwd !== 'string') {
      return {
        ok: false,
        code: 'invalid_cwd',
        path: `${basePath}.cwd`,
        message: `"${basePath}.cwd" must be a string.`,
        messageZh: `"${basePath}.cwd" 必须是字符串。`,
      };
    }
    if (val.env !== undefined) {
      if (!isPlainRecord(val.env) || !Object.values(val.env).every((v) => typeof v === 'string')) {
        return {
          ok: false,
          code: 'invalid_env',
          path: `${basePath}.env`,
          message: `"${basePath}.env" must be an object with string values.`,
          messageZh: `"${basePath}.env" 必须是值为字符串的键值对对象。`,
        };
      }
    }
    if (val.headers !== undefined) {
      if (!isPlainRecord(val.headers) || !Object.values(val.headers).every((v) => typeof v === 'string')) {
        return {
          ok: false,
          code: 'invalid_headers',
          path: `${basePath}.headers`,
          message: `"${basePath}.headers" must be an object with string values.`,
          messageZh: `"${basePath}.headers" 必须是值为字符串的请求头对象。`,
        };
      }
    }
  }

  const normalizedLf = cleaned.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return {
    ok: true,
    serverCount: entries.length,
    normalizedJson: normalizedLf.endsWith('\n') ? normalizedLf : `${normalizedLf}\n`,
  };
}
