/**
 * Official Magpie ACP lifecycle isolation regression suite (`official-magpie-acp-lifecycle-isolation.test.ts`).
 * - Verifies O1 fail-closed lifecycle isolation on mid-flight `disable`, `PATCH /config` (`enabled: false`),
 *   `uninstall`, and `uninstall` + `install` (stale instance -> `409 MAGPIE_PLUGIN_INSTANCE_STALE`).
 * - Verifies draft-URL `POST /probe` remains allowed while disabled and fails closed on uninstall.
 * - Verifies `AbortSignal` cancellation and `SIGTERM`-ignoring child process-tree `SIGKILL` escalation.
 * - Uses strictly isolated loopback fixtures (zero `:3430` or production traffic).
 * Author: Tanner
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MagpieCloudError } from '@osmat/plugins';
import {
  createOsmatServer,
  invokeOfficialMagpieAcp,
  type OsmatServerHandle,
} from '../src/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForCondition(check: () => boolean, timeoutMs = 4_000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function readRecordedPids(pidFile: string): number[] {
  try {
    return readFileSync(pidFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function writeFakeAcpAdapterScript(dir: string, options: { pidFile: string; ignoreSigterm?: boolean; hangRpc?: boolean }): string {
  const scriptPath = join(dir, options.ignoreSigterm ? 'sigterm-ignoring-acp.mjs' : 'loopback-acp.mjs');
  const script = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

appendFileSync(${JSON.stringify(options.pidFile)}, String(process.pid) + '\\n', 'utf8');
${options.ignoreSigterm ? "process.on('SIGTERM', () => {});" : ''}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    respond({ protocolVersion: '1.0', serverInfo: { name: 'magpie-fixture', version: '1.0.0' } });
    return;
  }
  if (${options.hangRpc ? 'true' : 'false'}) {
    setInterval(() => {}, 60_000);
    return;
  }
  const headers = process.env.MAGPIE_API_KEY ? { Authorization: 'Bearer ' + process.env.MAGPIE_API_KEY } : {};
  if (msg.method === 'agenthub/probe') {
    try {
      const res = await fetch(process.env.MAGPIE_HEALTH_URL, { headers });
      respond({ available: res.ok, version: '1.0.0', status: res.status });
    } catch (err) {
      respond({ available: false, error: String(err) });
    }
    return;
  }
  if (msg.method === 'agenthub/models') {
    try {
      const res = await fetch(process.env.MAGPIE_MODELS_URL, { headers });
      const data = await res.json();
      respond({ models: Array.isArray(data.data) ? data.data : [] });
    } catch (err) {
      respond({ models: [], error: String(err) });
    }
  }
});
`;
  writeFileSync(scriptPath, script.trimStart(), 'utf8');
  return scriptPath;
}

describe('Official Magpie ACP lifecycle isolation', () => {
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

  async function startOfficialServer(options: {
    dataDir: string;
    workspaceDir: string;
    adapterPath: string;
    fetchImpl: typeof fetch;
  }): Promise<{ srv: OsmatServerHandle; url: string }> {
    const srv = createOsmatServer({
      port: 0,
      dataDir: options.dataDir,
      workspaceDir: options.workspaceDir,
      skipAdbProbe: true,
      autoStartRunner: false,
      magpieAdapterMode: 'official-acp',
      magpieOfficialAdapterPath: options.adapterPath,
      fetchImpl: options.fetchImpl,
    });
    servers.push(srv);
    const { url } = await srv.start(0, '127.0.0.1');
    return { srv, url };
  }

  async function installAndConfigure(url: string, baseUrl: string): Promise<void> {
    const installRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true }),
    });
    expect(installRes.status).toBe(200);
    const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: true, reusePrimaryEndpoint: false, baseUrl }),
    });
    expect(patchRes.status).toBe(200);
  }

  it('aborts in-flight GET /models and POST /probe on lifecycle disable and reaps ACP child', async () => {
    const dir = makeDir('osmat-acp-disable-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile });

    let enteredCount = 0;
    let releaseFirstLatch: (() => void) | null = null;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirstLatch = resolve;
    });

    const slowFetch: typeof fetch = (async (_input, init) => {
      enteredCount += 1;
      if (enteredCount === 1) releaseFirstLatch?.();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
      return new Response(JSON.stringify({ data: [{ id: 'stale-model' }] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { url } = await startOfficialServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      adapterPath,
      fetchImpl: slowFetch,
    });
    await installAndConfigure(url, 'https://magpie-disable.example.com');

    const modelsPromise = fetch(`${url}/v1/plugins/magpie/models`);
    await firstEntered;

    const disableRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST' });
    expect(disableRes.status).toBe(200);

    const modelsRes = await modelsPromise;
    expect(modelsRes.status).toBe(403);
    const modelsBody = (await modelsRes.json()) as { ok: boolean; code: string; error: string };
    expect(modelsBody.ok).toBe(false);
    expect(modelsBody.code).toBe('MAGPIE_PLUGIN_DISABLED');

    const pids = readRecordedPids(pidFile);
    expect(pids.length).toBeGreaterThan(0);
    await waitForCondition(() => pids.every((pid) => !isProcessAlive(pid)));

    // Re-enable and verify mid-flight disable also aborts POST /probe (without draft baseUrl)
    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/enable`, { method: 'POST' })).status).toBe(200);
    let probeEnteredResolve: (() => void) | null = null;
    const probeEntered = new Promise<void>((resolve) => {
      probeEnteredResolve = resolve;
    });
    const prevEntered = enteredCount;
    const probePromise = fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({}),
    });
    await waitForCondition(() => {
      if (enteredCount > prevEntered) {
        probeEnteredResolve?.();
        return true;
      }
      return false;
    });
    await probeEntered;

    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/disable`, { method: 'POST' })).status).toBe(200);
    const probeRes = await probePromise;
    expect(probeRes.status).toBe(403);
    expect(((await probeRes.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_DISABLED');

    const allPids = readRecordedPids(pidFile);
    await waitForCondition(() => allPids.every((pid) => !isProcessAlive(pid)));
  });

  it('aborts in-flight GET /models when PATCH /config sets enabled: false', async () => {
    const dir = makeDir('osmat-acp-patch-disable-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile });

    let enteredResolve: (() => void) | null = null;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    const slowFetch: typeof fetch = (async (_input, init) => {
      enteredResolve?.();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
      return new Response(JSON.stringify({ data: [{ id: 'stale-model' }] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const { url } = await startOfficialServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      adapterPath,
      fetchImpl: slowFetch,
    });
    await installAndConfigure(url, 'https://magpie-patch.example.com');

    const modelsPromise = fetch(`${url}/v1/plugins/magpie/models`);
    await entered;

    const patchRes = await fetch(`${url}/v1/plugins/magpie/config`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    expect(((await patchRes.json()) as { config: { enabled: boolean } }).config.enabled).toBe(false);

    const modelsRes = await modelsPromise;
    expect(modelsRes.status).toBe(403);
    expect(((await modelsRes.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_DISABLED');

    const pids = readRecordedPids(pidFile);
    expect(pids.length).toBeGreaterThan(0);
    await waitForCondition(() => pids.every((pid) => !isProcessAlive(pid)));
  });

  it('aborts in-flight GET /models on uninstall with 404 MAGPIE_PLUGIN_NOT_INSTALLED', async () => {
    const dir = makeDir('osmat-acp-uninstall-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile });

    let enteredResolve: (() => void) | null = null;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });

    const slowFetch: typeof fetch = (async (_input, init) => {
      enteredResolve?.();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
      return new Response(JSON.stringify({ data: [{ id: 'stale-model' }] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const { url } = await startOfficialServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      adapterPath,
      fetchImpl: slowFetch,
    });
    await installAndConfigure(url, 'https://magpie-uninstall.example.com');

    const modelsPromise = fetch(`${url}/v1/plugins/magpie/models`);
    await entered;

    const uninstallRes = await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, { method: 'POST' });
    expect(uninstallRes.status).toBe(200);

    const modelsRes = await modelsPromise;
    expect(modelsRes.status).toBe(404);
    expect(((await modelsRes.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');

    const pids = readRecordedPids(pidFile);
    expect(pids.length).toBeGreaterThan(0);
    await waitForCondition(() => pids.every((pid) => !isProcessAlive(pid)));
  });

  it('returns 409 MAGPIE_PLUGIN_INSTANCE_STALE on uninstall + install without affecting the new instance', async () => {
    const dir = makeDir('osmat-acp-reinstall-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile });

    let oldEnteredResolve: (() => void) | null = null;
    const oldEntered = new Promise<void>((resolve) => {
      oldEnteredResolve = resolve;
    });

    const routeAwareFetch: typeof fetch = (async (input, init) => {
      const target = String(input);
      if (target.includes('instance-old.example.com')) {
        oldEnteredResolve?.();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
        return new Response(JSON.stringify({ data: [{ id: 'old-model' }] }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ data: [{ id: 'fresh-instance-model' }] }), {
        status: 200,
        headers: JSON_HEADERS,
      });
    }) as typeof fetch;

    const { srv, url } = await startOfficialServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      adapterPath,
      fetchImpl: routeAwareFetch,
    });
    await installAndConfigure(url, 'https://instance-old.example.com');

    const staleModelsPromise = fetch(`${url}/v1/plugins/magpie/models`);
    await oldEntered;

    // Uninstall and immediately reinstall in the same tick so the aborted stale request
    // observes the replacement store instance (409 MAGPIE_PLUGIN_INSTANCE_STALE).
    srv.magpieLifecycle.uninstall();
    srv.magpieLifecycle.install({ enabled: true });
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/config`, {
          method: 'PATCH',
          headers: JSON_HEADERS,
          body: JSON.stringify({
            enabled: true,
            reusePrimaryEndpoint: false,
            baseUrl: 'https://instance-new.example.com',
          }),
        })
      ).status,
    ).toBe(200);

    const [staleRes, freshRes] = await Promise.all([
      staleModelsPromise,
      fetch(`${url}/v1/plugins/magpie/models`),
    ]);

    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_INSTANCE_STALE');

    expect(freshRes.status).toBe(200);
    const freshBody = (await freshRes.json()) as { ok: boolean; count: number; models: Array<{ id: string }> };
    expect(freshBody.ok).toBe(true);
    expect(freshBody.count).toBe(1);
    expect(freshBody.models[0]?.id).toBe('fresh-instance-model');

    const pids = readRecordedPids(pidFile);
    await waitForCondition(() => pids.every((pid) => !isProcessAlive(pid)));
  });

  it('preserves draft-URL POST /probe while disabled and fails closed with 404 if uninstalled mid-flight', async () => {
    const dir = makeDir('osmat-acp-draft-probe-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile });

    let blockDraft = false;
    let draftEnteredResolve: (() => void) | null = null;
    const draftEntered = new Promise<void>((resolve) => {
      draftEnteredResolve = resolve;
    });

    const draftFetch: typeof fetch = (async (input, init) => {
      const target = String(input);
      if (blockDraft) {
        draftEnteredResolve?.();
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 10_000);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new DOMException('Aborted', 'AbortError'));
            },
            { once: true },
          );
        });
      }
      if (target.endsWith('/api/hello')) {
        return new Response(JSON.stringify({ service: 'magpie', version: '1.0.0' }), { status: 200, headers: JSON_HEADERS });
      }
      return new Response(JSON.stringify({ data: [{ id: 'draft-model' }] }), { status: 200, headers: JSON_HEADERS });
    }) as typeof fetch;

    const { url } = await startOfficialServer({
      dataDir: join(dir, 'data'),
      workspaceDir: join(dir, 'ws'),
      adapterPath,
      fetchImpl: draftFetch,
    });
    // Installed but disabled
    expect(
      (
        await fetch(`${url}/v1/plugins/magpie/lifecycle/install`, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(200);

    const okDraftRes = await fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://draft-probe.example.com' }),
    });
    expect(okDraftRes.status).toBe(200);
    expect(((await okDraftRes.json()) as { ok: boolean }).ok).toBe(true);

    blockDraft = true;
    const racingDraftPromise = fetch(`${url}/v1/plugins/magpie/probe`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ baseUrl: 'https://draft-probe.example.com' }),
    });
    await draftEntered;

    expect((await fetch(`${url}/v1/plugins/magpie/lifecycle/uninstall`, { method: 'POST' })).status).toBe(200);
    const racingDraftRes = await racingDraftPromise;
    expect(racingDraftRes.status).toBe(404);
    expect(((await racingDraftRes.json()) as { code: string }).code).toBe('MAGPIE_PLUGIN_NOT_INSTALLED');
  });

  it('rejects pre-aborted signals immediately and escalates SIGKILL on SIGTERM-ignoring children for abort and timeout', async () => {
    const dir = makeDir('osmat-acp-sigkill-');
    const pidFile = join(dir, 'pids.txt');
    const adapterPath = writeFakeAcpAdapterScript(dir, { pidFile, ignoreSigterm: true, hangRpc: true });

    // 1. Pre-aborted signal rejects immediately without spawning any process
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      invokeOfficialMagpieAcp({
        adapterEntryPath: adapterPath,
        baseUrl: 'https://magpie-abort.example.com',
        methods: ['agenthub/models'],
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({
      name: 'MagpieCloudError',
      errorCode: 'MAGPIE_ACP_ABORTED',
    });
    expect(readRecordedPids(pidFile)).toEqual([]);

    // 2. Abort on a SIGTERM-ignoring ACP child escalates to SIGKILL via killProcessTreeSafe
    const abortController = new AbortController();
    const abortInvocation = invokeOfficialMagpieAcp({
      adapterEntryPath: adapterPath,
      baseUrl: 'https://magpie-abort.example.com',
      methods: ['agenthub/models'],
      timeoutMs: 5_000,
      signal: abortController.signal,
    });
    await waitForCondition(() => readRecordedPids(pidFile).length >= 1);
    const abortPid = readRecordedPids(pidFile)[0]!;
    abortController.abort();

    await expect(abortInvocation).rejects.toSatisfy(
      (err: unknown) => err instanceof MagpieCloudError && err.errorCode === 'MAGPIE_ACP_ABORTED',
    );
    await waitForCondition(() => !isProcessAlive(abortPid));

    // 3. Timeout on a SIGTERM-ignoring ACP child escalates to SIGKILL via killProcessTreeSafe
    const timeoutInvocation = invokeOfficialMagpieAcp({
      adapterEntryPath: adapterPath,
      baseUrl: 'https://magpie-timeout.example.com',
      methods: ['agenthub/models'],
      timeoutMs: 500,
    });
    await waitForCondition(() => readRecordedPids(pidFile).length >= 2);
    const timeoutPid = readRecordedPids(pidFile)[1]!;

    await expect(timeoutInvocation).rejects.toSatisfy(
      (err: unknown) => err instanceof MagpieCloudError && err.errorCode === 'MAGPIE_ACP_TIMEOUT',
    );
    await waitForCondition(() => !isProcessAlive(timeoutPid));
  });
});
