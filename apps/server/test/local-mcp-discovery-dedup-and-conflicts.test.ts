import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverLocalMcpConfigs } from '../src/local-mcp-discovery.js';
import { loadLocalMcpServers } from '../src/mcp-config.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function withClearedEnvMcp<T>(fn: () => T): T {
  const prev = process.env.OSMAT_MCP_CONFIG;
  delete process.env.OSMAT_MCP_CONFIG;
  try {
    return fn();
  } finally {
    if (prev !== undefined) process.env.OSMAT_MCP_CONFIG = prev;
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('discoverLocalMcpConfigs dedup scope, timeoutMs fingerprint, and top-level conflicts', () => {
  it('preserves distinct same-source aliases sharing identical stdio or http definitions', () => {
    const home = makeTempDir('osmat-mcp-alias-home-');
    const osmatHome = makeTempDir('osmat-mcp-alias-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'alias-a': {
          command: 'npx',
          args: ['-y', '@acme/mcp-server'],
          env: { API_KEY: 'secret-1' },
        },
        'alias-b': {
          command: 'npx',
          args: ['-y', '@acme/mcp-server'],
          env: { API_KEY: 'secret-1' },
        },
        'http-a': {
          url: 'https://mcp.example.com/v1',
          headers: { Authorization: 'Bearer tok-1' },
        },
        'http-b': {
          url: 'https://mcp.example.com/v1',
          headers: { Authorization: 'Bearer tok-1' },
        },
      },
    });

    const result = withClearedEnvMcp(() =>
      discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      }),
    );

    const cursorSource = result.sources.find((s) => s.sourceId === 'cursor');
    expect(cursorSource?.found).toBe(true);
    expect(cursorSource?.serverCount).toBe(4);
    expect(result.candidates.map((c) => c.name)).toEqual(['alias-a', 'alias-b', 'http-a', 'http-b']);
  });

  it('preserves differing timeoutMs and timeout variants within and across sources for stdio and http', () => {
    const home = makeTempDir('osmat-mcp-timeout-home-');
    const osmatHome = makeTempDir('osmat-mcp-timeout-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(home, '.config', 'Claude', 'claude_desktop_config.json'), {
      mcpServers: {
        'stdio-fast': {
          command: 'npx',
          args: ['-y', '@acme/shared-stdio'],
          timeoutMs: 5000,
        },
        'http-fast': {
          url: 'https://mcp.example.com/shared',
          headers: { 'X-Tenant': 'alpha' },
          timeout: 5000,
        },
      },
    });

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'stdio-slow': {
          command: 'npx',
          args: ['-y', '@acme/shared-stdio'],
          timeoutMs: 60000,
        },
        'http-slow': {
          url: 'https://mcp.example.com/shared',
          headers: { 'x-tenant': 'alpha' },
          timeoutMs: 60000,
        },
        'stdio-default': {
          command: 'npx',
          args: ['-y', '@acme/shared-stdio'],
        },
      },
    });

    const result = withClearedEnvMcp(() =>
      discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      }),
    );

    const claudeSource = result.sources.find((s) => s.sourceId === 'claude-desktop');
    const cursorSource = result.sources.find((s) => s.sourceId === 'cursor');
    expect(claudeSource?.serverCount).toBe(2);
    expect(cursorSource?.serverCount).toBe(3);
    expect(result.candidates.map((c) => c.name)).toEqual([
      'stdio-fast',
      'http-fast',
      'stdio-slow',
      'http-slow',
      'stdio-default',
    ]);
  });

  it('continues deduplicating identical servers across different sources including matching normalized timeout', () => {
    const home = makeTempDir('osmat-mcp-xsrc-home-');
    const osmatHome = makeTempDir('osmat-mcp-xsrc-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(home, '.config', 'Claude', 'claude_desktop_config.json'), {
      mcpServers: {
        'fs-primary': {
          command: 'npx',
          args: ['-y', '@acme/fs'],
          env: { A: '1', B: '2' },
          timeoutMs: 10000,
        },
        'api-primary': {
          url: 'https://mcp.example.com/api',
          headers: { Authorization: 'Bearer tok', 'X-Org': 'osmat' },
          timeout: 15000,
        },
      },
    });

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'fs-copy': {
          command: 'npx',
          args: ['-y', '@acme/fs'],
          env: { B: '2', A: '1' },
          timeout: 10000,
        },
        'api-copy': {
          url: 'https://mcp.example.com/api',
          headers: { 'x-org': 'osmat', authorization: 'Bearer tok' },
          timeoutMs: 15000,
        },
        'cursor-unique': {
          command: 'node',
          args: ['unique.mjs'],
        },
      },
    });

    const result = withClearedEnvMcp(() =>
      discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      }),
    );

    const names = result.candidates.map((c) => c.name);
    expect(names).toEqual(['fs-primary', 'api-primary', 'cursor-unique']);
  });

  it('detects conflicts in top-level global and workspace mcp.json maps while ignoring non-object metadata keys', () => {
    const home = makeTempDir('osmat-mcp-conflict-home-');
    const osmatHome = makeTempDir('osmat-mcp-conflict-osmat-');
    const workspaceRoot = makeTempDir('osmat-mcp-conflict-ws-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    // Top-level server map (no mcpServers wrapper) in global mcp.json
    writeJson(join(osmatHome, 'mcp.json'), {
      $schema: 'https://example.com/mcp.schema.json',
      version: 1,
      tags: ['local'],
      'alias-a': {
        command: 'npx',
        args: ['-y', '@acme/global-server'],
      },
    });

    // Top-level server map in workspace .Osmat/mcp.json
    writeJson(join(workspaceRoot, '.Osmat', 'mcp.json'), {
      $schema: 'https://example.com/mcp.schema.json',
      'ws-only': {
        url: 'https://ws.example.com/mcp',
      },
    });

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'alias-a': {
          command: 'npx',
          args: ['-y', '@acme/server'],
          timeoutMs: 5000,
        },
        'alias-b': {
          command: 'npx',
          args: ['-y', '@acme/server'],
          timeoutMs: 60000,
        },
        'ws-only': {
          url: 'https://ws.example.com/mcp',
        },
        $schema: {
          command: 'node',
          args: ['schema-tool.mjs'],
        },
      },
    });

    const loadedGlobal = withClearedEnvMcp(() =>
      loadLocalMcpServers({ osmatHomeDir: osmatHome, workspaceRoot }),
    );
    expect(loadedGlobal.map((s) => s.name)).toContain('alias-a');

    const result = withClearedEnvMcp(() =>
      discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
        workspaceRoot,
      }),
    );

    const cursorSource = result.sources.find((s) => s.sourceId === 'cursor');
    expect(cursorSource?.serverCount).toBe(4);

    const byName = new Map(result.candidates.map((c) => [c.name, c]));
    expect(Array.from(byName.keys())).toEqual(['alias-a', 'alias-b', 'ws-only', '$schema']);
    expect(byName.get('alias-a')?.conflict).toEqual({ global: true, workspace: false });
    expect(byName.get('alias-b')?.conflict).toEqual({ global: false, workspace: false });
    expect(byName.get('ws-only')?.conflict).toEqual({ global: false, workspace: true });
    expect(byName.get('$schema')?.conflict).toEqual({ global: false, workspace: false });
  });

  it('ignores malformed global or workspace mcp.json during conflict lookup', () => {
    const home = makeTempDir('osmat-mcp-badjson-home-');
    const osmatHome = makeTempDir('osmat-mcp-badjson-osmat-');
    const workspaceRoot = makeTempDir('osmat-mcp-badjson-ws-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeFileSync(join(osmatHome, 'mcp.json'), '{ invalid json', 'utf8');
    mkdirSync(join(workspaceRoot, '.Osmat'), { recursive: true });
    writeFileSync(join(workspaceRoot, '.Osmat', 'mcp.json'), '["not-an-object"]', 'utf8');

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        demo: { command: 'node', args: ['demo.mjs'] },
      },
    });

    const result = withClearedEnvMcp(() =>
      discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
        workspaceRoot,
      }),
    );

    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.conflict).toEqual({ global: false, workspace: false });
  });
});
