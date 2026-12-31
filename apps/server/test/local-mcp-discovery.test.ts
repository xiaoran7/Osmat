import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import {
  buildLocalMcpSourceDescriptors,
  discoverLocalMcpConfigs,
  importDiscoveredLocalMcpServers,
} from '../src/local-mcp-discovery.js';
import { disposeLocalMcpPool } from '../src/mcp-client.js';

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, homedir: vi.fn(os.homedir) };
});

const tempDirs: string[] = [];
const runningServers: OsmatServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

afterEach(async () => {
  disposeLocalMcpPool();
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('buildLocalMcpSourceDescriptors', () => {
  it('resolves all 10 config paths across macOS, Windows, and Linux', () => {
    const darwin = buildLocalMcpSourceDescriptors({
      homeDir: '/Users/example',
      env: {},
      platform: 'darwin',
    });
    expect(darwin).toHaveLength(10);
    const darwinById = new Map(darwin.map((d) => [d.id, d.path.replaceAll('\\', '/')]));
    expect(darwinById.get('claude-desktop')).toBe('/Users/example/Library/Application Support/Claude/claude_desktop_config.json');
    expect(darwinById.get('vscode')).toBe('/Users/example/Library/Application Support/Code/User/mcp.json');
    expect(darwinById.get('claude-code-user')).toBe('/Users/example/.claude.json');
    expect(darwinById.get('claude-code-mcp')).toBe('/Users/example/.claude/mcp.json');
    expect(darwinById.get('cursor')).toBe('/Users/example/.cursor/mcp.json');
    expect(darwinById.get('windsurf')).toBe('/Users/example/.codeium/windsurf/mcp_config.json');
    expect(darwinById.get('gemini-cli')).toBe('/Users/example/.gemini/settings.json');
    expect(darwinById.get('codex')).toBe('/Users/example/.codex/config.toml');
    expect(darwinById.get('opencode')).toBe('/Users/example/.config/opencode/opencode.json');
    expect(darwinById.get('qwen-code')).toBe('/Users/example/.qwen/settings.json');

    const win = buildLocalMcpSourceDescriptors({
      homeDir: 'C:\\Users\\example',
      env: { APPDATA: 'C:\\Users\\example\\AppData\\Roaming' },
      platform: 'win32',
    });
    const winById = new Map(win.map((d) => [d.id, d.path]));
    expect(winById.get('claude-desktop')).toContain('AppData');
    expect(winById.get('claude-desktop')).toContain('claude_desktop_config.json');
    expect(winById.get('vscode')).toContain('Code');
    expect(winById.get('vscode')).toContain('mcp.json');

    const linux = buildLocalMcpSourceDescriptors({
      homeDir: '/home/example',
      env: { XDG_CONFIG_HOME: '/home/example/.xdg', CODEX_HOME: '/home/example/.custom-codex' },
      platform: 'linux',
    });
    const linuxById = new Map(linux.map((d) => [d.id, d.path.replaceAll('\\', '/')]));
    expect(linuxById.get('claude-desktop')).toBe('/home/example/.xdg/Claude/claude_desktop_config.json');
    expect(linuxById.get('vscode')).toBe('/home/example/.xdg/Code/User/mcp.json');
    expect(linuxById.get('opencode')).toBe('/home/example/.xdg/opencode/opencode.json');
    expect(linuxById.get('codex')).toBe('/home/example/.custom-codex/config.toml');
  });
});

describe('discoverLocalMcpConfigs', () => {
  it('scans external configs, deduplicates by fingerprint, masks secrets, and skips malformed files', () => {
    const home = makeTempDir('osmat-disc-home-');
    const osmatHome = makeTempDir('osmat-disc-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    // Existing Osmat global config for conflict detection
    writeJson(join(osmatHome, 'mcp.json'), {
      mcpServers: {
        github: { command: 'npx', args: ['-y', '@old/github'] },
      },
    });

    // Claude Desktop (stdio with secret env)
    writeJson(join(home, '.config', 'Claude', 'claude_desktop_config.json'), {
      mcpServers: {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          env: { FS_TOKEN: 'super-secret-fs-value', MODE: 'ro' },
        },
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_very_secret_123' },
        },
      },
    });

    // Cursor has an identical fingerprint to Claude Desktop's filesystem (different env key order, should deduplicate)
    // plus an HTTP server with secret Authorization header
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'fs-dup': {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          env: { MODE: 'ro', FS_TOKEN: 'super-secret-fs-value' },
        },
        docs: {
          url: 'https://mcp.example.com/v1',
          headers: { Authorization: 'Bearer sk-top-secret-header', 'X-Org': 'osmat' },
        },
      },
    });

    // VS Code uses "servers" key
    writeJson(join(home, '.config', 'Code', 'User', 'mcp.json'), {
      servers: {
        'vscode-sql': { command: 'node', args: ['sql-mcp.mjs'] },
      },
    });

    // OpenCode uses "mcp" key with command array and environment map
    writeJson(join(home, '.config', 'opencode', 'opencode.json'), {
      mcp: {
        'oc-local': {
          type: 'local',
          command: ['uvx', 'mcp-server-git'],
          environment: { GIT_SECRET: 'oc-secret-val' },
        },
      },
    });

    // Codex uses TOML [mcp_servers.<name>]
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(
      join(home, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_docs]',
        'url = "https://codex-mcp.example.com/mcp"',
        '[mcp_servers.codex_docs.http_headers]',
        'Authorization = "Bearer codex-secret-token"',
        '',
      ].join('\n'),
      'utf8',
    );

    // Malformed Windsurf JSON should be skipped without failing the scan
    mkdirSync(join(home, '.codeium', 'windsurf'), { recursive: true });
    writeFileSync(join(home, '.codeium', 'windsurf', 'mcp_config.json'), '{ broken json', 'utf8');

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      const result = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('super-secret-fs-value');
      expect(serialized).not.toContain('ghp_very_secret_123');
      expect(serialized).not.toContain('sk-top-secret-header');
      expect(serialized).not.toContain('oc-secret-val');
      expect(serialized).not.toContain('codex-secret-token');

      const windsurfSummary = result.sources.find((s) => s.sourceId === 'windsurf');
      expect(windsurfSummary?.found).toBe(true);
      expect(windsurfSummary?.skippedMalformed).toBe(true);

      const byName = new Map(result.candidates.map((c) => [c.name, c]));
      expect(byName.has('fs-dup')).toBe(false); // Deduplicated against filesystem
      expect(byName.get('filesystem')?.envKeys).toEqual(['FS_TOKEN', 'MODE']);
      expect(byName.get('filesystem')?.conflict.global).toBe(false);
      expect(byName.get('filesystem')?.conflict.workspace).toBe(false);
      expect(byName.get('github')?.conflict.global).toBe(true);
      expect(byName.get('github')?.conflict.workspace).toBe(false);
      expect(byName.get('docs')?.headerKeys).toEqual(['Authorization', 'X-Org']);
      expect(byName.get('docs')?.transport).toBe('http');
      expect(byName.get('vscode-sql')?.sourceId).toBe('vscode');
      expect(byName.get('oc-local')?.command).toBe('uvx');
      expect(byName.get('oc-local')?.args).toEqual(['mcp-server-git']);
      expect(byName.get('oc-local')?.envKeys).toEqual(['GIT_SECRET']);
      expect(byName.get('codex_docs')?.url).toBe('https://codex-mcp.example.com/mcp');
      expect(byName.get('codex_docs')?.headerKeys).toEqual(['Authorization']);
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('falls back to Codex mcp.json when config.toml has only non-MCP settings and preserves TOML precedence when MCP servers exist', async () => {
    const home = makeTempDir('osmat-codex-fb-home-');
    const osmatHome = makeTempDir('osmat-codex-fb-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });

    // General Codex CLI settings with no [mcp_servers.*] entries
    writeFileSync(
      join(codexDir, 'config.toml'),
      ['model = "o3"', 'approval_policy = "on-request"', ''].join('\n'),
      'utf8',
    );
    writeJson(join(codexDir, 'mcp.json'), {
      mcpServers: {
        codex_json_srv: {
          command: 'npx',
          args: ['-y', '@example/codex-mcp'],
          env: { CODEX_API_TOKEN: 'codex-json-secret' },
          disabled: true,
        },
      },
    });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      // 1. Discovery falls back to mcp.json
      const fallbackDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const codexSummary = fallbackDisc.sources.find((s) => s.sourceId === 'codex');
      expect(codexSummary?.found).toBe(true);
      expect(codexSummary?.serverCount).toBe(1);
      expect(codexSummary?.skippedMalformed).toBeUndefined();
      const candidate = fallbackDisc.candidates.find((c) => c.sourceId === 'codex' && c.name === 'codex_json_srv');
      expect(candidate?.command).toBe('npx');
      expect(candidate?.envKeys).toEqual(['CODEX_API_TOKEN']);
      expect(JSON.stringify(fallbackDisc)).not.toContain('codex-json-secret');

      // 2. Import also reads from fallback mcp.json
      const imp = await importDiscoveredLocalMcpServers(
        {
          scope: 'global',
          selections: [{ sourceId: 'codex', serverName: 'codex_json_srv' }],
        },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(imp.ok).toBe(true);
      if (imp.ok) {
        expect(imp.imported).toEqual(['codex_json_srv']);
      }
      const saved = JSON.parse(readFileSync(join(osmatHome, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(saved.mcpServers.codex_json_srv?.env).toEqual({ CODEX_API_TOKEN: 'codex-json-secret' });

      // 3. When config.toml defines valid MCP servers, it takes precedence over mcp.json
      writeFileSync(
        join(codexDir, 'config.toml'),
        [
          'model = "o3"',
          '[mcp_servers.codex_toml_srv]',
          'url = "https://toml-precedence.example.com/mcp"',
          '',
        ].join('\n'),
        'utf8',
      );
      const precedenceDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const codexCandidates = precedenceDisc.candidates.filter((c) => c.sourceId === 'codex');
      expect(codexCandidates.map((c) => c.name)).toEqual(['codex_toml_srv']);

      // 4. config.toml with zero MCP servers + malformed mcp.json reports skippedMalformed: true
      writeFileSync(join(codexDir, 'config.toml'), 'model = "o3"\n', 'utf8');
      writeFileSync(join(codexDir, 'mcp.json'), '{ broken json', 'utf8');
      const malformedDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const malformedSummary = malformedDisc.sources.find((s) => s.sourceId === 'codex');
      expect(malformedSummary?.found).toBe(true);
      expect(malformedSummary?.serverCount).toBe(0);
      expect(malformedSummary?.skippedMalformed).toBe(true);

      // 5. config.toml with zero MCP servers + missing mcp.json reports found: true, serverCount: 0, not malformed
      rmSync(join(codexDir, 'mcp.json'));
      const emptyDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const emptySummary = emptyDisc.sources.find((s) => s.sourceId === 'codex');
      expect(emptySummary?.found).toBe(true);
      expect(emptySummary?.serverCount).toBe(0);
      expect(emptySummary?.skippedMalformed).toBeUndefined();
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('never lets legacy Codex mcp.json override TOML MCP declarations (disabled table, unrecognized syntax, or incomplete entries) in discovery and import', async () => {
    const home = makeTempDir('osmat-codex-decl-home-');
    const osmatHome = makeTempDir('osmat-codex-decl-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });

    writeJson(join(codexDir, 'mcp.json'), {
      mcpServers: {
        docs: { command: 'old-server' },
      },
    });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      // 1. Unrecognized [mcp_servers] inline-table declaration must skip with skippedMalformed: true (no fallback to old-server)
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers]', 'docs = { command = "new-server", enabled = false }', ''].join('\n'),
        'utf8',
      );
      const inlineDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const inlineSummary = inlineDisc.sources.find((s) => s.sourceId === 'codex');
      expect(inlineSummary?.found).toBe(true);
      expect(inlineSummary?.serverCount).toBe(0);
      expect(inlineSummary?.skippedMalformed).toBe(true);
      expect(inlineDisc.candidates.filter((c) => c.sourceId === 'codex')).toEqual([]);

      const inlineImp = await importDiscoveredLocalMcpServers(
        { scope: 'global', selections: [{ sourceId: 'codex', serverName: 'docs' }] },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(inlineImp.ok).toBe(false);
      if (!inlineImp.ok) expect(inlineImp.code).toBe('source_unreadable');

      // 2. Top-level unrecognized mcp_servers.* declaration also skips with skippedMalformed: true
      writeFileSync(
        join(codexDir, 'config.toml'),
        'mcp_servers.docs = { command = "new-server", enabled = false }\n',
        'utf8',
      );
      const topLevelDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const topLevelSummary = topLevelDisc.sources.find((s) => s.sourceId === 'codex');
      expect(topLevelSummary?.found).toBe(true);
      expect(topLevelSummary?.serverCount).toBe(0);
      expect(topLevelSummary?.skippedMalformed).toBe(true);
      expect(topLevelDisc.candidates.filter((c) => c.sourceId === 'codex')).toEqual([]);

      // 3. Recognized [mcp_servers.docs] with no command/url (normalizes to 0 entries) must not fall back to mcp.json
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers.docs]', 'enabled = false', ''].join('\n'),
        'utf8',
      );
      const incompleteDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const incompleteSummary = incompleteDisc.sources.find((s) => s.sourceId === 'codex');
      expect(incompleteSummary?.found).toBe(true);
      expect(incompleteSummary?.serverCount).toBe(0);
      expect(incompleteSummary?.skippedMalformed).toBeUndefined();
      expect(incompleteDisc.candidates.filter((c) => c.sourceId === 'codex')).toEqual([]);

      const incompleteImp = await importDiscoveredLocalMcpServers(
        { scope: 'global', selections: [{ sourceId: 'codex', serverName: 'docs' }] },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(incompleteImp.ok).toBe(false);
      if (!incompleteImp.ok) expect(incompleteImp.code).toBe('server_not_found');

      // 4. Recognized [mcp_servers.docs] with disabled=true takes precedence over enabled old-server in both discovery and import
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers.docs]', 'command = "new-server"', 'enabled = false', ''].join('\n'),
        'utf8',
      );
      const tableDisc = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const docsCandidate = tableDisc.candidates.find((c) => c.sourceId === 'codex' && c.name === 'docs');
      expect(docsCandidate?.command).toBe('new-server');
      expect(docsCandidate?.disabled).toBe(true);

      const tableImp = await importDiscoveredLocalMcpServers(
        { scope: 'global', selections: [{ sourceId: 'codex', serverName: 'docs' }] },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(tableImp.ok).toBe(true);
      if (tableImp.ok) expect(tableImp.imported).toEqual(['docs']);
      const saved = JSON.parse(readFileSync(join(osmatHome, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(saved.mcpServers.docs).toEqual({ command: 'new-server', disabled: true });
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('reports conflict.workspace as false when workspaceRoot is omitted and true only when workspace mcp.json defines the server', () => {
    const home = makeTempDir('osmat-ws-conflict-home-');
    const osmatHome = makeTempDir('osmat-ws-conflict-osmat-');
    const wsDir = makeTempDir('osmat-ws-conflict-ws-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(osmatHome, 'mcp.json'), {
      mcpServers: {
        global_only: { command: 'node', args: ['global.mjs'] },
      },
    });
    writeJson(join(wsDir, '.Osmat', 'mcp.json'), {
      mcpServers: {
        ws_only: { command: 'node', args: ['ws.mjs'] },
      },
    });
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        global_only: { command: 'node', args: ['ext-global.mjs'] },
        ws_only: { command: 'node', args: ['ext-ws.mjs'] },
      },
    });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      const withoutWs = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
      });
      const withoutWsByName = new Map(withoutWs.candidates.map((c) => [c.name, c]));
      expect(withoutWsByName.get('global_only')?.conflict).toEqual({ global: true, workspace: false });
      expect(withoutWsByName.get('ws_only')?.conflict).toEqual({ global: false, workspace: false });

      const withWs = discoverLocalMcpConfigs({
        homeDir: home,
        env,
        platform: 'linux',
        osmatHomeDir: osmatHome,
        workspaceRoot: wsDir,
      });
      const withWsByName = new Map(withWs.candidates.map((c) => [c.name, c]));
      expect(withWsByName.get('global_only')?.conflict).toEqual({ global: true, workspace: false });
      expect(withWsByName.get('ws_only')?.conflict).toEqual({ global: false, workspace: true });
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it.each([{ command: 'node' }, { url: 'https://example.com/mcp' }])('deduplicates %j by timeout across sources but keeps local aliases', (endpoint) => {
    const homeDir = makeTempDir('osmat-timeout-');
    const fast = { ...endpoint, timeoutMs: 3000 };
    const alias = { ...endpoint, timeout: 3000 };
    const slow = { ...endpoint, timeoutMs: 60000 };
    writeJson(join(homeDir, '.claude.json'), { mcpServers: { fast, alias } });
    writeJson(join(homeDir, '.cursor', 'mcp.json'), { mcpServers: { duplicate: alias, slow } });
    vi.stubEnv('OSMAT_MCP_CONFIG', join(homeDir, 'mcp.json'));
    try {
      const { candidates } = discoverLocalMcpConfigs({ homeDir, env: {} });
      expect(candidates.map((candidate) => candidate.name)).toEqual(['fast', 'alias', 'slow']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps multi-tenant stdio/http profiles and disabled variants distinct while deduplicating case-insensitive headers and masking secrets', () => {
    const home = makeTempDir('osmat-mt-home-');
    const osmatHome = makeTempDir('osmat-mt-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(home, '.config', 'Claude', 'claude_desktop_config.json'), {
      mcpServers: {
        'github-personal': { command: 'npx', args: ['-y', '@mcp/github'], env: { GITHUB_TOKEN: 'ghp_personal_secret' } },
        'github-work': { command: 'npx', args: ['-y', '@mcp/github'], env: { GITHUB_TOKEN: 'ghp_work_secret' } },
        'github-work-off': { command: 'npx', args: ['-y', '@mcp/github'], env: { GITHUB_TOKEN: 'ghp_work_secret' }, disabled: true },
        'tenant-a': { url: 'https://mcp.example.com/api', headers: { Authorization: 'Bearer secret-tenant-a', 'X-Tenant': 'a' } },
        'tenant-b': { url: 'https://mcp.example.com/api', headers: { Authorization: 'Bearer secret-tenant-b', 'X-Tenant': 'b' } },
        'tenant-a-off': { url: 'https://mcp.example.com/api', headers: { Authorization: 'Bearer secret-tenant-a', 'X-Tenant': 'a' }, disabled: true },
      },
    });
    // Cursor duplicates tenant-a with different header key casing and order -> should deduplicate
    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        'tenant-a-dup': { url: 'https://mcp.example.com/api', headers: { 'x-tenant': 'a', authorization: 'Bearer secret-tenant-a' } },
      },
    });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      const result = discoverLocalMcpConfigs({ homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain('ghp_personal_secret');
      expect(serialized).not.toContain('ghp_work_secret');
      expect(serialized).not.toContain('secret-tenant-a');
      expect(serialized).not.toContain('secret-tenant-b');

      const names = result.candidates.map((c) => c.name);
      expect(names).toEqual(['github-personal', 'github-work', 'github-work-off', 'tenant-a', 'tenant-b', 'tenant-a-off']);
      expect(result.candidates.find((c) => c.name === 'github-work-off')?.disabled).toBe(true);
      expect(result.candidates.find((c) => c.name === 'tenant-a-off')?.disabled).toBe(true);
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });

  it('parses Codex multi-line arrays and inline tables, round-trips secrets on import, and flags malformed MCP fields', async () => {
    const home = makeTempDir('osmat-codex-toml-home-');
    const osmatHome = makeTempDir('osmat-codex-toml-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };
    const codexDir = join(home, '.codex');
    mkdirSync(codexDir, { recursive: true });

    writeFileSync(
      join(codexDir, 'config.toml'),
      [
        '[other]',
        'ignored = { a = 1 }',
        '[mcp_servers.codex_cli]',
        'command = "npx"',
        'args = [ # multi-line args',
        '  "-y", # auto-yes',
        '  "@example/codex-cli",',
        ']',
        'env = { API_KEY = "k=1,2#3", "ALT_TOKEN" = \'lit=a,b#c\' } # inline comment',
        '[mcp_servers.codex_api]',
        'url = "https://codex-inline.example.com/mcp"',
        'http_headers = { Authorization = "Bearer tok=x,y#z", "X-Org" = "osmat" }',
        '',
      ].join('\n'),
      'utf8',
    );

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      const disc = discoverLocalMcpConfigs({ homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome });
      const serialized = JSON.stringify(disc);
      expect(serialized).not.toContain('k=1,2#3');
      expect(serialized).not.toContain('lit=a,b#c');
      expect(serialized).not.toContain('tok=x,y#z');

      const cli = disc.candidates.find((c) => c.sourceId === 'codex' && c.name === 'codex_cli');
      const api = disc.candidates.find((c) => c.sourceId === 'codex' && c.name === 'codex_api');
      expect(cli?.args).toEqual(['-y', '@example/codex-cli']);
      expect(cli?.envKeys).toEqual(['ALT_TOKEN', 'API_KEY']);
      expect(api?.headerKeys).toEqual(['Authorization', 'X-Org']);

      const imp = await importDiscoveredLocalMcpServers(
        {
          scope: 'global',
          selections: [
            { sourceId: 'codex', serverName: 'codex_cli' },
            { sourceId: 'codex', serverName: 'codex_api' },
          ],
        },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(imp.ok).toBe(true);
      const saved = JSON.parse(readFileSync(join(osmatHome, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(saved.mcpServers.codex_cli).toEqual({
        command: 'npx',
        args: ['-y', '@example/codex-cli'],
        env: { API_KEY: 'k=1,2#3', ALT_TOKEN: 'lit=a,b#c' },
      });
      expect(saved.mcpServers.codex_api).toEqual({
        url: 'https://codex-inline.example.com/mcp',
        headers: { Authorization: 'Bearer tok=x,y#z', 'X-Org': 'osmat' },
      });

      // Unclosed multi-line array must flag skippedMalformed: true
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers.broken_arr]', 'command = "npx"', 'args = [', '  "-y",', ''].join('\n'),
        'utf8',
      );
      const badArr = discoverLocalMcpConfigs({ homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome });
      expect(badArr.sources.find((s) => s.sourceId === 'codex')?.skippedMalformed).toBe(true);
      expect(badArr.candidates.filter((c) => c.sourceId === 'codex')).toEqual([]);

      // Malformed inline table must flag skippedMalformed: true
      writeFileSync(
        join(codexDir, 'config.toml'),
        ['[mcp_servers.broken_tbl]', 'command = "npx"', 'env = { API_KEY = broken }', ''].join('\n'),
        'utf8',
      );
      const badTbl = discoverLocalMcpConfigs({ homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome });
      expect(badTbl.sources.find((s) => s.sourceId === 'codex')?.skippedMalformed).toBe(true);
      expect(badTbl.candidates.filter((c) => c.sourceId === 'codex')).toEqual([]);
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

describe('importDiscoveredLocalMcpServers', () => {
  it('supports skip and overwrite conflict resolution, preserves secrets on disk, and rejects unknown sources or invalid entries', async () => {
    const home = makeTempDir('osmat-imp-home-');
    const osmatHome = makeTempDir('osmat-imp-osmat-');
    const env = { XDG_CONFIG_HOME: join(home, '.config') };

    writeJson(join(osmatHome, 'mcp.json'), {
      mcpServers: {
        existing: { command: 'node', args: ['old.mjs'], disabled: true },
      },
    });

    writeJson(join(home, '.cursor', 'mcp.json'), {
      mcpServers: {
        existing: { command: 'node', args: ['new.mjs'], env: { API_KEY: 'real-secret-value' }, disabled: true },
        fresh: { url: 'https://mcp.example.com/sse', headers: { Authorization: 'Bearer real-token' }, disabled: true },
        invalid: { command: 'node', url: 'https://ambiguous.example.com' },
      },
    });

    const prevEnvMcp = process.env.OSMAT_MCP_CONFIG;
    delete process.env.OSMAT_MCP_CONFIG;
    try {
      // 1. Unknown sourceId must be rejected
      const badSource = await importDiscoveredLocalMcpServers(
        { scope: 'global', selections: [{ sourceId: '/etc/passwd', serverName: 'x' }] },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(badSource.ok).toBe(false);
      if (!badSource.ok) {
        expect(badSource.code).toBe('unknown_source');
        expect(badSource.messageZh).toContain('不支持的 MCP 配置来源');
      }

      // 2. Invalid ambiguous entry must be rejected
      const badEntry = await importDiscoveredLocalMcpServers(
        { scope: 'global', selections: [{ sourceId: 'cursor', serverName: 'invalid' }] },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(badEntry.ok).toBe(false);
      if (!badEntry.ok) expect(badEntry.code).toBe('server_not_found');

      // 3. Import fresh + skip existing
      const firstImport = await importDiscoveredLocalMcpServers(
        {
          scope: 'global',
          selections: [
            { sourceId: 'cursor', serverName: 'existing', conflictAction: 'skip' },
            { sourceId: 'cursor', serverName: 'fresh' },
          ],
        },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(firstImport.ok).toBe(true);
      if (firstImport.ok) {
        expect(firstImport.saved).toBe(true);
        expect(firstImport.imported).toEqual(['fresh']);
        expect(firstImport.skipped).toEqual(['existing']);
        expect(firstImport.overwritten).toEqual([]);
      }
      const savedAfterFirst = JSON.parse(readFileSync(join(osmatHome, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(savedAfterFirst.mcpServers.existing?.args).toEqual(['old.mjs']);
      expect(savedAfterFirst.mcpServers.fresh?.headers).toEqual({ Authorization: 'Bearer real-token' });

      // 4. Overwrite existing
      const overwriteImport = await importDiscoveredLocalMcpServers(
        {
          scope: 'global',
          selections: [{ sourceId: 'cursor', serverName: 'existing', conflictAction: 'overwrite' }],
        },
        { homeDir: home, env, platform: 'linux', osmatHomeDir: osmatHome },
      );
      expect(overwriteImport.ok).toBe(true);
      if (overwriteImport.ok) {
        expect(overwriteImport.overwritten).toEqual(['existing']);
      }
      const savedAfterOverwrite = JSON.parse(readFileSync(join(osmatHome, 'mcp.json'), 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(savedAfterOverwrite.mcpServers.existing?.args).toEqual(['new.mjs']);
      expect(savedAfterOverwrite.mcpServers.existing?.env).toEqual({ API_KEY: 'real-secret-value' });
    } finally {
      if (prevEnvMcp !== undefined) process.env.OSMAT_MCP_CONFIG = prevEnvMcp;
    }
  });
});

describe('Local MCP Discovery & Import HTTP Routes', () => {
  it('serves GET /v1/mcp/local/discover and POST /v1/mcp/local/import with workspace enforcement', async () => {
    const fakeHome = makeTempDir('osmat-http-home-');
    const dataDir = makeTempDir('osmat-http-data-');
    const wsDir = makeTempDir('osmat-http-ws-');

    writeJson(join(fakeHome, '.cursor', 'mcp.json'), {
      mcpServers: {
        'cursor-http': {
          url: 'https://mcp.example.com/http',
          headers: { Authorization: 'Bearer http-route-secret' },
          disabled: true,
        },
      },
    });

    vi.mocked(homedir).mockReturnValue(fakeHome);
    vi.stubEnv('XDG_CONFIG_HOME', join(fakeHome, '.config'));
    vi.stubEnv('OSMAT_MCP_CONFIG', undefined);
    try {
      const server = createOsmatServer({
        dataDir,
        workspaceDir: wsDir,
        skipAdbProbe: true,
      });
      runningServers.push(server);
      const { url } = await server.start(0, '127.0.0.1');

      // Unregistered workspace is rejected
      const forbidden = await fetch(`${url}/v1/mcp/local/discover?workspacePath=${encodeURIComponent('/unregistered/ws')}`);
      expect(forbidden.status).toBe(403);

      // Discover returns masked candidate
      const discRes = await fetch(`${url}/v1/mcp/local/discover`);
      expect(discRes.status).toBe(200);
      const discText = await discRes.text();
      expect(discText).not.toContain('http-route-secret');
      const discJson = JSON.parse(discText) as {
        ok: boolean;
        candidates: Array<{ sourceId: string; name: string; headerKeys: string[] }>;
      };
      expect(discJson.ok).toBe(true);
      expect(discJson.candidates.some((c) => c.sourceId === 'cursor' && c.name === 'cursor-http' && c.headerKeys.includes('Authorization'))).toBe(true);

      // Unknown sourceId returns 400 with bilingual message
      const badRes = await fetch(`${url}/v1/mcp/local/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', selections: [{ sourceId: 'unknown', serverName: 'cursor-http' }] }),
      });
      expect(badRes.status).toBe(400);
      const badJson = await badRes.json() as { ok: boolean; error: string; messageZh: string };
      expect(badJson.ok).toBe(false);
      expect(badJson.error).toBe('unknown_source');
      expect(badJson.messageZh).toBeTruthy();

      // Valid import writes global mcp.json and returns refreshed status
      const impRes = await fetch(`${url}/v1/mcp/local/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'global', selections: [{ sourceId: 'cursor', serverName: 'cursor-http' }] }),
      });
      expect(impRes.status).toBe(200);
      const impJson = await impRes.json() as { ok: boolean; imported: string[]; servers: Array<{ name: string; status: string }> };
      expect(impJson.ok).toBe(true);
      expect(impJson.imported).toEqual(['cursor-http']);
      expect(impJson.servers.some((s) => s.name === 'cursor-http' && s.status === 'disabled')).toBe(true);
    } finally {
      vi.mocked(homedir).mockReset();
      vi.unstubAllEnvs();
    }
  });
});
