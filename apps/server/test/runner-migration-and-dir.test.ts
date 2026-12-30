/**
 * Focused regression tests for atomic legacy runner JSON validation and exact `OSMAT_RUNNER_DIR` propagation.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  migrateLegacyRunnerConfigToDir,
  readRunnerGatewayHintFromDir,
  syncRunnerGatewayHintToDir,
} from '../src/osmat-home.js';
import { AgentHubRunnerSidecarManager, createOsmatServer } from '../src/index.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

describe('@osmat/server atomic legacy runner JSON validation and exact OSMAT_RUNNER_DIR propagation', () => {
  const tempDirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const writeWithMtime = (filePath: string, content: string, offsetMs: number): void => {
    writeFileSync(filePath, content, 'utf8');
    const ts = new Date(Date.now() + offsetMs);
    utimesSync(filePath, ts, ts);
  };

  it('never overwrites an existing valid identity.json with newer truncated or conflicting legacy JSON, while still refreshing newer valid device.json and binding.json atomically', async () => {
    const root = makeTmp('osmat-atomic-id-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const canonicalIdentity = makeSyntheticRunnerIdentity();
    const otherIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify(canonicalIdentity), 'utf8');
    writeFileSync(join(osmatRunnerDir, 'device.json'), JSON.stringify({ device_name: 'Old-PC' }), 'utf8');
    writeFileSync(join(osmatRunnerDir, 'binding.json'), JSON.stringify({ server: 'https://old.example.test' }), 'utf8');

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    // 1. Newer truncated / non-object legacy JSON must be rejected and never trigger legacyMigrationAvailable
    writeWithMtime(join(legacyDir, 'identity.json'), '{"device_id":', 5_000);
    writeWithMtime(join(legacyDir, 'device.json'), '[]', 5_000);
    writeWithMtime(join(legacyDir, 'binding.json'), '   \n', 5_000);

    const statusCorrupt = await sidecar.getStatus(true);
    expect(statusCorrupt.deviceId).toBe(canonicalIdentity.device_id);
    expect(statusCorrupt.deviceName).toBe('Old-PC');
    expect(statusCorrupt.boundGateway).toBe('https://old.example.test');
    expect(statusCorrupt.unifiedHomeActive).toBe(true);
    expect(statusCorrupt.legacyMigrationAvailable).toBe(false);

    const migCorrupt = sidecar.migrateLegacyConfig();
    expect(migCorrupt.migratedFiles).toEqual([]);
    expect(migCorrupt.skippedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);
    expect(JSON.parse(readFileSync(join(osmatRunnerDir, 'identity.json'), 'utf8'))).toEqual(canonicalIdentity);

    // 2. Newer valid legacy identity.json with a DIFFERENT device_id must STILL never overwrite canonical identity.json
    writeWithMtime(join(legacyDir, 'identity.json'), JSON.stringify(otherIdentity), 10_000);
    const statusConflict = await sidecar.getStatus(true);
    expect(statusConflict.deviceId).toBe(canonicalIdentity.device_id);
    expect(statusConflict.legacyMigrationAvailable).toBe(false);

    const migConflict = sidecar.migrateLegacyConfig();
    expect(migConflict.migratedFiles).toEqual([]);
    expect(migConflict.skippedFiles).toContain('identity.json');
    expect(JSON.parse(readFileSync(join(osmatRunnerDir, 'identity.json'), 'utf8'))).toEqual(canonicalIdentity);

    // 3. Same-device newer valid device.json and binding.json still refresh atomically and preserve status reporting
    writeWithMtime(join(legacyDir, 'identity.json'), JSON.stringify(canonicalIdentity), 15_000);
    writeWithMtime(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Renamed-PC' }), 15_000);
    writeWithMtime(join(legacyDir, 'binding.json'), JSON.stringify({ server: 'https://new.example.test' }), 15_000);

    const statusDrifted = await sidecar.getStatus(true);
    expect(statusDrifted.deviceId).toBe(canonicalIdentity.device_id);
    expect(statusDrifted.deviceName).toBe('Renamed-PC');
    expect(statusDrifted.boundGateway).toBe('https://new.example.test');
    expect(statusDrifted.legacyMigrationAvailable).toBe(true);

    const migRefreshed = sidecar.migrateLegacyConfig();
    expect(migRefreshed.migratedFiles).toEqual(['device.json', 'binding.json']);
    expect(migRefreshed.skippedFiles).toEqual(['identity.json']);
    expect(readdirSync(osmatRunnerDir).some((name) => name.includes('.tmp.'))).toBe(false);

    const statusSynced = await sidecar.getStatus(true);
    expect(statusSynced.deviceId).toBe(canonicalIdentity.device_id);
    expect(statusSynced.deviceName).toBe('Renamed-PC');
    expect(statusSynced.boundGateway).toBe('https://new.example.test');
    expect(statusSynced.legacyMigrationAvailable).toBe(false);
  });

  it('stores all migrated files and gateway-sync.json inside a custom OSMAT_RUNNER_DIR whose basename is not runner without creating a sibling runner/ directory', async () => {
    const root = makeTmp('osmat-custom-dir-');
    const customRunnerDir = join(root, 'isolated-state');
    const siblingRunnerDir = join(root, 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(legacyDir, { recursive: true });

    const customIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(customIdentity), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Custom-Host' }), 'utf8');
    writeFileSync(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ server: 'https://custom.example.test', device_id: customIdentity.device_id, registered: true }),
      'utf8',
    );

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      osmatRunnerDir: customRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    const migrated = sidecar.migrateLegacyConfig();
    expect(migrated.targetDir).toBe(customRunnerDir);
    expect(migrated.migratedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);

    sidecar.syncGatewayHint('https://custom.example.test/', 'fp-custom-1234');
    expect(readRunnerGatewayHintFromDir(customRunnerDir)).toEqual({
      gatewayUrl: 'https://custom.example.test',
      authFingerprint: 'fp-custom-1234',
    });

    const confirmed = sidecar.hasConfirmedBindingFor('https://custom.example.test', 'fp-custom-1234');
    expect(confirmed.bound).toBe(true);
    expect(confirmed.deviceId).toBe(customIdentity.device_id);

    for (const file of ['identity.json', 'device.json', 'binding.json', 'gateway-sync.json']) {
      expect(existsSync(join(customRunnerDir, file))).toBe(true);
    }
    expect(existsSync(siblingRunnerDir)).toBe(false);

    // Direct helper round-trip check
    const directRes = migrateLegacyRunnerConfigToDir(customRunnerDir, legacyDir);
    expect(directRes.targetDir).toBe(customRunnerDir);
    expect(directRes.migratedFiles).toEqual([]);
    syncRunnerGatewayHintToDir(customRunnerDir, 'https://direct.example.test', 'fp-direct');
    expect(readRunnerGatewayHintFromDir(customRunnerDir)?.gatewayUrl).toBe('https://direct.example.test');
    expect(existsSync(siblingRunnerDir)).toBe(false);
  });

  it('skips cross-device legacy binding.json and device.json while keeping hasConfirmedBindingFor valid and allowing same-device or empty-home migration', async () => {
    const root = makeTmp('osmat-cross-dev-');
    const osmatRunnerDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const osmatIdentity = makeSyntheticRunnerIdentity();
    const legacyIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(osmatRunnerDir, 'identity.json'), JSON.stringify(osmatIdentity), 'utf8');
    writeFileSync(join(osmatRunnerDir, 'device.json'), JSON.stringify({ device_id: osmatIdentity.device_id, device_name: 'Osmat-PC' }), 'utf8');
    writeFileSync(
      join(osmatRunnerDir, 'binding.json'),
      JSON.stringify({
        device_id: osmatIdentity.device_id,
        server: 'https://hub.example.test',
        registered: true,
        preferred_gateways: ['https://tailnet.example.test:3443'],
      }),
      'utf8',
    );

    const sidecar = new AgentHubRunnerSidecarManager({
      defaultWorkspaceRoot: root,
      osmatRunnerDir,
      agentHubHomeDir: legacyDir,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    // 1. Newer legacy files with explicit mismatched device_id / deviceId must be ignored and skipped
    writeWithMtime(join(legacyDir, 'device.json'), JSON.stringify({ deviceId: legacyIdentity.device_id, device_name: 'Legacy-PC' }), 5_000);
    writeWithMtime(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ device_id: legacyIdentity.device_id, server: 'https://legacy.example.test', registered: true }),
      5_000,
    );

    const statusExplicit = await sidecar.getStatus(true);
    expect(statusExplicit.deviceId).toBe(osmatIdentity.device_id);
    expect(statusExplicit.deviceName).toBe('Osmat-PC');
    expect(statusExplicit.boundGateway).toBe('https://hub.example.test');
    expect(statusExplicit.legacyMigrationAvailable).toBe(false);

    const migExplicit = sidecar.migrateLegacyConfig();
    expect(migExplicit.migratedFiles).toEqual([]);
    expect(migExplicit.skippedFiles).toEqual(['device.json', 'binding.json']);

    const confirmed1 = sidecar.hasConfirmedBindingFor('https://hub.example.test');
    expect(confirmed1.bound).toBe(true);
    expect(confirmed1.deviceId).toBe(osmatIdentity.device_id);
    expect(confirmed1.routes).toEqual(['https://tailnet.example.test:3443']);

    // 2. Legacy files omitting device_id must still be skipped when legacyDir/identity.json belongs to another device
    writeWithMtime(join(legacyDir, 'identity.json'), JSON.stringify(legacyIdentity), 10_000);
    writeWithMtime(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Legacy-NoId-PC' }), 10_000);
    writeWithMtime(join(legacyDir, 'binding.json'), JSON.stringify({ server: 'https://legacy2.example.test' }), 10_000);

    const statusLegacyId = await sidecar.getStatus(true);
    expect(statusLegacyId.deviceName).toBe('Osmat-PC');
    expect(statusLegacyId.boundGateway).toBe('https://hub.example.test');
    expect(statusLegacyId.legacyMigrationAvailable).toBe(false);
    expect(sidecar.migrateLegacyConfig().migratedFiles).toEqual([]);
    expect(sidecar.hasConfirmedBindingFor('https://hub.example.test').routes).toEqual(['https://tailnet.example.test:3443']);

    // 2b. When local identity exists but legacy identity.json is missing/corrupt and legacy files omit device_id,
    // unproven legacy files must be skipped, preserved on disk, and never shadow or overwrite local config
    rmSync(join(legacyDir, 'identity.json'), { force: true });
    writeWithMtime(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Unattributed-PC' }), 12_000);
    writeWithMtime(join(legacyDir, 'binding.json'), JSON.stringify({ server: 'https://unattributed.example.test' }), 12_000);

    const statusUnattributed = await sidecar.getStatus(true);
    expect(statusUnattributed.deviceName).toBe('Osmat-PC');
    expect(statusUnattributed.boundGateway).toBe('https://hub.example.test');
    expect(statusUnattributed.legacyMigrationAvailable).toBe(false);
    const migUnattributed = sidecar.migrateLegacyConfig();
    expect(migUnattributed.migratedFiles).toEqual([]);
    expect(migUnattributed.skippedFiles).toEqual(['device.json', 'binding.json']);
    expect(existsSync(join(legacyDir, 'device.json'))).toBe(true);
    expect(existsSync(join(legacyDir, 'binding.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(osmatRunnerDir, 'device.json'), 'utf8'))).toEqual({
      device_id: osmatIdentity.device_id,
      device_name: 'Osmat-PC',
    });

    // Empty osmat_dir without a valid legacy identity.json must block orphan device.json/binding.json
    const emptyOsmatDir = join(root, 'empty-osmat');
    mkdirSync(emptyOsmatDir, { recursive: true });
    const emptyMig = migrateLegacyRunnerConfigToDir(emptyOsmatDir, legacyDir);
    expect(emptyMig.migratedFiles).toEqual([]);
    expect(emptyMig.skippedFiles).toEqual(['device.json', 'binding.json']);

    // 3. Same-device newer legacy files still refresh cleanly
    writeWithMtime(join(legacyDir, 'identity.json'), JSON.stringify(osmatIdentity), 15_000);
    writeWithMtime(join(legacyDir, 'device.json'), JSON.stringify({ device_id: osmatIdentity.device_id, device_name: 'Osmat-PC-v2' }), 15_000);
    writeWithMtime(
      join(legacyDir, 'binding.json'),
      JSON.stringify({
        device_id: osmatIdentity.device_id,
        server: 'https://hub2.example.test',
        registered: true,
        preferred_gateways: ['https://tailnet2.example.test:3443'],
      }),
      15_000,
    );

    expect((await sidecar.getStatus(true)).legacyMigrationAvailable).toBe(true);
    expect(sidecar.migrateLegacyConfig().migratedFiles).toEqual(['device.json', 'binding.json']);
    const confirmed2 = sidecar.hasConfirmedBindingFor('https://hub2.example.test');
    expect(confirmed2.bound).toBe(true);
    expect(confirmed2.routes).toEqual(['https://tailnet2.example.test:3443']);

    // 4. First-time migration when osmatRunnerDir/identity.json is corrupt still copies all three valid legacy files
    const corruptDir = join(root, 'corrupt-osmat');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, 'identity.json'), '{"device_id":', 'utf8');
    const firstMig = migrateLegacyRunnerConfigToDir(corruptDir, legacyDir);
    expect(firstMig.migratedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);
  });

  it('createOsmatServer({ dataDir }) honors process.env.OSMAT_RUNNER_DIR ahead of join(dataDir, runner)', async () => {
    const root = makeTmp('osmat-server-env-dir-');
    const dataDir = join(root, 'server-data');
    const wsDir = join(root, 'workspace');
    const envRunnerDir = join(root, 'custom-runner-home');
    const legacyDir = join(root, 'empty-legacy');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(envRunnerDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    const envIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(envRunnerDir, 'identity.json'), JSON.stringify(envIdentity), 'utf8');

    vi.stubEnv('OSMAT_RUNNER_DIR', envRunnerDir);
    let server: ReturnType<typeof createOsmatServer> | null = null;
    try {
      server = createOsmatServer({
        dataDir,
        workspaceDir: wsDir,
        agentHubHomeDir: legacyDir,
        autoStartRunner: false,
        skipAdbProbe: true,
        fetchImpl: (async () => {
          throw new Error('port closed');
        }) as typeof fetch,
      });
      const { url } = await server.start(0, '127.0.0.1');
      const res = await fetch(`${url}/v1/desktop/osmat-runner/status`);
      expect(res.ok).toBe(true);
      const body = (await res.json()) as {
        ok: boolean;
        runner: { deviceId: string | null; configDir: string; unifiedHomeActive: boolean };
      };
      expect(body.ok).toBe(true);
      expect(body.runner.deviceId).toBe(envIdentity.device_id);
      expect(body.runner.configDir).toBe(envRunnerDir);
      expect(body.runner.unifiedHomeActive).toBe(true);
      expect(existsSync(join(dataDir, 'runner', 'identity.json'))).toBe(false);
      expect(existsSync(join(root, 'runner'))).toBe(false);
    } finally {
      await server?.shutdown();
      vi.unstubAllEnvs();
    }
  });
});
