import { describe, expect, it } from 'vitest';
import { validateLocalMcpJsonClient } from '../src/state/localMcpApi';

describe('Local MCP Client-Side Schema Validation', () => {
  it('accepts valid global/workspace mcpServers JSON and counts configured servers', () => {
    const empty = validateLocalMcpJsonClient('{\n  "mcpServers": {}\n}\n', false);
    expect(empty.ok).toBe(true);
    expect(empty.serverCount).toBe(0);

    const valid = validateLocalMcpJsonClient(
      JSON.stringify({
        mcpServers: {
          filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
          docs: { url: 'https://mcp.example.com/sse', headers: { Authorization: 'Bearer token' } },
        },
      }),
      true,
    );
    expect(valid.ok).toBe(true);
    expect(valid.serverCount).toBe(2);
  });

  it('returns localized Chinese and English syntax errors without throwing', () => {
    const broken = '{\n  "mcpServers": {\n    "demo": { "command": "node", }\n  }\n}';
    const zh = validateLocalMcpJsonClient(broken, false);
    expect(zh.ok).toBe(false);
    expect(zh.code).toBe('invalid_json');
    expect(zh.message).toContain('JSON 语法错误');

    const en = validateLocalMcpJsonClient(broken, true);
    expect(en.ok).toBe(false);
    expect(en.code).toBe('invalid_json');
    expect(en.message).toContain('Invalid JSON syntax');
  });

  it('rejects invalid mcpServers structure and field types', () => {
    expect(validateLocalMcpJsonClient('', false).code).toBe('empty_json');
    expect(validateLocalMcpJsonClient('[]', true).code).toBe('invalid_root');
    expect(validateLocalMcpJsonClient('{}', false).code).toBe('invalid_mcp_servers');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{}}}', false).code).toBe('missing_transport');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"a","url":"http://127.0.0.1:80"}}}', true).code).toBe('ambiguous_transport');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","args":["ok",1]}}}', false).code).toBe('invalid_args');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"url":"ws://localhost"}}}', true).code).toBe('invalid_url');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","env":{"A":1}}}}', false).code).toBe('invalid_env');
    expect(validateLocalMcpJsonClient('{"mcpServers":{"s":{"command":"node","timeoutMs":-5}}}', true).code).toBe('invalid_timeout');
  });
});
