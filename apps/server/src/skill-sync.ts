/**
 * Server-side disk skill synchronization and layered per-workspace skill resolution (`skill-sync.ts`).
 * - Reconciles global `~/.Osmat/skills/` (insert, update, delete, including empty directories)
 * - Writes/deletes only the single mutated skill file incrementally to avoid O(N^2) disk rewrites
 * - Layers `builtin` -> `global` -> `project` (`<workspaceRoot>/.Osmat/skills/`) into an immutable scoped view
 * - Never persists project-scoped skills into global SQLite or `~/.Osmat/skills/`
 * Author: Tanner
 */
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SkillCategory, SkillDocument, SkillsRegistryPort } from '@osmat/protocol';
import type { SkillsRegistry } from '@osmat/harness';
import {
  computeDiskSkillsSignature,
  loadDiskSkillsFromOsmatHome,
  removeCustomSkillFromOsmatHome,
  syncCustomSkillsWithOsmatHome,
  writeCustomSkillToOsmatHome,
} from './osmat-home.js';
import type { ProductStore } from './product-store.js';

function cloneSkill(skill: SkillDocument): SkillDocument {
  return {
    ...skill,
    requiresTools: [...skill.requiresTools],
    scanFindings: [...skill.scanFindings],
  };
}

function skillsEqual(a: SkillDocument, b: SkillDocument): boolean {
  if (
    a.name !== b.name ||
    a.category !== b.category ||
    a.summary !== b.summary ||
    a.content !== b.content ||
    a.autoLoad !== b.autoLoad ||
    a.enabled !== b.enabled ||
    a.scanStatus !== b.scanStatus
  ) {
    return false;
  }
  if (a.requiresTools.length !== b.requiresTools.length) return false;
  for (let i = 0; i < a.requiresTools.length; i += 1) {
    if (a.requiresTools[i] !== b.requiresTools[i]) return false;
  }
  return true;
}

export class DiskSkillSynchronizer {
  private lastSyncAt = 0;
  private lastSignature: string | null = null;

  constructor(private readonly skillsDir: string | null) {
    if (this.skillsDir) {
      this.lastSignature = computeDiskSkillsSignature(this.skillsDir);
      this.lastSyncAt = Date.now();
    }
  }

  markClean(): void {
    if (!this.skillsDir) return;
    this.lastSignature = computeDiskSkillsSignature(this.skillsDir);
    this.lastSyncAt = Date.now();
  }

  reconcileIfStale(
    skillsRegistry: SkillsRegistry,
    onChanged: () => void,
    force = false,
  ): boolean {
    if (!this.skillsDir) return false;
    const now = Date.now();
    const signature = computeDiskSkillsSignature(this.skillsDir);
    if (!force && signature === this.lastSignature && now - this.lastSyncAt < 2_000) {
      return false;
    }
    this.lastSyncAt = now;
    this.lastSignature = signature;

    const diskSkills = loadDiskSkillsFromOsmatHome(this.skillsDir, 'global');
    const diskById = new Map<string, SkillDocument>();
    for (const ds of diskSkills) {
      diskById.set(ds.id, ds);
    }

    let changed = false;
    const current = skillsRegistry.list();
    const currentById = new Map<string, SkillDocument>(current.map((s) => [s.id, s]));

    // 1. Delete custom skills removed from disk (including when diskSkills is empty)
    for (const existing of current) {
      if (existing.builtin) continue;
      if (!diskById.has(existing.id)) {
        if (skillsRegistry.delete(existing.id).ok) {
          changed = true;
        }
      }
    }

    // 2. Insert new disk skills and update modified disk skills
    for (const [id, ds] of diskById) {
      const existing = currentById.get(id);
      if (existing?.builtin) continue;
      if (!existing || !skillsEqual(existing, ds)) {
        skillsRegistry.upsertFromDisk(ds);
        changed = true;
      }
    }

    if (changed) {
      onChanged();
    }
    return changed;
  }

  persist(skillsRegistry: SkillsRegistry, onPersisted: (list: SkillDocument[]) => void): void {
    const list = skillsRegistry.list().filter((s) => s.source !== 'project');
    if (this.skillsDir) {
      syncCustomSkillsWithOsmatHome(this.skillsDir, list);
      this.markClean();
    }
    onPersisted(list);
  }

