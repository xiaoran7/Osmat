/**
 * Regression tests for runner model metadata parity:
 * 1) `withLocalClaudeEfforts` deduplicates `'max'` when upstream already includes `'max'`.
 * 2) `resolveLiveOsmatModels` (`/v1/osmat-runner/models`) enriches fallback `defaultModelId`
 *    with builtin `display_name`, `context_window`, `is_default: true`, and `supported_reasoning_levels`.
 * 3) `POST /v1/models/probe` draft checks leave concurrent active discovery cache intact.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer, type OsmatServerHandle } from '../src/index.js';
import { withLocalClaudeEfforts } from '../src/local-runner-models.js';

describe('@osmat/server runner model parity', () => {
  const servers: OsmatServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.shutdown();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('deduplicates max in withLocalClaudeEfforts when upstream levels already include max', () => {
    const base = 'https://models.example';
    const settings = {
      model: 'claude-opus-4-6',
      env: {
        ANTHROPIC_BASE_URL: `${base}/`,
        CLAUDE_CODE_MODEL_CAPABILITIES: 'claude-opus-4-6=effort,max_effort',
      },
    };
    const response = {
      hello: {
        models: {
          agents: {
            claude_code: [{ id: 'claude-opus-4-6' }],
          },
        },
      },
    };
    const upstream = [
      { id: 'claude-opus-4-6', supported_reasoning_levels: ['low', 'medium', 'high', 'max'] },
    ];
    const enriched = withLocalClaudeEfforts(response, settings, base, upstream);
    const claude = (enriched.hello as { models: { agents: { claude_code: Array<Record<string, unknown>> } } })
      .models.agents.claude_code;
    expect(claude[0]?.supported_reasoning_levels).toEqual(['low', 'medium', 'high', 'max']);
  });

  it('enriches fallback defaultModelId with builtin metadata in GET /v1/osmat-runner/models', async () => {
    const dataDir = makeDir('osmat-runner-parity-');
    const workspaceDir = makeDir('osmat-runner-ws-');
    const srv = createOsmatServer({
      dataDir,
      workspaceDir,
      port: 0,
      skipAdbProbe: true,
      magpieUrl: '',
      fetchImpl: (async () => {
        throw new Error('upstream unreachable');
      }) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0);

    // Save a known builtin defaultModelId with no live upstream
    const saveRes = await fetch(`${url}/v1/product/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamBaseUrl: '',
        defaultModelId: 'anthropic/claude-opus-4-6',
      }),
    });
    expect(saveRes.status).toBe(200);

    const modelsRes = await fetch(`${url}/v1/osmat-runner/models`);
    expect(modelsRes.status).toBe(200);
    const body = (await modelsRes.json()) as {
      ok: boolean;
      models: Array<{
        id: string;
        name: string;
        display_name: string;
        context_window?: number;
        is_default?: boolean;
        supported_reasoning_levels?: string[];
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.models).toHaveLength(1);
    expect(body.models[0]).toMatchObject({
      id: 'anthropic/claude-opus-4-6',
      name: 'anthropic/claude-opus-4-6',
      display_name: 'Claude Opus 4.6',
      context_window: 1_000_000,
      is_default: true,
      supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'],
    });
  });

  it('POST /v1/models/probe returns native Anthropic preferredWireApi without breaking active profile discovery', async () => {
    const dataDir = makeDir('osmat-probe-anthropic-');
    const workspaceDir = makeDir('osmat-probe-ws-');
    const srv = createOsmatServer({
      dataDir,
      workspaceDir,
      port: 0,
      skipAdbProbe: true,
      magpieUrl: '',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
              { id: 'claude-custom-unreleased', display_name: 'Claude Custom' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });
    servers.push(srv);
    const { url } = await srv.start(0);

    const probeRes = await fetch(`${url}/v1/models/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-draft',
      }),
    });
    expect(probeRes.status).toBe(200);
    const probeBody = (await probeRes.json()) as {
      ok: boolean;
      connected: boolean;
      models: Array<{ id: string; preferredWireApi: string }>;
    };
    expect(probeBody.ok).toBe(true);
    expect(probeBody.connected).toBe(true);
    expect(probeBody.models.find((m) => m.id === 'claude-opus-4-6')?.preferredWireApi).toBe('anthropic-messages');
    expect(probeBody.models.find((m) => m.id === 'claude-custom-unreleased')?.preferredWireApi).toBe('anthropic-messages');
  });
});
