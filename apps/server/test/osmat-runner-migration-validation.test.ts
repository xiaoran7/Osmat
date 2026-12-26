/**
 * Regression tests for UTF-8 BOM tolerance and strict Ed25519 identity validation
 * alignment between `runner-status-probe.ts` and `osmat-runner-migration.ts`.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateLegacyRunnerConfigToDir, readValidRunnerJson } from '../src/osmat-runner-migration.js';
import { isValidRunnerIdentityFile, readPlainJsonFile } from '../src/runner-status-probe.js';
import { makeSyntheticRunnerIdentity } from './helpers/synthetic-identity.js';

describe('@osmat/server runner identity migration validation and UTF-8 BOM handling', () => {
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

  it('allows valid legacy identity.json to replace a partial or cryptographically invalid target identity.json', () => {
    const root = makeTmp('osmat-mig-corrupt-dst-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const validLegacy = makeSyntheticRunnerIdentity();
    writeFileSync(join(osmatDir, 'identity.json'), JSON.stringify({ device_id: 'dev-partial-only' }), 'utf8');
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(validLegacy), 'utf8');
    writeFileSync(join(legacyDir, 'device.json'), JSON.stringify({ device_name: 'Valid-PC' }), 'utf8');

    expect(readValidRunnerJson(join(osmatDir, 'identity.json'), true)).toBeNull();
    const result = migrateLegacyRunnerConfigToDir(osmatDir, legacyDir);
    expect(result.migratedFiles).toEqual(['identity.json', 'device.json']);
    expect(result.skippedFiles).toEqual([]);
    expect(isValidRunnerIdentityFile(join(osmatDir, 'identity.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(osmatDir, 'identity.json'), 'utf8')).device_id).toBe(validLegacy.device_id);
  });

  it('skips corrupt or partial legacy identity.json instead of copying it into an empty target directory', () => {
    const root = makeTmp('osmat-mig-corrupt-src-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const badSig = { ...makeSyntheticRunnerIdentity(), device_id: 'dev_00000000000000000000000000000000' };
    writeFileSync(join(legacyDir, 'identity.json'), JSON.stringify(badSig), 'utf8');

    expect(readValidRunnerJson(join(legacyDir, 'identity.json'), true)).toBeNull();
    const result = migrateLegacyRunnerConfigToDir(osmatDir, legacyDir);
    expect(result.migratedFiles).toEqual([]);
    expect(result.skippedFiles).toEqual(['identity.json']);
    expect(existsSync(join(osmatDir, 'identity.json'))).toBe(false);
  });

  it('parses UTF-8 BOM JSON files cleanly, strips BOM on migrated writes, and treats BOM-only files as empty', () => {
    const root = makeTmp('osmat-mig-bom-');
    const osmatDir = join(root, '.Osmat', 'runner');
    const legacyDir = join(root, '.agenthub');
    mkdirSync(osmatDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });

    const validIdentity = makeSyntheticRunnerIdentity();
    const legacyIdentityPath = join(legacyDir, 'identity.json');
    const legacyDevicePath = join(legacyDir, 'device.json');
    const bomWhitespacePath = join(legacyDir, 'binding.json');
    writeFileSync(legacyIdentityPath, `\uFEFF${JSON.stringify(validIdentity)}\n`, 'utf8');
    writeFileSync(legacyDevicePath, `\uFEFF${JSON.stringify({ device_name: 'Bom-Node-PC' })}\n`, 'utf8');
    writeFileSync(bomWhitespacePath, '\uFEFF   \r\n', 'utf8');

    expect(readPlainJsonFile(legacyIdentityPath)?.device_id).toBe(validIdentity.device_id);
    expect(readPlainJsonFile(bomWhitespacePath)).toBeNull();
    expect(isValidRunnerIdentityFile(legacyIdentityPath)).toBe(true);
    expect(readValidRunnerJson(bomWhitespacePath, false)).toBeNull();

    const result = migrateLegacyRunnerConfigToDir(osmatDir, legacyDir);
    expect(result.migratedFiles).toEqual(['identity.json', 'device.json']);
    expect(result.skippedFiles).toEqual(['binding.json']);

    const migratedIdentityRaw = readFileSync(join(osmatDir, 'identity.json'), 'utf8');
    const migratedDeviceRaw = readFileSync(join(osmatDir, 'device.json'), 'utf8');
    expect(migratedIdentityRaw.startsWith('\uFEFF')).toBe(false);
    expect(migratedDeviceRaw.startsWith('\uFEFF')).toBe(false);
    expect(isValidRunnerIdentityFile(join(osmatDir, 'identity.json'))).toBe(true);
    expect(JSON.parse(migratedDeviceRaw)).toEqual({ device_name: 'Bom-Node-PC' });
  });
});
