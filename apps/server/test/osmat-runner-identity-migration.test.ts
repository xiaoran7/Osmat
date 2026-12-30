/**
 * Regression tests for strict legacy runner compatibility gating:
 * - Case 1: corrupt or missing legacy `identity.json` copies zero metadata (`device.json`, `binding.json`) or DB files.
 * - Case 2: distinct valid Ed25519 identities in `~/.Osmat/runner/` and `~/.agenthub/` copy zero `agenthub.db*` files.
 * - Positive controls: valid first-time migration and same-device DB migration succeed cleanly.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHubRunnerSidecarManager } from '../src/agenthub-runner-sidecar.js';
import {
  isLegacyRunnerFileCompatible,
  isLegacyRuntimeStateCompatible,
  migrateLegacyRunnerConfigToDir,
  readRunnerPublicMetadata,
} from '../src/osmat-runner-migration.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

describe('@osmat/server strict runner identity migration and DB compatibility gating', () => {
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
  });

  it('CASE 1: corrupt legacy identity.json copies zero metadata files and reports incompatible', () => {
    const root = makeTmp('osmat-mig-case1-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const corruptIdentity = {
      ...makeSyntheticRunnerIdentity(),
      device_id: 'dev_00000000000000000000000000000000',
    };
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(corruptIdentity), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Orphan-PC' }), 'utf8');
    writeFileSync(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ server: 'https://orphan.example.test', registered: true }),
      'utf8',
    );
    writeFileSync(join(legacyDir, 'agenthub.db'), 'legacy-db-bytes', 'utf8');

    expect(isLegacyRunnerFileCompatible(osmatDir, legacyDir, { device_name: 'Orphan-PC' })).toBe(false);
    expect(isLegacyRuntimeStateCompatible(osmatDir, legacyDir)).toBe(false);

    const meta = readRunnerPublicMetadata(osmatDir, legacyDir);
    expect(meta.legacyMigrationAvailable).toBe(false);
    expect(meta.deviceId).toBeNull();
    expect(meta.deviceName).toBeNull();
    expect(meta.boundGateway).toBeNull();

    const result = migrateLegacyRunnerConfigToDir(osmatDir, legacyDir);
    expect(result.migratedFiles).toEqual([]);
    expect(result.skippedFiles).toEqual(['identity.json', 'device.json', 'binding.json']);
    expect(existsSync(join(osmatDir, 'identity.json'))).toBe(false);
    expect(existsSync(join(osmatDir, 'device.json'))).toBe(false);
    expect(existsSync(join(osmatDir, 'binding.json'))).toBe(false);
    expect(existsSync(join(osmatDir, 'agenthub.db'))).toBe(false);

    // Legacy files remain intact (never deleted or overwritten)
    expect(existsSync(join(legacyDir, 'identity.json'))).toBe(true);
    expect(existsSync(join(legacyDir, 'device.json'))).toBe(true);
    expect(existsSync(join(legacyDir, 'binding.json'))).toBe(true);
  });

  it('CASE 2: mismatched valid Ed25519 identities copy zero agenthub.db, -wal, or -shm files on sidecar start', async () => {
    const root = makeTmp('osmat-mig-case2-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const osmatIdentity = makeSyntheticRunnerIdentity();
    const legacyIdentity = makeSyntheticRunnerIdentity();
    expect(osmatIdentity.device_id).not.toBe(legacyIdentity.device_id);

    writeFileSync(join(osmatDir, 'identity.json'), JSON.stringify(osmatIdentity), 'utf8');
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(legacyIdentity), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Old-Device' }), 'utf8');
    writeFileSync(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ device_id: legacyIdentity.device_id, server: 'https://old.example.test' }),
      'utf8',
    );
    writeFileSync(join(legacyDir, 'agenthub.db'), 'legacy-sqlite-main', 'utf8');
    writeFileSync(join(legacyDir, 'agenthub.db-wal'), 'legacy-sqlite-wal', 'utf8');
    writeFileSync(join(legacyDir, 'agenthub.db-shm'), 'legacy-sqlite-shm', 'utf8');

    expect(isLegacyRuntimeStateCompatible(osmatDir, legacyDir)).toBe(false);

    const fakeBin = join(root, 'fake-runner-exit.mjs');
    writeFileSync(fakeBin, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });

    const sidecar = new AgentHubRunnerSidecarManager({
      runnerBinPath: fakeBin,
      defaultWorkspaceRoot: root,
      osmatRunnerDir: osmatDir,
      agentHubHomeDir: legacyDir,
      startupTimeoutMs: 500,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    await sidecar.start(root);
    await sidecar.stop();

    expect(existsSync(join(osmatDir, 'agenthub.db'))).toBe(false);
    expect(existsSync(join(osmatDir, 'agenthub.db-wal'))).toBe(false);
    expect(existsSync(join(osmatDir, 'agenthub.db-shm'))).toBe(false);
    expect(existsSync(join(osmatDir, 'device.json'))).toBe(false);
    expect(existsSync(join(osmatDir, 'binding.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(osmatDir, 'identity.json'), 'utf8')).device_id).toBe(
      osmatIdentity.device_id,
    );
  });

  it('allows normal first-time migration and same-device agenthub.db/-wal/-shm copy when legacy identity is valid', async () => {
    const root = makeTmp('osmat-mig-valid-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const sharedIdentity = makeSyntheticRunnerIdentity();
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(sharedIdentity), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Valid-PC' }), 'utf8');
    writeFileSync(
      join(legacyDir, 'binding.json'),
      JSON.stringify({ server: 'https://valid.example.test', registered: true }),
      'utf8',
    );
    writeFileSync(join(legacyDir, 'agenthub.db'), 'valid-sqlite-main', 'utf8');
    writeFileSync(join(legacyDir, 'agenthub.db-wal'), 'valid-sqlite-wal', 'utf8');
    writeFileSync(join(legacyDir, 'agenthub.db-shm'), 'valid-sqlite-shm', 'utf8');

    const fakeBin = join(root, 'fake-runner-exit.mjs');
    writeFileSync(fakeBin, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });

    const sidecar = new AgentHubRunnerSidecarManager({
      runnerBinPath: fakeBin,
      defaultWorkspaceRoot: root,
      osmatRunnerDir: osmatDir,
      agentHubHomeDir: legacyDir,
      startupTimeoutMs: 500,
      fetchImpl: (async () => {
        throw new Error('port closed');
      }) as typeof fetch,
    });

    await sidecar.start(root);
    await sidecar.stop();

    expect(isLegacyRuntimeStateCompatible(osmatDir, legacyDir)).toBe(true);
    expect(existsSync(join(osmatDir, 'identity.json'))).toBe(true);
    expect(existsSync(join(osmatDir, 'device.json'))).toBe(true);
    expect(existsSync(join(osmatDir, 'binding.json'))).toBe(true);
    expect(readFileSync(join(osmatDir, 'agenthub.db'), 'utf8')).toBe('valid-sqlite-main');
    expect(readFileSync(join(osmatDir, 'agenthub.db-wal'), 'utf8')).toBe('valid-sqlite-wal');
    expect(readFileSync(join(osmatDir, 'agenthub.db-shm'), 'utf8')).toBe('valid-sqlite-shm');
  });
});
