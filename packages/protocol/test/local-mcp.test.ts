/**
 * Osmat — Unit tests for shared local MCP JSON config validator (`local-mcp.ts`).
 * Author: Tanner
 */
import { describe, expect, it } from 'vitest';
import {
  extractLineColumn,
  isPlainRecord,
  validateLocalMcpJsonText,
} from '../src/local-mcp.js';

describe('@osmat/protocol local-mcp helpers', () => {
  it('identifies plain records and rejects primitives, null, and arrays', () => {
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord({ a: 1 })).toBe(true);
    expect(isPlainRecord(null)).toBe(false);
    expect(isPlainRecord(undefined)).toBe(false);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord('text')).toBe(false);
    expect(isPlainRecord(42)).toBe(false);
  });

  it('extracts line and column from line/column and position syntax error messages', () => {
    expect(extractLineColumn('{}', 'Unexpected token at line 3 column 9')).toEqual({
      line: 3,
      column: 9,
    });
    const multiline = '{\n  "mcpServers": {\n    "a": }\n}';
    expect(extractLineColumn(multiline, `Unexpected token } in JSON at position ${multiline.indexOf('}')}`)).toEqual({
      line: 3,
      column: 10,
    });
    expect(extractLineColumn('{}', 'Generic parse failure')).toEqual({});
  });
});

describe('@osmat/protocol validateLocalMcpJsonText', () => {
  it('accepts valid empty, stdio, and http configs and normalizes BOM and CRLF to LF', () => {
    const empty = validateLocalMcpJsonText('{\r\n  "mcpServers": {}\r\n}');
    expect(empty).toEqual({
      ok: true,
      serverCount: 0,
      normalizedJson: '{\n  "mcpServers": {}\n}\n',
    });

    const rawWithBom = '\uFEFF' + [
      '{',
      '  "mcpServers": {',
      '    "fs": {',
      '      "command": "node",',
      '      "args": ["server.mjs"],',
      '      "cwd": "/workspace",',
      '      "env": { "NODE_ENV": "test" },',
      '      "timeoutMs": 8000',
      '    },',
      '    "remote": {',
      '      "url": "https://mcp.example.com/sse",',
      '      "headers": { "Authorization": "Bearer token" }',
      '    }',
      '  }',
      '}',
    ].join('\r\n');

    const valid = validateLocalMcpJsonText(rawWithBom);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.serverCount).toBe(2);
      expect(valid.normalizedJson.startsWith('{')).toBe(true);
      expect(valid.normalizedJson).not.toContain('\uFEFF');
      expect(valid.normalizedJson).not.toContain('\r');
      expect(valid.normalizedJson.endsWith('\n')).toBe(true);
    }
  });

  it('allows workspace disable overrides without command or url while rejecting enabled/non-disabled entries without transport', () => {
    const byDisabled = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { globalServer: { disabled: true } },
    }));
    expect(byDisabled.ok).toBe(true);
    if (byDisabled.ok) expect(byDisabled.serverCount).toBe(1);

    const byEnabledFalse = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { globalServer: { enabled: false } },
    }));
    expect(byEnabledFalse.ok).toBe(true);
    if (byEnabledFalse.ok) expect(byEnabledFalse.serverCount).toBe(1);

    const disabledFalse = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { globalServer: { disabled: false } },
    }));
    expect(disabledFalse.ok).toBe(false);
    if (!disabledFalse.ok) {
      expect(disabledFalse.code).toBe('missing_transport');
      expect(disabledFalse.path).toBe('mcpServers.globalServer');
    }

    const enabledTrue = validateLocalMcpJsonText(JSON.stringify({
      mcpServers: { globalServer: { enabled: true } },
    }));
    expect(enabledTrue.ok).toBe(false);
    if (!enabledTrue.ok) {
      expect(enabledTrue.code).toBe('missing_transport');
    }
  });

  it('reports syntax errors with standardized English (line N, column M) and Chinese location wording', () => {
    const broken = '{\n  "mcpServers": {\n    "demo": { "command": "node", }\n  }\n}';
    const res = validateLocalMcpJsonText(broken);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('invalid_json');
      expect(res.line).toBe(3);
      expect(res.column).toBeGreaterThan(0);
      expect(res.message).toMatch(/Invalid JSON syntax \(line 3, column \d+\):/);
      expect(res.messageZh).toMatch(/JSON 语法错误（第 3 行，第 \d+ 列）：/);
    }
  });

  it('rejects non-string, empty, root, and per-server schema violations with expected error codes and bilingual text', () => {
    const nonString = validateLocalMcpJsonText(null as unknown as string);
    expect(nonString.ok).toBe(false);
    if (!nonString.ok) expect(nonString.code).toBe('invalid_content');

    const cases: Array<[string, string, string | undefined]> = [
      ['\uFEFF   \n', 'empty_json', undefined],
      ['[]', 'invalid_root', undefined],
      ['{}', 'invalid_mcp_servers', 'mcpServers'],
      ['{"mcpServers": []}', 'invalid_mcp_servers', 'mcpServers'],
      ['{"mcpServers": {"   ": {"command": "node"}}}', 'empty_server_name', 'mcpServers'],
      ['{"mcpServers": {"demo": "bad"}}', 'invalid_server_entry', 'mcpServers.demo'],
      ['{"mcpServers": {"demo": {"command": "node", "disabled": "yes"}}}', 'invalid_disabled', 'mcpServers.demo.disabled'],
      ['{"mcpServers": {"demo": {"command": "node", "enabled": 1}}}', 'invalid_enabled', 'mcpServers.demo.enabled'],
      ['{"mcpServers": {"demo": {"command": "node", "timeoutMs": 0}}}', 'invalid_timeout', 'mcpServers.demo.timeoutMs'],
      ['{"mcpServers": {"demo": {"command": "   "}}}', 'invalid_command', 'mcpServers.demo.command'],
      ['{"mcpServers": {"demo": {"url": "ws://127.0.0.1:8080"}}}', 'invalid_url', 'mcpServers.demo.url'],
      ['{"mcpServers": {"demo": {"url": "http://[::1"}}}', 'invalid_url', 'mcpServers.demo.url'],
      ['{"mcpServers": {"demo": {"command": "node", "url": "http://127.0.0.1:8080"}}}', 'ambiguous_transport', 'mcpServers.demo'],
      ['{"mcpServers": {"demo": {}}}', 'missing_transport', 'mcpServers.demo'],
      ['{"mcpServers": {"demo": {"command": "node", "args": ["ok", 2]}}}', 'invalid_args', 'mcpServers.demo.args'],
      ['{"mcpServers": {"demo": {"command": "node", "cwd": 123}}}', 'invalid_cwd', 'mcpServers.demo.cwd'],
      ['{"mcpServers": {"demo": {"command": "node", "env": {"A": 1}}}}', 'invalid_env', 'mcpServers.demo.env'],
      ['{"mcpServers": {"demo": {"url": "https://example.com", "headers": ["bad"]}}}', 'invalid_headers', 'mcpServers.demo.headers'],
    ];

    for (const [input, expectedCode, expectedPath] of cases) {
      const res = validateLocalMcpJsonText(input);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe(expectedCode);
        if (expectedPath !== undefined) {
          expect(res.path).toBe(expectedPath);
        }
        expect(res.message.length).toBeGreaterThan(0);
        expect(res.messageZh.length).toBeGreaterThan(0);
      }
    }
  });
});
