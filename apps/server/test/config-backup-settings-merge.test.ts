/**
 * Regression tests for config backup `autoApprove` merge preservation and
 * `sessionGroups` / `promptSnippets` export, validation, merge/replace restore, and rollback.
 * Author: Tanner
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_APPROVE_SETTINGS,
  MAX_PROMPT_SNIPPETS,
  SESSION_GROUP_NAME_MAX_LENGTH,
  SESSION_GROUPS_MAX_COUNT,
} from '@osmat/protocol';
import {
  buildConfigBackupBundle,
  OSMAT_BACKUP_SCHEMA,
  OSMAT_BACKUP_SCHEMA_VERSION,
  previewOrApplyConfigRestore,
  validateConfigBackupBundle,
} from '../src/config-backup.js';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStore(dataDir: string): ProductStore {
  return new ProductStore({ dataDir });
}

function makeMinimalBundle(overrides: {
  settings?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
  commands?: unknown[];
} = {}): Record<string, unknown> {
  return {
    $schema: OSMAT_BACKUP_SCHEMA,
    schemaVersion: OSMAT_BACKUP_SCHEMA_VERSION,
    exportedAt: '2026-12-28T00:00:00.000Z',
    serverVersion: '2.11.7',
    secretsIncluded: false,
    settings: overrides.settings ?? {},
    ...(overrides.mcpServers !== undefined ? { mcpServers: overrides.mcpServers } : {}),
    ...(overrides.commands !== undefined ? { commands: overrides.commands } : {}),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('config backup autoApprove merge and settings collections', () => {
  it('preserves local false autoApprove flags when merging partial autoApprove payloads', async () => {
    const dataDir = makeTempDir('osmat-backup-autoapprove-merge-');
    const store = makeStore(dataDir);
    store.updateSettings({
      autoApprove: {
        readOnlyFiles: false,
        workspaceEdits: false,
        safeShellCommands: false,
        webAccess: false,
        mcpTools: false,
      },
    });
    await store.flush();

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };
    const partialBundle = makeMinimalBundle({
      settings: {
        autoApprove: { readOnlyFiles: true },
      },
    });

    const validated = validateConfigBackupBundle(partialBundle);
    expect(validated.ok).toBe(true);
    if (validated.ok) {
      expect(Array.from(validated.providedAutoApproveKeys)).toEqual(['readOnlyFiles']);
    }

    const dry = await previewOrApplyConfigRestore(ctx, partialBundle, { dryRun: true, mode: 'merge' });
    expect(dry.ok).toBe(true);
    if (dry.ok) {
      expect(dry.preview.summary.settingsChangedFields).toEqual(['autoApprove']);
    }

    const applied = await previewOrApplyConfigRestore(ctx, partialBundle, { dryRun: false, mode: 'merge' });
    expect(applied.ok).toBe(true);
    expect(store.getSettings().autoApprove).toEqual({
      readOnlyFiles: true,
      workspaceEdits: false,
      safeShellCommands: false,
      webAccess: false,
      mcpTools: false,
    });

    // Re-merging the same partial payload is a no-op
    const noopDry = await previewOrApplyConfigRestore(ctx, partialBundle, { dryRun: true, mode: 'merge' });
    expect(noopDry.ok).toBe(true);
    if (noopDry.ok) {
      expect(noopDry.preview.summary.settingsChangedFields).toEqual([]);
    }

    // Merging an empty autoApprove object leaves all local flags untouched
    const emptyObjRes = await previewOrApplyConfigRestore(
      ctx,
      makeMinimalBundle({ settings: { autoApprove: {} } }),
      { dryRun: false, mode: 'merge' },
    );
    expect(emptyObjRes.ok).toBe(true);
    if (emptyObjRes.ok) {
      expect(emptyObjRes.preview.summary.settingsChangedFields).toEqual([]);
    }
    expect(store.getSettings().autoApprove).toEqual({
      readOnlyFiles: true,
      workspaceEdits: false,
      safeShellCommands: false,
      webAccess: false,
      mcpTools: false,
    });
  });

  it('resets omitted autoApprove keys to defaults in replace mode', async () => {
    const dataDir = makeTempDir('osmat-backup-autoapprove-replace-');
    const store = makeStore(dataDir);
    store.updateSettings({
      autoApprove: {
        readOnlyFiles: false,
        workspaceEdits: false,
        safeShellCommands: false,
        webAccess: false,
        mcpTools: false,
      },
    });
    await store.flush();

    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };
    const res = await previewOrApplyConfigRestore(
      ctx,
      makeMinimalBundle({ settings: { autoApprove: { workspaceEdits: false } } }),
      { dryRun: false, mode: 'replace' },
    );
    expect(res.ok).toBe(true);
    expect(store.getSettings().autoApprove).toEqual({
      ...DEFAULT_AUTO_APPROVE_SETTINGS,
      workspaceEdits: false,
    });

    const resetAllRes = await previewOrApplyConfigRestore(
      ctx,
      makeMinimalBundle({ settings: {} }),
      { dryRun: false, mode: 'replace' },
    );
    expect(resetAllRes.ok).toBe(true);
    expect(store.getSettings().autoApprove).toEqual(DEFAULT_AUTO_APPROVE_SETTINGS);
  });

  it('exports, merges, replaces, and preserves legacy compatibility for sessionGroups and promptSnippets', async () => {
    const srcDir = makeTempDir('osmat-backup-collections-src-');
    const srcStore = makeStore(srcDir);
    srcStore.updateSettings({
      sessionGroups: [
        { id: 'grp_shared', name: 'Updated Shared', order: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
        { id: 'grp_dup_name', name: 'local only', order: 1, createdAt: '2026-12-02T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
        { id: 'grp_new', name: 'Release', order: 2, createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
      ],
      promptSnippets: [
        { id: 'snip_shared', title: 'Review v2', description: 'Updated', body: 'Check diff carefully', agentIds: ['osmat'], order: 0, updatedAt: '2026-12-20T00:00:00.000Z' },
        { id: 'snip_new', title: 'Summarize', description: '', body: 'Summarize {{topic}}', agentIds: [], order: 1, updatedAt: '2026-12-20T00:00:00.000Z' },
      ],
    });
    await srcStore.flush();

    const exported = await buildConfigBackupBundle({ productStore: srcStore, serverVersion: '2.11.7', osmatHomeDir: srcDir });
    expect(exported.settings.sessionGroups).toHaveLength(3);
    expect(exported.settings.promptSnippets).toHaveLength(2);
    expect(validateConfigBackupBundle(exported).ok).toBe(true);

    // Target store has local entries + one overlapping ID + one case-insensitive colliding group name
    const dstDir = makeTempDir('osmat-backup-collections-dst-');
    const dstStore = makeStore(dstDir);
    dstStore.updateSettings({
      sessionGroups: [
        { id: 'grp_local', name: 'Local Only', order: 0, createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
        { id: 'grp_shared', name: 'Old Shared', order: 1, createdAt: '2026-11-02T00:00:00.000Z', updatedAt: '2026-11-02T00:00:00.000Z' },
      ],
      promptSnippets: [
        { id: 'snip_local', title: 'Local Tip', description: '', body: 'Keep local', agentIds: [], order: 0, updatedAt: '2026-11-01T00:00:00.000Z' },
        { id: 'snip_shared', title: 'Review v1', description: 'Old', body: 'Old body', agentIds: [], order: 1, updatedAt: '2026-11-02T00:00:00.000Z' },
      ],
    });
    await dstStore.flush();
    const dstCtx = { productStore: dstStore, serverVersion: '2.11.7', osmatHomeDir: dstDir };

    // Legacy bundle omitting sessionGroups & promptSnippets leaves local collections untouched in merge mode
    const legacyMerge = await previewOrApplyConfigRestore(
      dstCtx,
      makeMinimalBundle({ settings: { notificationsEnabled: false } }),
      { dryRun: false, mode: 'merge' },
    );
    expect(legacyMerge.ok).toBe(true);
    if (legacyMerge.ok) {
      expect(legacyMerge.preview.summary.settingsChangedFields).toEqual(['notificationsEnabled']);
    }
    expect(dstStore.getSettings().sessionGroups?.map((g) => g.id)).toEqual(['grp_local', 'grp_shared']);
    expect(dstStore.getSettings().promptSnippets?.map((s) => s.id)).toEqual(['snip_local', 'snip_shared']);

    // Merge exported bundle: updates shared by id, preserves local, skips case-insensitive name collision
    const mergeRes = await previewOrApplyConfigRestore(dstCtx, exported, { dryRun: false, mode: 'merge' });
    expect(mergeRes.ok).toBe(true);
    if (mergeRes.ok) {
      expect(mergeRes.preview.summary.settingsChangedFields).toContain('sessionGroups');
      expect(mergeRes.preview.summary.settingsChangedFields).toContain('promptSnippets');
    }
    const afterMerge = dstStore.getSettings();
    expect(afterMerge.sessionGroups?.map((g) => ({ id: g.id, name: g.name, order: g.order }))).toEqual([
      { id: 'grp_local', name: 'Local Only', order: 0 },
      { id: 'grp_shared', name: 'Updated Shared', order: 1 },
      { id: 'grp_new', name: 'Release', order: 2 },
    ]);
    expect(afterMerge.promptSnippets?.map((s) => ({ id: s.id, title: s.title, order: s.order }))).toEqual([
      { id: 'snip_local', title: 'Local Tip', order: 0 },
      { id: 'snip_shared', title: 'Review v2', order: 1 },
      { id: 'snip_new', title: 'Summarize', order: 2 },
    ]);

    // Re-merging identical collections does not report them as changed
    const secondMerge = await previewOrApplyConfigRestore(dstCtx, exported, { dryRun: true, mode: 'merge' });
    expect(secondMerge.ok).toBe(true);
    if (secondMerge.ok) {
      expect(secondMerge.preview.summary.settingsChangedFields).not.toContain('sessionGroups');
      expect(secondMerge.preview.summary.settingsChangedFields).not.toContain('promptSnippets');
    }

    // Replace mode overwrites with incoming lists
    const replaceRes = await previewOrApplyConfigRestore(dstCtx, exported, { dryRun: false, mode: 'replace' });
    expect(replaceRes.ok).toBe(true);
    expect(dstStore.getSettings().sessionGroups?.map((g) => g.id)).toEqual(['grp_shared', 'grp_dup_name', 'grp_new']);
    expect(dstStore.getSettings().promptSnippets?.map((s) => s.id)).toEqual(['snip_shared', 'snip_new']);

    // Replace mode with omitted collections clears them to empty arrays
    const clearRes = await previewOrApplyConfigRestore(dstCtx, makeMinimalBundle({ settings: {} }), { dryRun: false, mode: 'replace' });
    expect(clearRes.ok).toBe(true);
    expect(dstStore.getSettings().sessionGroups).toEqual([]);
    expect(dstStore.getSettings().promptSnippets).toEqual([]);
  });

  it('keeps every local group when a rename conflicts indirectly and still permits swaps', async () => {
    const dataDir = makeTempDir('osmat-backup-renames-');
    const store = makeStore(dataDir);
    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };
    const restore = (names: string[]) => previewOrApplyConfigRestore(ctx, makeMinimalBundle({
      settings: { sessionGroups: names.map((name, i) => ({ id: 'grp_' + i, name })) },
    }), { dryRun: false, mode: 'merge' });
    const groups = () => store.getSettings().sessionGroups?.map(g => [g.id, g.name]);
    expect((await restore(['A', 'B', 'C'])).ok).toBe(true);
    expect((await restore(['B', 'c'])).ok).toBe(true);
    expect(groups()).toEqual([['grp_0', 'A'], ['grp_1', 'B'], ['grp_2', 'C']]);
    expect((await restore(['B', 'A'])).ok).toBe(true);
    expect(groups()).toEqual([['grp_0', 'B'], ['grp_1', 'A'], ['grp_2', 'C']]);
  });

  it('rejects merge plans that exceed SESSION_GROUPS_MAX_COUNT or MAX_PROMPT_SNIPPETS', async () => {
    const dataDir = makeTempDir('osmat-backup-limits-');
    const store = makeStore(dataDir);
    store.updateSettings({
      sessionGroups: Array.from({ length: 40 }, (_, i) => ({
        id: `local_g_${i}`,
        name: `Local Group ${i}`,
        order: i,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      })),
      promptSnippets: Array.from({ length: 150 }, (_, i) => ({
        id: `local_s_${i}`,
        title: `Local Snippet ${i}`,
        description: '',
        body: `Body ${i}`,
        agentIds: [],
        order: i,
        updatedAt: '2026-12-01T00:00:00.000Z',
      })),
    });
    await store.flush();
    const ctx = { productStore: store, serverVersion: '2.11.7', osmatHomeDir: dataDir };

    const tooManyGroups = await previewOrApplyConfigRestore(
      ctx,
      makeMinimalBundle({
        settings: {
          sessionGroups: Array.from({ length: SESSION_GROUPS_MAX_COUNT - 39 }, (_, i) => ({
            id: `inc_g_${i}`,
            name: `Incoming Group ${i}`,
          })),
        },
      }),
      { dryRun: false, mode: 'merge' },
    );
    expect(tooManyGroups.ok).toBe(false);
    if (!tooManyGroups.ok) {
      expect(tooManyGroups.issues).toEqual([
        expect.objectContaining({ code: 'TOO_MANY_SESSION_GROUPS', path: 'settings.sessionGroups' }),
      ]);
      expect(tooManyGroups.issues[0]!.messageZh.length).toBeGreaterThan(0);
    }

    const tooManySnippets = await previewOrApplyConfigRestore(
      ctx,
      makeMinimalBundle({
        settings: {
          promptSnippets: Array.from({ length: MAX_PROMPT_SNIPPETS - 149 }, (_, i) => ({
            id: `inc_s_${i}`,
            title: `Incoming Snippet ${i}`,
            body: `Incoming Body ${i}`,
          })),
        },
      }),
      { dryRun: false, mode: 'merge' },
    );
    expect(tooManySnippets.ok).toBe(false);
    if (!tooManySnippets.ok) {
      expect(tooManySnippets.issues).toEqual([
        expect.objectContaining({ code: 'TOO_MANY_PROMPT_SNIPPETS', path: 'settings.promptSnippets' }),
      ]);
      expect(tooManySnippets.issues[0]!.messageZh.length).toBeGreaterThan(0);
    }
  });

  it('rolls back autoApprove, sessionGroups, and promptSnippets when disk write fails', async () => {
    const dataDir = makeTempDir('osmat-backup-rollback-collections-');
    const store = makeStore(dataDir);
    const origAutoApprove = {
      readOnlyFiles: false,
      workspaceEdits: false,
      safeShellCommands: true,
      webAccess: false,
      mcpTools: false,
    };
    const origGroups = [
      { id: 'grp_orig', name: 'Original', order: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    ];
    const origSnippets = [
      { id: 'snip_orig', title: 'Original Snippet', description: 'Keep me', body: 'Orig body', agentIds: ['osmat'], order: 0, updatedAt: '2026-12-01T00:00:00.000Z' },
    ];
    store.updateSettings({
      autoApprove: origAutoApprove,
      sessionGroups: origGroups,
      promptSnippets: origSnippets,
    });
    await store.flush();

    const failingBundle = makeMinimalBundle({
      settings: {
        autoApprove: { readOnlyFiles: true, workspaceEdits: true },
        sessionGroups: [{ id: 'grp_new', name: 'New Group' }],
        promptSnippets: [{ id: 'snip_new', title: 'New Snippet', body: 'New body' }],
      },
      mcpServers: {
        demo: { command: 'node', args: ['-v'] },
      },
    });

    await expect(
      previewOrApplyConfigRestore(
        {
          productStore: store,
          serverVersion: '2.11.7',
          osmatHomeDir: dataDir,
          writeFile: () => {
            throw new Error('simulated mcp write failure');
          },
        },
        failingBundle,
        { dryRun: false, mode: 'replace' },
      ),
    ).rejects.toThrow('simulated mcp write failure');

    const rolledBack = store.getSettings();
    expect(rolledBack.autoApprove).toEqual(origAutoApprove);
    expect(rolledBack.sessionGroups).toEqual(origGroups);
    expect(rolledBack.promptSnippets).toEqual(origSnippets);
  });

  it('reports single-leaf bilingual diagnostics for invalid sessionGroups and promptSnippets while preserving valid sibling leaves', () => {
    const invalid = validateConfigBackupBundle(
      makeMinimalBundle({
        settings: {
          sessionGroups: [
            { id: 'grp_ok', name: 'Valid Group', order: 0, createdAt: '2026-12-01T00:00:00.000Z' },
            { id: 'grp_ok', name: 'valid group', order: Number.NaN, createdAt: 123 },
            { id: '', name: 'x'.repeat(SESSION_GROUP_NAME_MAX_LENGTH + 1) },
            'not-an-object',
          ],
          promptSnippets: [
            { id: 'snip_ok', title: 'Valid', description: 'ok', body: 'Hello', agentIds: ['osmat'], order: 0 },
            { id: 'snip_ok', title: '   ', body: '', description: 42, agentIds: ['osmat', 99], order: Number.POSITIVE_INFINITY, updatedAt: false },
            null,
          ],
        },
      }),
    );

    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      const paths = invalid.issues.map((i) => `${i.code}:${i.path}`);
      expect(paths).toEqual(
        expect.arrayContaining([
          'DUPLICATE_SESSION_GROUP_ID:settings.sessionGroups[1].id',
          'DUPLICATE_SESSION_GROUP_NAME:settings.sessionGroups[1].name',
          'INVALID_SESSION_GROUP_ORDER:settings.sessionGroups[1].order',
          'INVALID_SESSION_GROUP_TIMESTAMP:settings.sessionGroups[1].createdAt',
          'INVALID_SESSION_GROUP_ID:settings.sessionGroups[2].id',
          'SESSION_GROUP_NAME_TOO_LONG:settings.sessionGroups[2].name',
          'INVALID_SESSION_GROUP_ENTRY:settings.sessionGroups[3]',
          'DUPLICATE_PROMPT_SNIPPET_ID:settings.promptSnippets[1].id',
          'INVALID_PROMPT_SNIPPET_TITLE:settings.promptSnippets[1].title',
          'INVALID_PROMPT_SNIPPET_BODY:settings.promptSnippets[1].body',
          'INVALID_PROMPT_SNIPPET_DESCRIPTION:settings.promptSnippets[1].description',
          'INVALID_PROMPT_SNIPPET_AGENT_ID:settings.promptSnippets[1].agentIds[1]',
          'INVALID_PROMPT_SNIPPET_ORDER:settings.promptSnippets[1].order',
          'INVALID_PROMPT_SNIPPET_TIMESTAMP:settings.promptSnippets[1].updatedAt',
          'INVALID_PROMPT_SNIPPET_ENTRY:settings.promptSnippets[2]',
        ]),
      );
      // Valid sibling entries and valid sibling leaves are not flagged
      expect(invalid.issues.some((i) => i.path.startsWith('settings.sessionGroups[0]'))).toBe(false);
      expect(invalid.issues.some((i) => i.path.startsWith('settings.promptSnippets[0]'))).toBe(false);
      expect(invalid.issues.some((i) => i.path === 'settings.promptSnippets[1].agentIds[0]')).toBe(false);
      for (const issue of invalid.issues) {
        expect(issue.messageZh.length).toBeGreaterThan(0);
      }
    }
  });
});
