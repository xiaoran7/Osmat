import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_APPROVE_SETTINGS } from '@osmat/protocol';
import {
  buildDefaultProductSettings,
  normalizeProductSettings,
  toPublicProductSettings,
} from '../src/product-settings-helpers.js';
import {
  buildOsmatHomeLayout,
  ensureOsmatHomeLayout,
  readOsmatConfigOverrides,
  syncOsmatConfigFile,
} from '../src/osmat-home.js';
import { ProductStore } from '../src/product-store.js';

/**
 * Unit tests for persistent `autoApprove` settings in `@osmat/server`:
 * - Default & partial normalization in `product-settings-helpers.ts`
 * - `.Osmat/config.json` round-trip persistence in `osmat-home.ts`
 * - `ProductStateStore` reload persistence across store restarts
 * Author: Tanner
 */

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@osmat/server — autoApprove settings persistence', () => {
  it('provides safe defaults and merges partial autoApprove patches in ProductSettings helpers', () => {
    const { defaultSettings } = buildDefaultProductSettings();
    expect(defaultSettings.autoApprove).toEqual(DEFAULT_AUTO_APPROVE_SETTINGS);

    const patched = normalizeProductSettings(defaultSettings, {
      autoApprove: {
        readOnlyFiles: true,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: false,
        mcpTools: false,
      },
    });
    expect(patched.autoApprove).toEqual({
      readOnlyFiles: true,
      workspaceEdits: true,
      safeShellCommands: true,
      webAccess: false,
      mcpTools: false,
    });

    const pub = toPublicProductSettings(patched);
    expect(pub.autoApprove).toEqual(patched.autoApprove);
  });

  it('round-trips autoApprove flags through .Osmat/config.json', () => {
    const homeDir = createTempDir('osmat-home-auto-approve-');
    const { defaultSettings } = buildDefaultProductSettings();
    ensureOsmatHomeLayout(homeDir, defaultSettings);
    const layout = buildOsmatHomeLayout(homeDir);

    const updated = normalizeProductSettings(defaultSettings, {
      autoApprove: {
        readOnlyFiles: false,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: true,
        mcpTools: false,
      },
    });
    syncOsmatConfigFile(layout, updated);

    const loaded = readOsmatConfigOverrides(layout);
    expect(layout.configDiagnostics).toEqual([]);
    expect(loaded?.autoApprove).toEqual({
      readOnlyFiles: false,
      workspaceEdits: true,
      safeShellCommands: true,
      webAccess: true,
      mcpTools: false,
    });
  });

  it('persists autoApprove updates across ProductStore reloads', async () => {
    const dataDir = createTempDir('osmat-store-auto-approve-');
    const store1 = new ProductStore({ dataDir });
    expect(store1.getPublicSettings().autoApprove).toEqual(DEFAULT_AUTO_APPROVE_SETTINGS);

    store1.updateSettings({
      autoApprove: {
        readOnlyFiles: true,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: false,
        mcpTools: true,
      },
    });
    await store1.flush();
    store1.close();

    const store2 = new ProductStore({ dataDir });
    try {
      expect(store2.getPublicSettings().autoApprove).toEqual({
        readOnlyFiles: true,
        workspaceEdits: true,
        safeShellCommands: true,
        webAccess: false,
        mcpTools: true,
      });
    } finally {
      store2.close();
    }
  });
});
