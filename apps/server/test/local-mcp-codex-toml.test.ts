import { describe, expect, it } from 'vitest';
import { parseCodexTomlMcpServers } from '../src/local-mcp-codex-toml.js';

describe('Codex MCP table headers', () => {
  it('accepts quoted keys and spaces around dots without splitting quoted server names', () => {
    const result = parseCodexTomlMcpServers([
      '[mcp_servers . "local.docs"]',
      'command = "node"',
      '["mcp_servers"."local.docs" . \'env\']',
      'LANG = "en"',
      "['mcp_servers' . docs]",
      'url = "https://example.com/mcp"',
      '[mcp_servers.docs."http_headers"]',
      'Accept = "application/json"',
    ].join('\n'));
    expect(result).toEqual({
      hasMcpDeclaration: true,
      malformed: false,
      servers: {
        'local.docs': { command: 'node', env: { LANG: 'en' } },
        docs: { url: 'https://example.com/mcp', headers: { Accept: 'application/json' } },
      },
    });
  });

  it.each(['["mcp_servers" . docs . "unknown"]', '[[mcp_servers.docs]]', '[mcp_servers.docs."env\']'])(
    'still rejects unsupported or malformed table %s',
    (header) => {
      expect(parseCodexTomlMcpServers(header)).toMatchObject({ hasMcpDeclaration: true, malformed: true });
    },
  );
});
