/**
 * Isolated regression tests for keyed single-flight & FIFO serialized `autoBindToGateway` queue
 * and target-matched `gateway-sync.json` persistence.
 * Author: Tanner
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import { readRunnerGatewayHintFromDir } from '../src/osmat-home.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';
import {
  buildRunnerBindKey,
  doesBindOutcomeMatchTarget,
  type DesktopRunnerStatus,
  type RunnerBindOutcome,
} from '../src/runner-status-probe.js';

const tempDirs: string[] = [];

function createTempRunnerEnv() {
  const root = mkdtempSync(join(tmpdir(), 'osmat-bind-queue-'));
  tempDirs.push(root);
  const osmatRunnerDir = join(root, 'osmat-runner');
  const legacyDir = join(root, 'legacy-agenthub');
  return { root, osmatRunnerDir, legacyDir };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStatusStub(): DesktopRunnerStatus {
  return {
    state: 'managed_running',
    running: true,
    managedByOsmat: true,
    supervisedBy: 'osmat-server',
    binaryFound: true,
    binaryName: 'osmat-runner',
    binaryPath: '/usr/local/bin/osmat-runner',
    port: 4200,
    consoleUrl: 'http://127.0.0.1:4200',
    deviceId: 'dev-local-1',
    deviceName: 'Workstation',
    boundGateway: 'https://hub.example.test',
    remoteConnected: true,
    configDir: '/tmp/runner',
    configSource: 'osmat-home',
    unifiedHomeActive: true,
    legacyMigrationAvailable: false,
    pid: 1234,
    lastError: null,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('AgentHubRunnerSidecarManager keyed autoBindToGateway queue', () => {
  it('runs concurrent Account A and Account B binds sequentially in FIFO order and writes matching authFingerprint', async () => {
    const { root, osmatRunnerDir, legacyDir } = createTempRunnerEnv();
    const bindRequests: Array<{ gateway: string; bindingCode: string }> = [];
    const firstBindStarted = createDeferred<void>();
    const releaseFirstBind = createDeferred<void>();
    let activeBindCount = 0;
    let maxConcurrentBinds = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/status')) {
        return new Response(JSON.stringify({ type: 'status', remote_connected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/')) {
        return new Response('<html><meta data-csrf="csrf_token_1234567890"></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        });
      }
      if (url.endsWith('/api/device/bind')) {
        activeBindCount += 1;
        maxConcurrentBinds = Math.max(maxConcurrentBinds, activeBindCount);
        const body = JSON.parse(String(init?.body ?? '{}')) as { gateway: string; binding_code: string };
        bindRequests.push({ gateway: body.gateway, bindingCode: body.binding_code });
        if (bindRequests.length === 1) {
          firstBindStarted.resolve();
          await releaseFirstBind.promise;
        }
        activeBindCount -= 1;
        return new Response(JSON.stringify({ binding: { device_id: `dev-${body.binding_code}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      port: 45911,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl,
    });

    const pA = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_ACCOUNT_A', {
      authFingerprint: 'fp_account_a',
    });
    await firstBindStarted.promise;

    const pB = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_ACCOUNT_B', {
      authFingerprint: 'fp_account_b',
    });

    // While Account A is still in flight, Account B must wait in the FIFO queue
    await new Promise((r) => setTimeout(r, 15));
    expect(bindRequests).toEqual([{ gateway: 'https://hub.example.test', bindingCode: 'CODE_ACCOUNT_A' }]);

    releaseFirstBind.resolve();
    const [resA, resB] = await Promise.all([pA, pB]);

    expect(maxConcurrentBinds).toBe(1);
    expect(bindRequests).toEqual([
      { gateway: 'https://hub.example.test', bindingCode: 'CODE_ACCOUNT_A' },
      { gateway: 'https://hub.example.test', bindingCode: 'CODE_ACCOUNT_B' },
    ]);
    expect(resA).toMatchObject({
      ok: true,
      deviceId: 'dev-CODE_ACCOUNT_A',
      boundGateway: 'https://hub.example.test',
      authFingerprint: 'fp_account_a',
    });
    expect(resB).toMatchObject({
      ok: true,
      deviceId: 'dev-CODE_ACCOUNT_B',
      boundGateway: 'https://hub.example.test',
      authFingerprint: 'fp_account_b',
    });
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir)).toEqual({
      gatewayUrl: 'https://hub.example.test',
      authFingerprint: 'fp_account_b',
    });
  });

  it('does not poison gateway-sync.json when a queued Account B bind fails after Account A succeeds', async () => {
    const { root, osmatRunnerDir, legacyDir } = createTempRunnerEnv();
    const firstBindStarted = createDeferred<void>();
    const releaseFirstBind = createDeferred<void>();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/status')) {
        return new Response(JSON.stringify({ type: 'status', remote_connected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/')) {
        return new Response('', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_token_1234567890' } });
      }
      if (url.endsWith('/api/device/bind')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { binding_code: string };
        if (body.binding_code === 'CODE_ACCOUNT_A') {
          firstBindStarted.resolve();
          await releaseFirstBind.promise;
          return new Response(JSON.stringify({ binding: { device_id: 'dev-a' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'INVALID_BINDING_CODE', message: 'Binding code expired' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      port: 45912,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl,
    });

    const pA = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_ACCOUNT_A', {
      authFingerprint: 'fp_account_a',
    });
    await firstBindStarted.promise;
    const pB = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_ACCOUNT_B', {
      authFingerprint: 'fp_account_b',
    });
    releaseFirstBind.resolve();

    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(false);
    expect(resB.error).toBe('INVALID_BINDING_CODE');
    expect(readRunnerGatewayHintFromDir(osmatRunnerDir)).toEqual({
      gatewayUrl: 'https://hub.example.test',
      authFingerprint: 'fp_account_a',
    });
  });

  it('coalesces concurrent identical-key calls once across normalized gateway URLs and serializes distinct forceRebind flags', async () => {
    const { root, osmatRunnerDir, legacyDir } = createTempRunnerEnv();
    const bindCodes: string[] = [];
    const firstBindStarted = createDeferred<void>();
    const releaseFirstBind = createDeferred<void>();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/status')) {
        return new Response(JSON.stringify({ type: 'status', remote_connected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/')) {
        return new Response('', { status: 200, headers: { 'x-agenthub-csrf': 'csrf_token_1234567890' } });
      }
      if (url.endsWith('/api/device/bind')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { binding_code: string };
        bindCodes.push(body.binding_code);
        if (bindCodes.length === 1) {
          firstBindStarted.resolve();
          await releaseFirstBind.promise;
        }
        return new Response(JSON.stringify({ binding: { device_id: `dev-${body.binding_code}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const sidecar = new AgentHubRunnerSidecarManager({
      port: 45913,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl,
    });

    const p1 = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_1', {
      authFingerprint: 'fp_same',
      forceRebind: false,
    });
    await firstBindStarted.promise;

    // Identical normalized key -> coalesces with p1
    const p2 = sidecar.autoBindToGateway('  HTTPS://Hub.Example.TEST/// ', 'CODE_2', {
      authFingerprint: ' fp_same ',
      forceRebind: false,
    });

    // Distinct forceRebind flag -> queued after p1
    const p3 = sidecar.autoBindToGateway('https://hub.example.test', 'CODE_FORCE', {
      authFingerprint: 'fp_same',
      forceRebind: true,
    });

    releaseFirstBind.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(bindCodes).toEqual(['CODE_1', 'CODE_FORCE']);
    expect(r1).toBe(r2);
    expect(r1.deviceId).toBe('dev-CODE_1');
    expect(r3.deviceId).toBe('dev-CODE_FORCE');
  });

  it('normalizes bind keys and validates outcome targets strictly via doesBindOutcomeMatchTarget', () => {
    expect(buildRunnerBindKey('HTTPS://Hub.Example.TEST/', { authFingerprint: ' fp_1 ', forceRebind: false })).toBe(
      buildRunnerBindKey('https://hub.example.test', { authFingerprint: 'fp_1' }),
    );
    expect(buildRunnerBindKey('https://hub.example.test', { authFingerprint: 'fp_1', forceRebind: true })).not.toBe(
      buildRunnerBindKey('https://hub.example.test', { authFingerprint: 'fp_1', forceRebind: false }),
    );

    const okOutcome: RunnerBindOutcome = {
      ok: true,
      deviceId: 'dev-1',
      boundGateway: 'https://hub.example.test/',
      authFingerprint: 'fp_a',
      status: makeStatusStub(),
    };
    expect(doesBindOutcomeMatchTarget(okOutcome, 'HTTPS://Hub.Example.Test', 'fp_a')).toBe(true);
    expect(doesBindOutcomeMatchTarget(okOutcome, 'https://hub.example.test', 'fp_b')).toBe(false);
    expect(doesBindOutcomeMatchTarget(okOutcome, 'https://other.example.test', 'fp_a')).toBe(false);
    expect(doesBindOutcomeMatchTarget({ ...okOutcome, ok: false }, 'https://hub.example.test', 'fp_a')).toBe(false);
    expect(doesBindOutcomeMatchTarget({ ...okOutcome, authFingerprint: undefined }, 'https://hub.example.test', 'fp_a')).toBe(false);
    expect(doesBindOutcomeMatchTarget({ ...okOutcome, authFingerprint: undefined }, 'https://hub.example.test')).toBe(true);
  });

  it('returns alreadyBound with matching authFingerprint when identity, binding, and gateway-sync already match', async () => {
    const { root, osmatRunnerDir, legacyDir } = createTempRunnerEnv();
    const sidecar = new AgentHubRunnerSidecarManager({
      port: 45914,
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: async () =>
        new Response(JSON.stringify({ type: 'status', remote_connected: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    sidecar.syncGatewayHint('https://hub.example.test', 'fp_existing');
    const existingIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify(existingIdentity));
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({ gateway: 'https://hub.example.test', device_id: existingIdentity.device_id, registered: true }),
    );

    const res = await sidecar.autoBindToGateway('https://hub.example.test', 'UNUSED_CODE', {
      authFingerprint: 'fp_existing',
    });
    expect(res.ok).toBe(true);
    expect(res.alreadyBound).toBe(true);
    expect(res.authFingerprint).toBe('fp_existing');
    expect(doesBindOutcomeMatchTarget(res, 'https://hub.example.test', 'fp_existing')).toBe(true);
  });
});