  mutate(
    skillsRegistry: SkillsRegistry,
    onDiskChanged: () => void,
    onPersisted: (list: SkillDocument[]) => void,
    op:
      | { kind: 'create'; input: { id?: string; name: string; category?: SkillCategory; summary: string; content: string; autoLoad?: boolean; enabled?: boolean; requiresTools?: string[] } }
      | { kind: 'patch'; id: string; patch: Partial<Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>> }
      | { kind: 'toggle'; id: string; enabled: boolean }
      | { kind: 'delete'; id: string },
  ) {
    this.reconcileIfStale(skillsRegistry, onDiskChanged);
    const commitIncremental = () => {
      this.markClean();
      onPersisted(skillsRegistry.list().filter((s) => s.source !== 'project'));
    };
    if (op.kind === 'create') {
      const res = skillsRegistry.create(op.input);
      if (res.ok) {
        if (this.skillsDir && res.skill) writeCustomSkillToOsmatHome(this.skillsDir, res.skill);
        commitIncremental();
      }
      return res;
    }
    if (op.kind === 'patch') {
      const res = skillsRegistry.patch(op.id, op.patch);
      if (res.ok) {
        if (this.skillsDir && res.skill && !res.skill.builtin) writeCustomSkillToOsmatHome(this.skillsDir, res.skill);
        commitIncremental();
      }
      return res;
    }
    if (op.kind === 'toggle') {
      const res = skillsRegistry.toggle(op.id, op.enabled);
      if (res.ok) {
        if (this.skillsDir && res.skill && !res.skill.builtin) writeCustomSkillToOsmatHome(this.skillsDir, res.skill);
        commitIncremental();
      }
      return res;
    }
    const res = skillsRegistry.delete(op.id);
    if (res.ok) {
      if (this.skillsDir) removeCustomSkillFromOsmatHome(this.skillsDir, op.id);
      commitIncremental();
    }
    return res;
  }
}

export function sameRealPath(dirA: string | null | undefined, dirB: string): boolean {
  if (!dirA || !existsSync(dirA) || !existsSync(dirB)) return false;
  try {
    return realpathSync(dirA) === realpathSync(dirB);
  } catch {
    return resolve(dirA) === resolve(dirB);
  }
}

export interface WorkspaceSkillResolution {
  skills: SkillDocument[];
  registry: SkillsRegistryPort;
  projectSkillIds: string[];
}

/**
 * Resolves layered skills for a workspace (`builtin` < `global` < `project`).
 * Returns an immutable scoped `SkillsRegistryPort` view that never persists project skills
 * into global SQLite or `~/.Osmat/skills/`.
 */
export function resolveWorkspaceSkills(
  productStore: ProductStore,
  workspaceRoot?: string | null,
): WorkspaceSkillResolution {
  const projectSkillsDir = workspaceRoot?.trim() ? join(resolve(workspaceRoot.trim()), '.Osmat', 'skills') : null;
  const projectSkills: SkillDocument[] =
    projectSkillsDir && !sameRealPath(productStore.osmatHome?.skillsDir, projectSkillsDir)
      ? loadDiskSkillsFromOsmatHome(projectSkillsDir, 'project')
      : [];

  const projectById = new Map<string, SkillDocument>(
    projectSkills.map((s) => [s.id, cloneSkill({ ...s, builtin: false, source: 'project' })]),
  );

  const buildLayeredList = (): SkillDocument[] => {
    const base = productStore.listSkills();
    const byId = new Map<string, SkillDocument>();
    for (const s of base) {
      byId.set(s.id, cloneSkill({ ...s, source: s.builtin ? 'builtin' : (s.source ?? 'global') }));
    }
    for (const [id, proj] of projectById) {
      byId.set(id, cloneSkill(proj));
    }
    return Array.from(byId.values());
  };

  const registry: SkillsRegistryPort = {
    list: () => buildLayeredList(),
    view: (id) => {
      const cleanId = id.trim();
      const proj = projectById.get(cleanId);
      if (proj) return cloneSkill(proj);
      const globalSkill = productStore.getSkill(cleanId);
      return globalSkill ? cloneSkill({ ...globalSkill, source: globalSkill.builtin ? 'builtin' : (globalSkill.source ?? 'global') }) : undefined;
    },
    create: (input) => {
      const candidateId = (input.id?.trim() || input.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
      if (candidateId && projectById.has(candidateId)) {
        return { ok: false, error: `Skill "${candidateId}" is defined in project .Osmat/skills/ and is read-only from global skill_manage.` };
      }
      return productStore.createSkill(input);
    },
    patch: (id, patch) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot patch project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      return productStore.patchSkill(id, patch);
    },
    toggle: (id, enabled) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot toggle project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      return productStore.toggleSkill(id, enabled);
    },
    delete: (id) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot delete project-scoped skill "${id.trim()}" via global skill_manage; remove it from <workspace>/.Osmat/skills/ directly.` };
      }
      return productStore.deleteSkill(id);
    },
  };

  return {
    skills: buildLayeredList(),
    registry,
    projectSkillIds: Array.from(projectById.keys()),
  };
}
