/**
 * Regression tests for scoped skill persistence across concurrent/sibling sessions sharing one OSMAT_HOME.
 * Author: Tanner
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapScopedAgentContext } from '../src/context-bootstrap.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function listSkillFiles(skillsDir: string): string[] {
  if (!existsSync(skillsDir)) return [];
  return readdirSync(skillsDir).sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('scoped skill persistence across sibling sessions', () => {
  it('preserves sibling global custom skills when two scoped sessions share one osmatHomeDir', () => {
    const sharedHome = makeTempDir('osmat-shared-home-');
    const projA = makeTempDir('osmat-proj-a-');
    const projB = makeTempDir('osmat-proj-b-');

    const ctxA = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projA });
    const ctxB = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projB });

    const createdA = ctxA.skillsRegistry.create({
      id: 'skill-alpha',
      name: 'Skill Alpha',
      summary: 'Created by session A',
      content: 'Alpha instructions',
    });
    expect(createdA.ok).toBe(true);
    ctxA.persistSkills();
    expect(listSkillFiles(ctxA.layout.skillsDir)).toContain('skill-alpha.md');

    const createdB = ctxB.skillsRegistry.create({
      id: 'skill-beta',
      name: 'Skill Beta',
      summary: 'Created by session B',
      content: 'Beta instructions',
    });
    expect(createdB.ok).toBe(true);
    ctxB.persistSkills();

    const filesAfterB = listSkillFiles(ctxB.layout.skillsDir);
    expect(filesAfterB).toContain('skill-alpha.md');
    expect(filesAfterB).toContain('skill-beta.md');

    // Session B reconciled skill-alpha during mutate; session A sees skill-beta after refresh
    expect(ctxB.skillsRegistry.view('skill-alpha')?.content).toContain('Alpha instructions');
    expect(ctxB.skillsRegistry.view('skill-beta')?.content).toContain('Beta instructions');
    ctxA.refreshDiskSkills();
    expect(ctxA.skillsRegistry.view('skill-alpha')?.content).toContain('Alpha instructions');
    expect(ctxA.skillsRegistry.view('skill-beta')?.content).toContain('Beta instructions');

    // Fresh restarted context sees both global custom skills
    const restarted = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projA });
    expect(restarted.skillsRegistry.view('skill-alpha')?.summary).toBe('Created by session A');
    expect(restarted.skillsRegistry.view('skill-beta')?.summary).toBe('Created by session B');
  });

  it('reconciles before cross-session patch, toggle, and delete without losing sibling skills', () => {
    const sharedHome = makeTempDir('osmat-shared-home-lifecycle-');
    const projA = makeTempDir('osmat-proj-a-lifecycle-');
    const projB = makeTempDir('osmat-proj-b-lifecycle-');

    const ctxA = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projA });
    const ctxB = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projB });

    expect(ctxA.skillsRegistry.create({
      id: 'skill-keep',
      name: 'Skill Keep',
      summary: 'Must survive sibling mutations',
      content: 'Keep body',
    }).ok).toBe(true);
    expect(ctxA.skillsRegistry.create({
      id: 'skill-target',
      name: 'Skill Target',
      summary: 'Initial summary',
      content: 'Initial body',
    }).ok).toBe(true);

    // Session B has never refreshed; patch reconciles disk first and updates only skill-target
    const patched = ctxB.skillsRegistry.patch('skill-target', {
      summary: 'Updated by session B',
      content: 'Updated body',
    });
    expect(patched.ok).toBe(true);
    expect(existsSync(join(ctxB.layout.skillsDir, 'skill-keep.md'))).toBe(true);
    expect(existsSync(join(ctxB.layout.skillsDir, 'skill-target.md'))).toBe(true);

    // Disable skill-target from session B and verify persistence across restart
    const toggled = ctxB.skillsRegistry.toggle('skill-target', false);
    expect(toggled.ok).toBe(true);
    expect(toggled.skill?.enabled).toBe(false);

    const afterToggle = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projA });
    expect(afterToggle.skillsRegistry.view('skill-keep')?.content).toContain('Keep body');
    expect(afterToggle.skillsRegistry.view('skill-target')?.summary).toBe('Updated by session B');
    expect(afterToggle.skillsRegistry.view('skill-target')?.enabled).toBe(false);

    // Delete skill-target from session B; skill-keep remains intact on disk and after restart
    const deleted = ctxB.skillsRegistry.delete('skill-target');
    expect(deleted.ok).toBe(true);
    ctxB.persistSkills();
    expect(existsSync(join(ctxB.layout.skillsDir, 'skill-target.md'))).toBe(false);
    expect(existsSync(join(ctxB.layout.skillsDir, 'skill-keep.md'))).toBe(true);

    const afterDelete = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projB });
    expect(afterDelete.skillsRegistry.view('skill-target')).toBeUndefined();
    expect(afterDelete.skillsRegistry.view('skill-keep')?.content).toContain('Keep body');
  });

  it('keeps project-scoped skills read-only and never leaks them into shared global skillsDir', () => {
    const sharedHome = makeTempDir('osmat-shared-home-proj-');
    const projA = makeTempDir('osmat-proj-a-guard-');
    const projB = makeTempDir('osmat-proj-b-guard-');

    mkdirSync(join(projB, '.Osmat', 'skills'), { recursive: true });
    writeFileSync(
      join(projB, '.Osmat', 'skills', 'proj-only.md'),
      '---\nid: proj-only\nname: Proj Only\nsummary: Project scoped\n---\nProject body\n',
      'utf8',
    );

    const ctxA = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projA });
    const ctxB = bootstrapScopedAgentContext({ osmatHomeDir: sharedHome, workspaceDir: projB });

    expect(ctxA.skillsRegistry.create({
      id: 'global-sibling',
      name: 'Global Sibling',
      summary: 'Global skill from A',
      content: 'Global body',
    }).ok).toBe(true);

    // All mutations against project-scoped skill are rejected before touching disk
    expect(ctxB.skillsRegistry.create({ id: 'proj-only', name: 'Proj Only', summary: 'x', content: 'y' }).ok).toBe(false);
    expect(ctxB.skillsRegistry.patch('proj-only', { summary: 'mutated' }).ok).toBe(false);
    expect(ctxB.skillsRegistry.toggle('proj-only', false).ok).toBe(false);
    expect(ctxB.skillsRegistry.delete('proj-only').ok).toBe(false);

    // Calling persistSkills() on session B reconciles disk without deleting global-sibling or leaking proj-only
    ctxB.persistSkills();
    expect(existsSync(join(ctxB.layout.skillsDir, 'proj-only.md'))).toBe(false);
    expect(existsSync(join(ctxB.layout.skillsDir, 'global-sibling.md'))).toBe(true);
    expect(ctxB.skillsRegistry.view('global-sibling')?.content).toContain('Global body');
    expect(ctxB.skillsRegistry.view('proj-only')?.source).toBe('project');
  });
});
