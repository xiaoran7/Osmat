/**
 * Integration and unit tests for versioned JSON config backup & previewed restore
 * (`GET /v1/config/backup`, `POST /v1/config/restore`).
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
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
  const runnerDir = makeTempDir('osmat-runner-iso-');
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

describe('versioned config backup and previewed restore', () => {
  it('redacts all secrets by default, excludes memory files, and exports raw secrets only on includeSecrets=true', async () => {
    const dataDir = makeTempDir('osmat-backup-src-');
    const wsDir = makeTempDir('osmat-backup-ws-');
    const { inst, baseUrl } = await startIsolatedServer(dataDir, wsDir);

    // Seed product settings with secrets + multiple model profiles
    inst.productStore.updateSettings({
      startInstruction: 'Prefer concise answers.',
      defaultHarnessMode: 'omo-guarded',
      defaultExecutionPlane: 'hybrid-auto',
      agentHubBaseUrl: 'https://hub.example.test',
      agentHubToken: 'ah_secret_token_987654',
      agentHubCfClientId: 'cf-client-id-1',
      agentHubCfClientSecret: 'cf_secret_value_abcdef',
      modelProfilePatches: [
        {
          id: 'prof_openai',
          name: 'OpenAI Primary',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-openai-live-secret-1111',
          defaultModelId: 'gpt-5',
        },
        {
          id: 'prof_anthropic',
          name: 'Anthropic Backup',
          presetId: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'sk-ant-live-secret-2222',
          defaultModelId: 'claude-sonnet-4-6',
        },
      ],
      activeModelProfileId: 'prof_openai',
    });
    await inst.productStore.flush();

    // Seed global mcp.json with sensitive env & headers
    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_TOKEN: 'ghp_superSecretToken123456',
              LOG_LEVEL: 'info',
            },
          },
          remoteDocs: {
            url: 'https://docs.example.test/mcp',
            headers: {
              Authorization: 'Bearer live-mcp-bearer-token',
              'X-Custom-Mode': 'readonly',
            },
          },
        },
      }, null, 2),
      'utf8',
    );

    // Seed global command
    mkdirSync(join(dataDir, 'commands'), { recursive: true });
    writeFileSync(
      join(dataDir, 'commands', 'release-check.md'),
      '---\ndescription: Run release checks\n---\nVerify changelog and run tests.\n',
      'utf8',
    );

    // Seed private memory files that MUST NEVER be exported
    inst.productStore.mutateMemory({
      action: 'add',
      target: 'MEMORY.md',
      content: 'PRIVATE_MEMORY_SECRET_ENTRY',
    });
    inst.productStore.mutateMemory({
      action: 'add',
      target: 'USER.md',
      content: 'PRIVATE_USER_PROFILE_ENTRY',
    });

    // 1) Default GET /v1/config/backup MUST redact all secrets
    const redactedRes = await fetch(`${baseUrl}/v1/config/backup`);
    expect(redactedRes.status).toBe(200);
    expect(redactedRes.headers.get('cache-control')).toContain('no-store');
    const redactedText = await redactedRes.text();
    expect(redactedText).not.toContain('sk-openai-live-secret-1111');
    expect(redactedText).not.toContain('sk-ant-live-secret-2222');
    expect(redactedText).not.toContain('ah_secret_token_987654');
    expect(redactedText).not.toContain('cf_secret_value_abcdef');
    expect(redactedText).not.toContain('ghp_superSecretToken123456');
    expect(redactedText).not.toContain('live-mcp-bearer-token');
    expect(redactedText).not.toContain('PRIVATE_MEMORY_SECRET_ENTRY');
    expect(redactedText).not.toContain('PRIVATE_USER_PROFILE_ENTRY');

    const redacted = JSON.parse(redactedText) as OsmatConfigBackupBundle;
    expect(redacted.$schema).toBe(OSMAT_BACKUP_SCHEMA);
    expect(redacted.schemaVersion).toBe(OSMAT_BACKUP_SCHEMA_VERSION);
    expect(redacted.secretsIncluded).toBe(false);
    expect(redacted.settings.upstreamApiKey).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.settings.agentHubToken).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.settings.agentHubCfClientSecret).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.settings.modelProfiles[0]?.apiKey).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.mcpServers.github?.env?.GITHUB_TOKEN).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.mcpServers.github?.env?.LOG_LEVEL).toBe('info');
    expect(redacted.mcpServers.remoteDocs?.headers?.Authorization).toBe(REDACTED_SECRET_PLACEHOLDER);
    expect(redacted.mcpServers.remoteDocs?.headers?.['X-Custom-Mode']).toBe('readonly');
    expect(redacted.commands).toEqual([
      { id: 'release-check', description: 'Run release checks', body: 'Verify changelog and run tests.' },
    ]);

    // 2) Opt-in GET /v1/config/backup?includeSecrets=true includes raw secrets
    const fullRes = await fetch(`${baseUrl}/v1/config/backup?includeSecrets=true`);
    expect(fullRes.status).toBe(200);
    const full = (await fullRes.json()) as OsmatConfigBackupBundle;
    expect(full.secretsIncluded).toBe(true);
    expect(full.settings.upstreamApiKey).toBe('sk-openai-live-secret-1111');
    expect(full.settings.agentHubToken).toBe('ah_secret_token_987654');
    expect(full.settings.agentHubCfClientSecret).toBe('cf_secret_value_abcdef');
    expect(full.settings.modelProfiles[1]?.apiKey).toBe('sk-ant-live-secret-2222');
    expect(full.mcpServers.github?.env?.GITHUB_TOKEN).toBe('ghp_superSecretToken123456');
    expect(full.mcpServers.remoteDocs?.headers?.Authorization).toBe('Bearer live-mcp-bearer-token');
  });

  it('supports dry-run preview with zero writes, merge mode preserving local secrets, and replace mode', async () => {
    const dataDir = makeTempDir('osmat-restore-dst-');
    const wsDir = makeTempDir('osmat-restore-ws-');
    const { inst, baseUrl } = await startIsolatedServer(dataDir, wsDir);

    // Existing local state with active credentials and extra local items
    inst.productStore.updateSettings({
      startInstruction: 'Old instruction',
      agentHubBaseUrl: 'https://hub.example.test',
      agentHubToken: 'local_hub_token_keep_me',
      agentHubCfClientSecret: 'local_cf_secret_keep_me',
      modelProfilePatches: [
        {
          id: 'prof_openai',
          name: 'Local OpenAI',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-local-keep-openai-key',
          defaultModelId: 'gpt-4.1',
        },
        {
          id: 'prof_local_only',
          name: 'Local Ollama',
          presetId: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          defaultModelId: 'qwen3',
        },
      ],
      activeModelProfileId: 'prof_openai',
    });
    await inst.productStore.flush();

    writeFileSync(
      join(dataDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: { GITHUB_TOKEN: 'ghp_local_keep_token', LOG_LEVEL: 'warn' },
          },
          localOnlyMcp: {
            command: 'node',
            args: ['local.js'],
          },
        },
      }, null, 2),
      'utf8',
    );
    mkdirSync(join(dataDir, 'commands'), { recursive: true });
    writeFileSync(join(dataDir, 'commands', 'local-cmd.md'), 'Local only command\n', 'utf8');

    const incomingRedactedBundle: OsmatConfigBackupBundle = {
      $schema: OSMAT_BACKUP_SCHEMA,
      schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
      exportedAt: '2026-12-25T00:00:00.000Z',
      serverVersion: '2.11.2',
      secretsIncluded: false,
      settings: {
        startInstruction: 'Restored instruction',
        defaultModelId: 'gpt-5',
        defaultHarnessMode: 'omo-dag',
        defaultExecutionPlane: 'hybrid-auto',
        upstreamBaseUrl: 'https://api.openai.com/v1',
        upstreamApiKey: REDACTED_SECRET_PLACEHOLDER,
        modelProfiles: [
          {
            id: 'prof_openai',
            name: 'OpenAI Updated',
            presetId: 'openai',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: REDACTED_SECRET_PLACEHOLDER,
            defaultModelId: 'gpt-5',
          },
          {
            id: 'prof_deepseek',
            name: 'DeepSeek',
            presetId: 'deepseek',
            baseUrl: 'https://api.deepseek.com',
            apiKey: REDACTED_SECRET_PLACEHOLDER,
            defaultModelId: 'deepseek-chat',
          },
        ],
        activeModelProfileId: 'prof_openai',
        agentHubBaseUrl: 'https://hub.example.test',
        agentHubToken: REDACTED_SECRET_PLACEHOLDER,
        agentHubCookie: '',
        agentHubCfClientId: 'cf-new',
        agentHubCfClientSecret: REDACTED_SECRET_PLACEHOLDER,
        sidebarPages: ['chat', 'prompts'],
        smartPcActiveMute: false,
        fcmEnabled: true,
        notificationsEnabled: true,
        autoApprove: {
          readFiles: true,
          editFiles: true,
          safeCommands: false,
          networkRequests: true,
          mcpTools: true,
        },
      },
      mcpServers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          env: { GITHUB_TOKEN: REDACTED_SECRET_PLACEHOLDER, LOG_LEVEL: 'debug' },
        },
      },
      commands: [
        { id: 'deploy-check', description: 'Deploy checklist', body: 'Check staging before prod.' },
      ],
    };

    const configBeforeDryRun = readFileSync(join(dataDir, 'config.json'), 'utf8');
    const mcpBeforeDryRun = readFileSync(join(dataDir, 'mcp.json'), 'utf8');

    // 1) Dry-run preview makes zero writes
    const dryRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: incomingRedactedBundle, dryRun: true, mode: 'merge' }),
    });
    expect(dryRes.status).toBe(200);
    const dryJson = (await dryRes.json()) as {
      ok: boolean;
      applied: boolean;
      preview: {
        summary: {
          modelProfiles: { added: number; updated: number; unchanged: number; removed: number };
          mcpServers: { added: number; updated: number; unchanged: number; removed: number };
          commands: { added: number; updated: number; unchanged: number; removed: number };
        };
        redactedFields: string[];
      };
    };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.applied).toBe(false);
    expect(dryJson.preview.summary.modelProfiles).toEqual({ added: 1, updated: 1, unchanged: 1, removed: 0 });
    expect(dryJson.preview.summary.mcpServers).toEqual({ added: 0, updated: 1, unchanged: 1, removed: 0 });
    expect(dryJson.preview.summary.commands).toEqual({ added: 1, updated: 0, unchanged: 1, removed: 0 });
    expect(dryJson.preview.redactedFields.length).toBeGreaterThan(0);
    expect(readFileSync(join(dataDir, 'config.json'), 'utf8')).toBe(configBeforeDryRun);
    expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe(mcpBeforeDryRun);
    expect(existsSync(join(dataDir, 'commands', 'deploy-check.md'))).toBe(false);

    // 2) Apply in merge mode -> preserves existing local secrets and unmentioned items
    const mergeRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: incomingRedactedBundle, dryRun: false, mode: 'merge' }),
    });
    expect(mergeRes.status).toBe(200);
    const afterMerge = inst.productStore.getSettings();
    expect(afterMerge.startInstruction).toBe('Restored instruction');
    expect(afterMerge.defaultHarnessMode).toBe('omo-dag');
    expect(afterMerge.upstreamApiKey).toBe('sk-local-keep-openai-key');
    expect(afterMerge.agentHubToken).toBe('local_hub_token_keep_me');
    expect(afterMerge.agentHubCfClientSecret).toBe('local_cf_secret_keep_me');
    expect(afterMerge.modelProfiles?.map((p) => p.id).sort()).toEqual(['prof_deepseek', 'prof_local_only', 'prof_openai']);
    expect(afterMerge.modelProfiles?.find((p) => p.id === 'prof_openai')?.apiKey).toBe('sk-local-keep-openai-key');
    expect(afterMerge.modelProfiles?.find((p) => p.id === 'prof_deepseek')?.apiKey).toBe('');

    const mergedMcp = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    expect(mergedMcp.mcpServers.github?.env?.GITHUB_TOKEN).toBe('ghp_local_keep_token');
    expect(mergedMcp.mcpServers.github?.env?.LOG_LEVEL).toBe('debug');
    expect(mergedMcp.mcpServers.localOnlyMcp).toBeDefined();
    expect(existsSync(join(dataDir, 'commands', 'local-cmd.md'))).toBe(true);
    expect(existsSync(join(dataDir, 'commands', 'deploy-check.md'))).toBe(true);

    // 3) Apply in replace mode -> removes unmentioned items and never writes literal [REDACTED]
    const replaceRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bundle: incomingRedactedBundle, dryRun: false, mode: 'replace' }),
    });
    expect(replaceRes.status).toBe(200);
    const afterReplace = inst.productStore.getSettings();
    expect(afterReplace.modelProfiles?.map((p) => p.id).sort()).toEqual(['prof_deepseek', 'prof_openai']);
    expect(afterReplace.upstreamApiKey).toBe('');
    expect(afterReplace.agentHubToken).toBe('');
    const replacedMcp = JSON.parse(readFileSync(join(dataDir, 'mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    expect(replacedMcp.mcpServers.localOnlyMcp).toBeUndefined();
    expect(replacedMcp.mcpServers.github?.env?.GITHUB_TOKEN).toBe('');
    expect(existsSync(join(dataDir, 'commands', 'local-cmd.md'))).toBe(false);
    expect(existsSync(join(dataDir, 'commands', 'deploy-check.md'))).toBe(true);
  });

  it('rejects malformed, unsupported, Magpie :3430, bad slug, >32 profile, and oversized bundles without touching disk', async () => {
    const dataDir = makeTempDir('osmat-invalid-dst-');
    const wsDir = makeTempDir('osmat-invalid-ws-');
    const { inst, baseUrl } = await startIsolatedServer(dataDir, wsDir);

    inst.productStore.updateSettings({
      startInstruction: 'Intact instruction',
      upstreamBaseUrl: 'https://api.openai.com/v1',
      upstreamApiKey: 'sk-intact-key',
    });
    await inst.productStore.flush();
    writeFileSync(join(dataDir, 'mcp.json'), '{\n  "mcpServers": {}\n}\n', 'utf8');
    mkdirSync(join(dataDir, 'commands'), { recursive: true });
    writeFileSync(join(dataDir, 'commands', 'keep.md'), 'Keep me\n', 'utf8');

    const configSnap = readFileSync(join(dataDir, 'config.json'), 'utf8');
    const mcpSnap = readFileSync(join(dataDir, 'mcp.json'), 'utf8');
    const cmdSnap = readFileSync(join(dataDir, 'commands', 'keep.md'), 'utf8');

    // Malformed JSON
    const badJsonRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bundle": {broken',
    });
    expect(badJsonRes.status).toBe(400);

    // Unsupported schemaVersion
    const badVerRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        mode: 'replace',
        bundle: { $schema: OSMAT_BACKUP_SCHEMA, schemaVersion: 99, settings: {}, mcpServers: {}, commands: [] },
      }),
    });
    expect(badVerRes.status).toBe(400);

    // Magpie control plane port :3430 blocked in settings and MCP URLs
    const magpiePortRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        mode: 'merge',
        bundle: {
          $schema: OSMAT_BACKUP_SCHEMA,
          schemaVersion: 1,
          settings: { upstreamBaseUrl: 'http://127.0.0.1:3430/v1', modelProfiles: [] },
          mcpServers: { badMcp: { url: 'http://127.0.0.1:3430/mcp' } },
          commands: [],
        },
      }),
    });
    expect(magpiePortRes.status).toBe(400);
    const magpieErr = (await magpiePortRes.json()) as { issues: Array<{ code: string }> };
    expect(magpieErr.issues.some((i) => i.code === 'FORBIDDEN_CONTROL_PLANE_PORT')).toBe(true);

    // Invalid command slug (path traversal)
    const badSlugRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        mode: 'merge',
        bundle: {
          $schema: OSMAT_BACKUP_SCHEMA,
          schemaVersion: 1,
          settings: { modelProfiles: [] },
          mcpServers: {},
          commands: [{ id: '../escape', description: 'bad', body: 'bad' }],
        },
      }),
    });
    expect(badSlugRes.status).toBe(400);

    // Too many profiles (> 32)
    const tooManyProfiles = Array.from({ length: 33 }, (_, i) => ({
      id: `p_${i}`,
      name: `P${i}`,
      presetId: 'custom',
      baseUrl: 'https://api.example.test/v1',
      apiKey: '',
      defaultModelId: 'm',
    }));
    const tooManyRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dryRun: false,
        mode: 'replace',
        bundle: {
          $schema: OSMAT_BACKUP_SCHEMA,
          schemaVersion: 1,
          settings: { modelProfiles: tooManyProfiles },
          mcpServers: {},
          commands: [],
        },
      }),
    });
    expect(tooManyRes.status).toBe(400);

    // Oversized body (> 1 MiB)
    const oversizedRes = await fetch(`${baseUrl}/v1/config/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pad: 'x'.repeat(1_100_000) }),
    });
    expect(oversizedRes.status).toBe(413);

    // Disk and ProductStore remain completely untouched
    expect(inst.productStore.getSettings().startInstruction).toBe('Intact instruction');
    expect(inst.productStore.getSettings().upstreamApiKey).toBe('sk-intact-key');
    expect(readFileSync(join(dataDir, 'config.json'), 'utf8')).toBe(configSnap);
    expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe(mcpSnap);
    expect(readFileSync(join(dataDir, 'commands', 'keep.md'), 'utf8')).toBe(cmdSnap);
  });
});
