import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeWorkspaceOperations } from '../src/workspace-ops.js';

/**
 * Verifies NodeWorkspaceOperations.readFile sets `notFound: true` only for ENOENT errors.
 * Author: Tanner
 */

describe('NodeWorkspaceOperations.readFile notFound classification', () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'osmat-ws-notfound-'));
  const ops = new NodeWorkspaceOperations(rootDir);

  afterAll(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('sets notFound: true only on ENOENT and omits it for binary files or directories', async () => {
    writeFileSync(join(rootDir, 'sample.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    mkdirSync(join(rootDir, 'subdir'), { recursive: true });

    const missingNormal = await ops.readFile({ path: 'does-not-exist.txt' });
    expect(missingNormal.ok).toBe(false);
    expect(missingNormal.notFound).toBe(true);

    const missingCheckpoint = await ops.readFile({ path: 'does-not-exist.txt', forCheckpoint: true });
    expect(missingCheckpoint.ok).toBe(false);
    expect(missingCheckpoint.notFound).toBe(true);

    const binaryRead = await ops.readFile({ path: 'sample.bin' });
    expect(binaryRead.ok).toBe(false);
    expect(binaryRead.notFound).toBeUndefined();

    const dirRead = await ops.readFile({ path: 'subdir', forCheckpoint: true });
    expect(dirRead.ok).toBe(false);
    expect(dirRead.notFound).toBeUndefined();
  });
});
