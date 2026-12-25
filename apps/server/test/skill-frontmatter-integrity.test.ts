import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOsmatServer } from '../src/index.js';
import {
  extractFrontmatterSkillId,
  loadDiskSkillsFromOsmatHome,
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
});
