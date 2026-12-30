import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REDACTED_SECRET_PLACEHOLDER,
  buildConfigBackupBundle,
  previewOrApplyConfigRestore,
} from '../src/config-backup.js';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];

function createTestStore(): { store: ProductStore; homeDir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'osmat-keypool-backup-'));
  tempDirs.push(dir);
  const store = new ProductStore({ dbPath: join(dir, 'osmat.db'), osmatHomeDir: dir });
  return { store, homeDir: dir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('config backup multi-key pool redaction and merge restore', () => {
  it('redacts every pooled key by default and exports raw keys only when includeSecrets=true', async () => {
    const { store, homeDir } = createTestStore();
    store.updateSettings({
      modelProfilePatches: [
        {
          id: 'p-openai',
          name: 'OpenAI',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          defaultModelId: 'gpt-4o',
          apiKeys: [
            { id: 'k1', label: 'Primary', key: 'sk-pool-secret-one', enabled: true },
            { id: 'k2', label: 'Backup', key: 'sk-pool-secret-two', enabled: false },
          ],
        },
      ],
      activeModelProfileId: 'p-openai',
    });

    const redacted = await buildConfigBackupBundle({ productStore: store, serverVersion: '2.11.7', osmatHomeDir: homeDir });
    const exportedJson = JSON.stringify(redacted);
    expect(exportedJson).not.toContain('sk-pool-secret-one');
    expect(exportedJson).not.toContain('sk-pool-secret-two');
    expect(redacted.settings.modelProfiles[0]!.apiKeys).toEqual([
      { id: 'k1', label: 'Primary', key: REDACTED_SECRET_PLACEHOLDER, enabled: true },
      { id: 'k2', label: 'Backup', key: REDACTED_SECRET_PLACEHOLDER, enabled: false },
    ]);

    const raw = await buildConfigBackupBundle(
      { productStore: store, serverVersion: '2.11.7', osmatHomeDir: homeDir },
      { includeSecrets: true },
    );
    expect(raw.settings.modelProfiles[0]!.apiKeys).toEqual([
      { id: 'k1', label: 'Primary', key: 'sk-pool-secret-one', enabled: true },
      { id: 'k2', label: 'Backup', key: 'sk-pool-secret-two', enabled: false },
    ]);
  });

  it('preserves local pooled keys on same-origin merge restore and blocks reuse on origin change', async () => {
    const { store, homeDir } = createTestStore();
    store.updateSettings({
      modelProfilePatches: [
        {
          id: 'p-openai',
          name: 'OpenAI',
          presetId: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          defaultModelId: 'gpt-4o',
          apiKeys: [
            { id: 'k1', label: 'Primary', key: 'sk-local-one-1111', enabled: true },
            { id: 'k2', label: 'Backup', key: 'sk-local-two-2222', enabled: true },
          ],
        },
      ],
      activeModelProfileId: 'p-openai',
    });

    const redactedBundle = await buildConfigBackupBundle({ productStore: store, serverVersion: '2.11.7', osmatHomeDir: homeDir });
    // Toggle k2 disabled in backup and merge restore on same origin -> local keys preserved!
    redactedBundle.settings.modelProfiles[0]!.apiKeys![1]!.enabled = false;
    const sameOriginRes = await previewOrApplyConfigRestore(
      { productStore: store, serverVersion: '2.11.7', osmatHomeDir: homeDir },
      redactedBundle,
      { mode: 'merge', dryRun: false },
    );
    expect(sameOriginRes.ok).toBe(true);
    const afterMerge = store.getSettings().modelProfiles![0]!;
    expect(afterMerge.apiKeys).toEqual([
      { id: 'k1', label: 'Primary', key: 'sk-local-one-1111', enabled: true },
      { id: 'k2', label: 'Backup', key: 'sk-local-two-2222', enabled: false },
    ]);

    // Now change endpoint origin in redacted backup -> local keys must NOT be reused!
    const changedOriginBundle = structuredClone(redactedBundle);
    changedOriginBundle.settings.modelProfiles[0]!.baseUrl = 'https://other-proxy.example.com/v1';
    const diffOriginRes = await previewOrApplyConfigRestore(
      { productStore: store, serverVersion: '2.11.7', osmatHomeDir: homeDir },
      changedOriginBundle,
      { mode: 'merge', dryRun: false },
    );
    expect(diffOriginRes.ok).toBe(true);
    const afterOriginChange = store.getSettings().modelProfiles![0]!;
    expect(afterOriginChange.apiKey).toBe('');
    expect(afterOriginChange.apiKeys?.every((k) => k.key === '')).toBe(true);
  });
});
