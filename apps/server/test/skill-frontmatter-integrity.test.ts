import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  extractFrontmatterSkillId,
  formatSkillMarkdown,
  loadDiskSkillsFromOsmatHome,
  loadDiskSkillsFromOsmatHomeAsync,
  parseSkillMarkdownFile,
  removeCustomSkillFromOsmatHome,
  SKILL_ORIGIN_FILE,
  writeCustomSkillToOsmatHome,
} from '../src/osmat-home.js';
import { ProductStore } from '../src/product-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* best-effort cleanup */ }
  }
});

describe('Skill frontmatter ID verification and empty PATCH rejection', () => {
  it('leaves an earlier duplicate without a body untouched when editing the loaded skill', () => {
    const skillsDir = makeTempDir('osmat-skill-empty-');
    const empty = join(skillsDir, 'a.md');
    const loaded = join(skillsDir, 'b.md');
    const header = '---\nid: example\nname: Example\n---\n';
    writeFileSync(empty, header);
    writeFileSync(loaded, header + 'Original');
    const [skill] = loadDiskSkillsFromOsmatHome(skillsDir);
    writeCustomSkillToOsmatHome(skillsDir, { ...skill!, content: 'Updated' });
    expect(readFileSync(empty, 'utf8')).toBe(header);
    expect(readFileSync(loaded, 'utf8')).toContain('Updated');
  });

  it('verifies skill frontmatter IDs on disk, isolates unreadable sibling files on delete, and rejects empty PATCH /v1/skills/:id bodies', async () => {
    const homeA = makeTempDir('osmat-skill-integrity-a-');
    const homeB = makeTempDir('osmat-skill-integrity-b-');
    const skillsA = join(homeA, 'skills');
    mkdirSync(join(skillsA, 'alpha'), { recursive: true });

    const flatVictim = join(skillsA, 'alpha.md');
    const bundledVictimDir = join(skillsA, 'alpha');
    const bundledVictimSkill = join(bundledVictimDir, 'SKILL.md');
    writeFileSync(flatVictim, '---\nid: beta\nname: Beta Flat\n---\nBETA_FLAT_BODY\n', 'utf8');
    writeFileSync(bundledVictimSkill, '---\nid: beta\nname: Beta Bundled\n---\nBETA_BUNDLED_BODY\n', 'utf8');
    writeFileSync(join(bundledVictimDir, SKILL_ORIGIN_FILE), '{"source":"git"}\n', 'utf8');

    const alphaDoc = {
      id: 'alpha',
      name: 'Alpha Skill',
      category: 'custom' as const,
      summary: 'Alpha summary',
      enabled: true,
      autoLoad: false,
      builtin: false,
      source: 'global' as const,
      requiresTools: [],
      content: '# Alpha\nALPHA_BODY_V1',
      scanStatus: 'clean' as const,
      scanFindings: [],
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    writeCustomSkillToOsmatHome(skillsA, alphaDoc);
    expect(readFileSync(flatVictim, 'utf8')).toContain('BETA_FLAT_BODY');
    expect(readFileSync(bundledVictimSkill, 'utf8')).toContain('BETA_BUNDLED_BODY');
    expect(existsSync(join(skillsA, 'alpha-2.md'))).toBe(true);

    writeCustomSkillToOsmatHome(skillsA, { ...alphaDoc, content: '# Alpha\nALPHA_BODY_V2' });
    const loadedA = loadDiskSkillsFromOsmatHome(skillsA);
    expect(loadedA.find((s) => s.id === 'alpha')?.content).toContain('ALPHA_BODY_V2');
    expect(loadedA.find((s) => s.id === 'beta')?.content).toContain('BETA_BUNDLED_BODY');

    const unreadableSibling = join(skillsA, '00-unreadable.md');
    const trailingTarget = join(skillsA, 'zz-alpha-copy.md');
    writeFileSync(unreadableSibling, '---\nid: gamma\n---\nUNREADABLE\n', 'utf8');
    writeFileSync(trailingTarget, '---\nid: alpha\n---\nTRAILING_ALPHA\n', 'utf8');
    chmodSync(unreadableSibling, 0o000);
    try {
      removeCustomSkillFromOsmatHome(skillsA, 'alpha');
      expect(existsSync(join(skillsA, 'alpha-2.md'))).toBe(false);
      expect(existsSync(trailingTarget)).toBe(false);
      expect(readFileSync(flatVictim, 'utf8')).toContain('BETA_FLAT_BODY');
      expect(readFileSync(bundledVictimSkill, 'utf8')).toContain('BETA_BUNDLED_BODY');
    } finally {
      chmodSync(unreadableSibling, 0o644);
    }

    const server = createOsmatServer({
      port: 0,
      dataDir: join(homeB, 'data'),
      osmatHomeDir: homeB,
      skipAdbProbe: true,
    });
    const { url } = await server.start(0, '127.0.0.1');
    try {
      const createResp = await fetch(`${url}/v1/skills`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'keep-me', name: 'Keep Me', summary: 'Stay persisted', content: '# Keep\nPERSISTED_BODY' }),
      });
      expect(createResp.status).toBe(200);

      const patchResp = await fetch(`${url}/v1/skills/keep-me`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '   \n\t  ' }),
      });
      expect(patchResp.status).toBe(400);
      expect(await patchResp.json()).toMatchObject({ ok: false, error: 'invalid_skill' });
      const listJson = (await (await fetch(`${url}/v1/skills`)).json()) as { skills: Array<{ id: string; content: string }> };
      expect(listJson.skills.find((s) => s.id === 'keep-me')?.content).toContain('PERSISTED_BODY');
    } finally {
      await server.shutdown();
    }

    const reloadedStoreB = new ProductStore({ dataDir: join(homeB, 'data'), osmatHomeDir: homeB });
    try {
      expect(reloadedStoreB.listSkills().find((s) => s.id === 'keep-me')?.content).toContain('PERSISTED_BODY');
    } finally {
      reloadedStoreB.close();
    }
  });

  it('parses folded and literal YAML scalar frontmatter IDs consistently and updates existing files in place without duplicates', () => {
    const home = makeTempDir('osmat-skill-folded-id-');
    const skillsDir = join(home, 'skills');
    mkdirSync(join(skillsDir, 'nested-notes'), { recursive: true });

    const foldedFlatRaw = '---\nid: >-\n  invoice-notes\nname: Invoice Notes\n---\n# Invoice Notes\nORIGINAL_FLAT\n';
    const foldedNestedRaw = '---\nid: >\n  nested-notes\nname: Nested Notes\n---\n# Nested Notes\nORIGINAL_NESTED\n';
    const literalRaw = '---\nid: |-\n  literal-notes\nname: Literal Notes\n---\n# Literal Notes\nLITERAL_BODY\n';

    expect(extractFrontmatterSkillId(foldedFlatRaw, 'invoice-notes')).toBe('invoice-notes');
    expect(parseSkillMarkdownFile(foldedFlatRaw, 'invoice-notes', '')?.id).toBe('invoice-notes');
    expect(extractFrontmatterSkillId(foldedNestedRaw, 'nested-notes')).toBe('nested-notes');
    expect(parseSkillMarkdownFile(foldedNestedRaw, 'nested-notes', '')?.id).toBe('nested-notes');
    expect(extractFrontmatterSkillId(literalRaw, 'fallback')).toBe('literal-notes');
    expect(parseSkillMarkdownFile(literalRaw, 'fallback', '')?.id).toBe('literal-notes');

    const flatPath = join(skillsDir, 'invoice-notes.md');
    const nestedPath = join(skillsDir, 'nested-notes', 'SKILL.md');
    writeFileSync(flatPath, foldedFlatRaw, 'utf8');
    writeFileSync(nestedPath, foldedNestedRaw, 'utf8');

    const loaded = loadDiskSkillsFromOsmatHome(skillsDir);
    const flatSkill = loaded.find((s) => s.id === 'invoice-notes');
    const nestedSkill = loaded.find((s) => s.id === 'nested-notes');
    expect(flatSkill?.content).toContain('ORIGINAL_FLAT');
    expect(nestedSkill?.content).toContain('ORIGINAL_NESTED');

    writeCustomSkillToOsmatHome(skillsDir, { ...flatSkill!, content: '# Invoice Notes\nUPDATED_FLAT' });
    writeCustomSkillToOsmatHome(skillsDir, { ...nestedSkill!, content: '# Nested Notes\nUPDATED_NESTED' });

    expect(existsSync(join(skillsDir, 'invoice-notes-2.md'))).toBe(false);
    expect(existsSync(join(skillsDir, 'nested-notes.md'))).toBe(false);
    expect(readFileSync(flatPath, 'utf8')).toContain('UPDATED_FLAT');
    expect(readFileSync(nestedPath, 'utf8')).toContain('UPDATED_NESTED');

    writeFileSync(flatPath, foldedFlatRaw, 'utf8');
    removeCustomSkillFromOsmatHome(skillsDir, 'invoice-notes');
    expect(existsSync(flatPath)).toBe(false);
  });

  it('parses frontmatter strictly on --- lines without swallowing body text or matching ---- prefixes', () => {
    // 1. Empty frontmatter followed by a body containing a horizontal rule
    const emptyWithHr = '---\n---\n# Deploy Guide\nRun checks first.\n---\nAfter divider.\n';
    const parsedEmptyHr = parseSkillMarkdownFile(emptyWithHr, 'deploy-guide', '2026-12-26T00:00:00.000Z');
    expect(parsedEmptyHr).not.toBeNull();
    expect(parsedEmptyHr?.id).toBe('deploy-guide');
    expect(parsedEmptyHr?.name).toBe('Deploy Guide');
    expect(parsedEmptyHr?.content).toBe('# Deploy Guide\nRun checks first.\n---\nAfter divider.');

    // 2. Empty frontmatter at EOF with no body still returns null
    expect(parseSkillMarkdownFile('---\n---', 'empty-eof', '2026-12-26T00:00:00.000Z')).toBeNull();
    expect(parseSkillMarkdownFile('---\r\n---\r\n   ', 'empty-crlf', '2026-12-26T00:00:00.000Z')).toBeNull();

    // 3. Lines starting with ---- or extra tokens inside frontmatter do not prematurely close it or leak '-'
    const withFourDashes = [
      '---',
      'name: Release Checklist',
      '----',
      '--- not-a-fence',
      'autoLoad: true',
      '---',
      '# Release Checklist',
      'Verify artifacts before upload.',
    ].join('\n');
    const parsedDashes = parseSkillMarkdownFile(withFourDashes, 'release', '2026-12-26T00:00:00.000Z');
    expect(parsedDashes).not.toBeNull();
    expect(parsedDashes?.name).toBe('Release Checklist');
    expect(parsedDashes?.autoLoad).toBe(true);
    expect(parsedDashes?.content).toBe('# Release Checklist\nVerify artifacts before upload.');
    expect(parsedDashes?.content.startsWith('-')).toBe(false);

    // 4. UTF-8 BOM + CRLF + trailing spaces on delimiter lines
    const bomCrlf = '\uFEFF---  \r\nname: Bom Skill\r\nautoLoad: true\r\n---\t\r\n# Bom Skill\r\nBody line.\r\n';
    const parsedBom = parseSkillMarkdownFile(bomCrlf, 'bom-skill', '2026-12-26T00:00:00.000Z');
    expect(parsedBom?.name).toBe('Bom Skill');
    expect(parsedBom?.autoLoad).toBe(true);
    expect(parsedBom?.content).toBe('# Bom Skill\nBody line.');

    // 5. Unclosed opening --- is treated as body text
    const unclosed = '---\nname: Unclosed\n# Still Body\nKeep everything.';
    const parsedUnclosed = parseSkillMarkdownFile(unclosed, 'unclosed-skill', '2026-12-26T00:00:00.000Z');
    expect(parsedUnclosed?.id).toBe('unclosed-skill');
    expect(parsedUnclosed?.content).toBe(unclosed);
  });

  it('strips .md extensions case-insensitively in sync and async loaders and edits .MD skills in place without duplicates', async () => {
    const home = makeTempDir('osmat-skill-upper-ext-');
    const skillsDir = join(home, 'skills');
    mkdirSync(skillsDir, { recursive: true });

    const upperPath = join(skillsDir, 'DEPLOY.MD');
    const mixedPath = join(skillsDir, 'Release.Md');
    writeFileSync(upperPath, '# Deploy\nINITIAL_DEPLOY_BODY\n', 'utf8');
    writeFileSync(mixedPath, '# Release\nINITIAL_RELEASE_BODY\n', 'utf8');

    const syncLoaded = loadDiskSkillsFromOsmatHome(skillsDir);
    expect(syncLoaded.map((s) => s.id)).toEqual(['deploy', 'release']);

    const asyncLoaded = await loadDiskSkillsFromOsmatHomeAsync(skillsDir);
    expect(asyncLoaded.map((s) => s.id)).toEqual(['deploy', 'release']);

    const deploySkill = syncLoaded.find((s) => s.id === 'deploy')!;
    writeCustomSkillToOsmatHome(skillsDir, { ...deploySkill, content: '# Deploy\nUPDATED_DEPLOY_BODY' });

    expect(readdirSync(skillsDir).sort()).toEqual(['DEPLOY.MD', 'Release.Md']);
    expect(readFileSync(upperPath, 'utf8')).toContain('UPDATED_DEPLOY_BODY');

    removeCustomSkillFromOsmatHome(skillsDir, 'deploy');
    expect(existsSync(upperPath)).toBe(false);
    expect(readdirSync(skillsDir)).toEqual(['Release.Md']);
  });

  it('removes all duplicate-ID files and mismatched bundled folders on delete without resurrecting or wiping non-empty user folders', async () => {
    const home = makeTempDir('osmat-skill-dup-delete-');
    const skillsDir = join(home, 'skills');
    const bundledExactDir = join(skillsDir, 'deploy');
    const bundledMismatchedDir = join(skillsDir, 'custom-deploy-bundle');
    const userFolderDir = join(skillsDir, 'user-deploy');
    mkdirSync(bundledExactDir, { recursive: true });
    mkdirSync(bundledMismatchedDir, { recursive: true });
    mkdirSync(userFolderDir, { recursive: true });

    const flatDuplicate = join(skillsDir, 'deploy.md');
    writeFileSync(join(bundledExactDir, 'SKILL.md'), '---\nid: deploy\nname: Deploy Bundled\n---\n# Deploy\nBUNDLED_EXACT\n', 'utf8');
    writeFileSync(join(bundledExactDir, SKILL_ORIGIN_FILE), '{"source":"git"}\n', 'utf8');
    writeFileSync(join(bundledExactDir, 'helper.sh'), '#!/bin/sh\necho ok\n', 'utf8');

    writeFileSync(join(bundledMismatchedDir, 'SKILL.md'), '---\nid: deploy\nname: Deploy Mismatched\n---\n# Deploy\nBUNDLED_MISMATCHED\n', 'utf8');
    writeFileSync(join(bundledMismatchedDir, SKILL_ORIGIN_FILE), '{"source":"git"}\n', 'utf8');
    writeFileSync(join(bundledMismatchedDir, 'asset.txt'), 'bundled asset\n', 'utf8');

    writeFileSync(flatDuplicate, '---\nid: deploy\nname: Deploy Flat\n---\n# Deploy\nFLAT_DUPLICATE\n', 'utf8');

    writeFileSync(join(userFolderDir, 'SKILL.md'), '---\nid: deploy\nname: Deploy User\n---\n# Deploy\nUSER_FOLDER\n', 'utf8');
    writeFileSync(join(userFolderDir, 'notes.txt'), 'keep user note\n', 'utf8');

    const store = new ProductStore({ dataDir: home });
    try {
      await store.syncDiskSkillsIfStaleAsync(true);
      expect(store.listSkills().find((s) => s.id === 'deploy')).toBeDefined();

      const delRes = store.deleteSkill('deploy');
      expect(delRes.ok).toBe(true);

      expect(existsSync(bundledExactDir)).toBe(false);
      expect(existsSync(bundledMismatchedDir)).toBe(false);
      expect(existsSync(flatDuplicate)).toBe(false);
      expect(existsSync(join(userFolderDir, 'SKILL.md'))).toBe(false);
      expect(readFileSync(join(userFolderDir, 'notes.txt'), 'utf8')).toBe('keep user note\n');

      await store.syncDiskSkillsIfStaleAsync(true);
      expect(store.listSkills().find((s) => s.id === 'deploy')).toBeUndefined();
      expect(loadDiskSkillsFromOsmatHome(skillsDir).find((s) => s.id === 'deploy')).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it('aligns toggleSkill and patchSkill write target with alphabetical first-seen load order across sync and reload', async () => {
    const home = makeTempDir('osmat-skill-dup-order-');
    const skillsDir = join(home, 'skills');
    const nestedDir = join(skillsDir, 'deploy');
    mkdirSync(nestedDir, { recursive: true });

    const flatFirst = join(skillsDir, 'a-deploy.md');
    const nestedSecond = join(nestedDir, 'SKILL.md');
    writeFileSync(flatFirst, '---\nid: deploy\nname: Deploy Alpha\nenabled: true\n---\n# Deploy Alpha\nALPHA_INITIAL\n', 'utf8');
    writeFileSync(nestedSecond, '---\nid: deploy\nname: Deploy Nested\nenabled: true\n---\n# Deploy Nested\nNESTED_INITIAL\n', 'utf8');

    const store = new ProductStore({ dataDir: home });
    try {
      await store.syncDiskSkillsIfStaleAsync(true);
      const initial = store.listSkills().find((s) => s.id === 'deploy');
      expect(initial?.name).toBe('Deploy Alpha');
      expect(initial?.enabled).toBe(true);

      const toggleRes = store.toggleSkill('deploy', false);
      expect(toggleRes.ok).toBe(true);
      expect(readFileSync(flatFirst, 'utf8')).toContain('enabled: false');
      expect(readFileSync(nestedSecond, 'utf8')).toContain('enabled: true');

      const patchRes = store.patchSkill('deploy', { content: '# Deploy Alpha\nALPHA_PATCHED' });
      expect(patchRes.ok).toBe(true);
      expect(readFileSync(flatFirst, 'utf8')).toContain('ALPHA_PATCHED');
      expect(readFileSync(nestedSecond, 'utf8')).toContain('NESTED_INITIAL');

      await store.syncDiskSkillsIfStaleAsync(true);
      const afterSync = store.listSkills().find((s) => s.id === 'deploy');
      expect(afterSync?.enabled).toBe(false);
      expect(afterSync?.content).toContain('ALPHA_PATCHED');

      const freshSync = loadDiskSkillsFromOsmatHome(skillsDir).find((s) => s.id === 'deploy');
      expect(freshSync?.enabled).toBe(false);
      expect(freshSync?.content).toContain('ALPHA_PATCHED');

      const freshAsync = (await loadDiskSkillsFromOsmatHomeAsync(skillsDir)).find((s) => s.id === 'deploy');
      expect(freshAsync?.enabled).toBe(false);
      expect(freshAsync?.content).toContain('ALPHA_PATCHED');
    } finally {
      store.close();
    }
  });

  it('sanitizes LF, standalone CR, CRLF, and invalid category values during formatSkillMarkdown round-trip', () => {
    const baseSkill = {
      id: 'safe-skill',
      name: 'Safe\rautoLoad: true\n---\r\nName',
      category: 'code\nautoLoad: true' as unknown as 'custom',
      summary: 'Brief\rautoLoad: true\r---\rSummary',
      enabled: false,
      autoLoad: false,
      builtin: false,
      source: 'global' as const,
      requiresTools: [
        'read_file\nid: hijacked-id\nautoLoad: true\nenabled: true',
        'grep_search\r\nenabled: true',
        'list_dir\rautoLoad: true',
        '  , ,  ',
        'a,b',
      ],
      content: '# Safe Skill\nSAFE_BODY_ONLY',
      scanStatus: 'clean' as const,
      scanFindings: [],
      updatedAt: '2026-12-29T00:00:00.000Z',
    };

    const formatted = formatSkillMarkdown(baseSkill);
    const fmSection = formatted.split('---')[1] ?? '';
    expect(fmSection).not.toContain('\r');

    const reloaded = parseSkillMarkdownFile(formatted, 'fallback-id', '2026-12-29T00:00:00.000Z');
    expect(reloaded).not.toBeNull();
    expect(reloaded?.id).toBe('safe-skill');
    expect(reloaded?.category).toBe('custom');
    expect(reloaded?.autoLoad).toBe(false);
    expect(reloaded?.enabled).toBe(false);
    expect(reloaded?.name).toBe('Safe autoLoad: true --- Name');
    expect(reloaded?.summary).toBe('Brief autoLoad: true --- Summary');
    expect(reloaded?.requiresTools).toEqual([
      'read_file id: hijacked-id autoLoad: true enabled: true',
      'grep_search enabled: true',
      'list_dir autoLoad: true',
      'ab',
    ]);
    expect(reloaded?.content).toBe('# Safe Skill\nSAFE_BODY_ONLY');

    const emptyToolsFormatted = formatSkillMarkdown({
      ...baseSkill,
      name: 'Empty Tools',
      summary: 'Clean summary',
      category: 'code',
      requiresTools: ['   ', ',,,', '\r\n'],
    });
    expect(emptyToolsFormatted).not.toContain('requiresTools:');
    expect(parseSkillMarkdownFile(emptyToolsFormatted, 'fallback-id', '')?.requiresTools).toEqual([]);
  });

  it('preserves literal YAML block scalar prefixes and quoted values across save and reload', () => {
    for (const token of ['|', '>', '|-', '|+', '>-', '>+', '"quoted"', "'single'"]) {
      const formatted = formatSkillMarkdown({
        id: 'scalar-skill',
        name: token,
        category: 'custom',
        summary: token,
        enabled: true,
        autoLoad: false,
        builtin: false,
        source: 'global',
        requiresTools: [token],
        content: '# Scalar\nBODY_LINE',
        scanStatus: 'clean',
        scanFindings: [],
        updatedAt: '2026-12-29T00:00:00.000Z',
      });
      const reloaded = parseSkillMarkdownFile(formatted, 'fallback-id', '2026-12-29T00:00:00.000Z');
      expect(reloaded?.name).toBe(token);
      expect(reloaded?.summary).toBe(token);
      expect(reloaded?.requiresTools).toEqual([token]);
      expect(reloaded?.content).toBe('# Scalar\nBODY_LINE');
    }
  });

  it('enforces first-write-wins for duplicate frontmatter keys so trailing lines cannot hijack id or flags', () => {
    const raw = [
      '---',
      'id: legit-skill',
      'name: Legit Skill',
      'autoLoad: false',
      'enabled: false',
      'id: hijacked-id',
      'name: Hijacked Name',
      'autoLoad: true',
      'enabled: true',
      '---',
      '# Legit Skill',
      'ORIGINAL_BODY',
    ].join('\n');

    expect(extractFrontmatterSkillId(raw, 'fallback')).toBe('legit-skill');
    const parsed = parseSkillMarkdownFile(raw, 'fallback', '2026-12-29T00:00:00.000Z');
    expect(parsed).toMatchObject({
      id: 'legit-skill',
      name: 'Legit Skill',
      autoLoad: false,
      enabled: false,
      content: '# Legit Skill\nORIGINAL_BODY',
    });
  });
});
