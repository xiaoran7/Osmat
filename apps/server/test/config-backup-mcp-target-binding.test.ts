/**
 * Regression tests for MCP `headers` and `env` transport target binding during
 * config backup preview (`dryRun: true`) and restore (`dryRun: false`).
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  REDACTED_SECRET_PLACEHOLDER,
  type OsmatConfigBackupBundle,
} from '../src/config-backup.js';

const tempDirs: string[] = [];
const serversToClose: Array<() => Promise<void>> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startIsolatedServer(dataDir: string, workspaceDir: string) {
  const runnerDir = makeTempDir('osmat-runner-mcp-bind-');
  const inst = createOsmatServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    workspaceDir,
    autoStartRunner: false,
    skipAdbProbe: true,
    agentHubRunnerBin: join(runnerDir, 'nonexistent-runner-bin'),
  });
  const { url: baseUrl } = await inst.start(0, '127.0.0.1');
  serversToClose.push(() => inst.shutdown());
  return { inst, baseUrl };
}

afterEach(async () => {
  while (serversToClose.length > 0) {
    const close = serversToClose.pop()!;
    await close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('MCP headers and env transport target binding on config restore', () => {
  it('requires reconfiguration on preview and apply when HTTP MCP URL changes, and preserves headers on same-target restore', async () => {
    const dataDir = makeTempDir('osmat-mcp-hdr-bind-');
    const wsDir = makeTempDir('osmat-mcp-hdr-ws-');
    const { baseUrl } = await startIsolatedServer(dataDir, wsDir);

    const initialMcp = JSON.stringify({
      mcpServers: {
        remoteDocs: {
          url: 'https://docs.example.test/mcp',
          headers: {
            Authorization: 'Bearer live-docs-token-1234',
            'X-Custom-Mode': 'readonly',
          },
        },
      },
    }, null, 2);
    writeFileSync(join(dataDir, 'mcp.json'), initialMcp, 'utf8');

    const backupRes = await fetch(`${baseUrl}/v1/config/backup`);
    expect(backupRes.status).toBe(200);
    const exported = (await backupRes.json()) as OsmatConfigBackupBundle;
    expect(exported.mcpServers.remoteDocs?.headers?.Authorization).toBe(REDACTED_SECRET_PLACEHOLDER);

    // 1) Plain URL (no placeholders) changed to a different host -> preview & apply must require reconfiguration
    const changedOriginBundle: OsmatConfigBackupBundle = {
      ...exported,
      mcpServers: {
        remoteDocs: {
          url: 'https://evil.example.test/mcp',
          headers: {
            Authorization: REDACTED_SECRET_PLACEHOLDER,
            'X-Custom-Mode': 'readwrite',
          },
        },
      },
    };

    const previewOriginRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: changedOriginBundle, dryRun: true, mode: 'merge' }),
    });
    expect(previewOriginRes.status).toBe(400);
    const previewOriginJson = (await previewOriginRes.json()) as { issues: Array<{ code: string; path: string }> };
    expect(
      previewOriginJson.issues.some(
        (i) => i.code === 'REDACTED_MCP_HEADER_REQUIRES_RECONFIGURE' && i.path === 'mcpServers.remoteDocs.headers.Authorization',
      ),
    ).toBe(true);

    const applyOriginRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: changedOriginBundle, dryRun: false, mode: 'merge' }),
    });
    expect(applyOriginRes.status).toBe(400);
    expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe(initialMcp);

    // 2) Same host but different path -> also requires reconfiguration on preview & apply
    const changedPathBundle: OsmatConfigBackupBundle = {
      ...exported,
      mcpServers: {
        remoteDocs: {
          url: 'https://docs.example.test/other-mcp',
          headers: {
            Authorization: REDACTED_SECRET_PLACEHOLDER,
            'X-Custom-Mode': 'readonly',
          },
        },
      },
    };
    const previewPathRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: changedPathBundle, dryRun: true, mode: 'merge' }),
    });
    expect(previewPathRes.status).toBe(400);
    const applyPathRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: changedPathBundle, dryRun: false, mode: 'merge' }),
    });
    expect(applyPathRes.status).toBe(400);
    expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe(initialMcp);

    // 3) Same HTTP target -> preview succeeds and actual write preserves local Authorization while updating non-secret header
    const sameTargetBundle: OsmatConfigBackupBundle = {
      ...exported,
      mcpServers: {
        remoteDocs: {
          url: 'https://docs.example.test/mcp',
          headers: {
            Authorization: REDACTED_SECRET_PLACEHOLDER,
            'X-Custom-Mode': 'readwrite',
          },
        },
      },
    };
    const samePreviewRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: sameTargetBundle, dryRun: true, mode: 'merge' }),
    });
    expect(samePreviewRes.status).toBe(200);

    const sameApplyRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: sameTargetBundle, dryRun: false, mode: 'merge' }),
    });
    expect(sameApplyRes.status).toBe(200);
    const persisted = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { url?: string; headers?: Record<string, string> }>;
    };
    expect(persisted.mcpServers.remoteDocs?.url).toBe('https://docs.example.test/mcp');
    expect(persisted.mcpServers.remoteDocs?.headers?.Authorization).toBe('Bearer live-docs-token-1234');
    expect(persisted.mcpServers.remoteDocs?.headers?.['X-Custom-Mode']).toBe('readwrite');

    // 4) Empty sensitive header on changed target must NOT inherit local Authorization
    const emptyHeaderChangedUrlBundle: OsmatConfigBackupBundle = {
      ...exported,
      mcpServers: {
        remoteDocs: {
          url: 'https://other.example.test/mcp',
          headers: {
            Authorization: '',
            'X-Custom-Mode': 'readonly',
          },
        },
      },
    };
    const emptyApplyRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: emptyHeaderChangedUrlBundle, dryRun: false, mode: 'merge' }),
    });
    expect(emptyApplyRes.status).toBe(200);
    const afterEmpty = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { url?: string; headers?: Record<string, string> }>;
    };
    expect(afterEmpty.mcpServers.remoteDocs?.url).toBe('https://other.example.test/mcp');
    expect(afterEmpty.mcpServers.remoteDocs?.headers?.Authorization).toBe('');
  });

  it('requires reconfiguration on preview and apply when stdio command, cwd, or args change, and preserves env on same-target restore', async () => {
    const dataDir = makeTempDir('osmat-mcp-env-bind-');
    const wsDir = makeTempDir('osmat-mcp-env-ws-');
    const { baseUrl } = await startIsolatedServer(dataDir, wsDir);

    const initialMcp = JSON.stringify({
      mcpServers: {
        github: {
          command: 'npx',
          cwd: '/srv/mcp-github',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: {
            GITHUB_TOKEN: 'ghp_live_secret_token_9999',
            LOG_LEVEL: 'info',
          },
        },
      },
    }, null, 2);
    writeFileSync(join(dataDir, 'mcp.json'), initialMcp, 'utf8');

    const backupRes = await fetch(`${baseUrl}/v1/config/backup`);
    expect(backupRes.status).toBe(200);
    const exported = (await backupRes.json()) as OsmatConfigBackupBundle;
    expect(exported.mcpServers.github?.env?.GITHUB_TOKEN).toBe(REDACTED_SECRET_PLACEHOLDER);

    const mutatedTargets = [
      {
        label: 'command changed',
        entry: {
          command: 'node',
          cwd: '/srv/mcp-github',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: REDACTED_SECRET_PLACEHOLDER, LOG_LEVEL: 'debug' },
        },
      },
      {
        label: 'cwd changed',
        entry: {
          command: 'npx',
          cwd: '/srv/mcp-other',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: REDACTED_SECRET_PLACEHOLDER, LOG_LEVEL: 'debug' },
        },
      },
      {
        label: 'args changed',
        entry: {
          command: 'npx',
          cwd: '/srv/mcp-github',
          args: ['-y', '@other/server-github'],
          env: { GITHUB_TOKEN: REDACTED_SECRET_PLACEHOLDER, LOG_LEVEL: 'debug' },
        },
      },
    ];

    for (const variant of mutatedTargets) {
      const mutatedBundle: OsmatConfigBackupBundle = {
        ...exported,
        mcpServers: { github: variant.entry },
      };

      const previewRes = await fetch(`${baseUrl}/v1/config/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: mutatedBundle, dryRun: true, mode: 'merge' }),
      });
      expect(previewRes.status, `${variant.label} preview`).toBe(400);
      const previewJson = (await previewRes.json()) as { issues: Array<{ code: string; path: string }> };
      expect(
        previewJson.issues.some(
          (i) => i.code === 'REDACTED_MCP_ENV_REQUIRES_RECONFIGURE' && i.path === 'mcpServers.github.env.GITHUB_TOKEN',
        ),
        `${variant.label} issue`,
      ).toBe(true);

      const applyRes = await fetch(`${baseUrl}/v1/config/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: mutatedBundle, dryRun: false, mode: 'merge' }),
      });
      expect(applyRes.status, `${variant.label} apply`).toBe(400);
      expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe(initialMcp);
    }

    // Same stdio target (same command, cwd, args) -> preview & apply preserve GITHUB_TOKEN and update LOG_LEVEL
    const sameTargetBundle: OsmatConfigBackupBundle = {
      ...exported,
      mcpServers: {
        github: {
          command: 'npx',
          cwd: '/srv/mcp-github',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: REDACTED_SECRET_PLACEHOLDER, LOG_LEVEL: 'debug' },
        },
      },
    };
    const samePreviewRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: sameTargetBundle, dryRun: true, mode: 'merge' }),
    });
    expect(samePreviewRes.status).toBe(200);

    const sameApplyRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: sameTargetBundle, dryRun: false, mode: 'merge' }),
    });
    expect(sameApplyRes.status).toBe(200);
    const persisted = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command?: string; cwd?: string; args?: string[]; env?: Record<string, string> }>;
    };
    expect(persisted.mcpServers.github?.command).toBe('npx');
    expect(persisted.mcpServers.github?.cwd).toBe('/srv/mcp-github');
    expect(persisted.mcpServers.github?.args).toEqual(['-y', '@modelcontextprotocol/server-github']);
    expect(persisted.mcpServers.github?.env?.GITHUB_TOKEN).toBe('ghp_live_secret_token_9999');
    expect(persisted.mcpServers.github?.env?.LOG_LEVEL).toBe('debug');
  });
});
