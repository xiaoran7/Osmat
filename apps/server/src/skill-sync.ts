/**
 * Server-side disk skill synchronization and layered per-workspace skill resolution (`skill-sync.ts`).
 * - Reconciles global `~/.Osmat/skills/` (insert, update, delete, including empty directories)
 * - Writes/deletes only the single mutated skill file incrementally to avoid O(N^2) disk rewrites
 * - Layers `builtin` -> `global` -> `project` (`<workspaceRoot>/.Osmat/skills/`) into an immutable scoped view
 * - Never persists project-scoped skills into global SQLite or `~/.Osmat/skills/`
 * Author: Tanner
 */
import { existsSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { SkillCategory, SkillDocument, SkillsRegistryPort } from '@osmat/protocol';
import type { SkillsRegistry } from '@osmat/harness';
import {
  computeDiskSkillsSignature,
  computeDiskSkillsSignatureAsync,
  loadDiskSkillsFromOsmatHome,
  loadDiskSkillsFromOsmatHomeAsync,
  removeCustomSkillFromOsmatHome,
  syncCustomSkillsWithOsmatHome,
  writeCustomSkillToOsmatHome,
} from './osmat-home.js';
import type { ProductStore } from './product-store.js';

const DISK_SKILL_SYNC_TTL_MS = 2_000;
const PROJECT_SKILL_CACHE_MAX_ENTRIES = 32;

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
    a.scanStatus !== b.scanStatus ||
    a.directory !== b.directory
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
  private mutationGeneration = 0;
  private inFlightReconcile: Promise<boolean> | null = null;

  constructor(private readonly skillsDir: string | null) {
    if (this.skillsDir) {
      this.lastSignature = computeDiskSkillsSignature(this.skillsDir);
      this.lastSyncAt = Date.now();
    }
  }

  markClean(): void {
    this.mutationGeneration += 1;
    if (!this.skillsDir) return;
    this.lastSignature = computeDiskSkillsSignature(this.skillsDir);
    this.lastSyncAt = Date.now();
  }

  private applyDiskSkills(
    skillsRegistry: SkillsRegistry,
    diskSkills: SkillDocument[],
    onChanged: () => void,
  ): boolean {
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

  reconcileIfStale(
    skillsRegistry: SkillsRegistry,
    onChanged: () => void,
    force = false,
  ): boolean {
    if (!this.skillsDir) return false;
    const now = Date.now();
    const signature = computeDiskSkillsSignature(this.skillsDir);
    if (!force && signature === this.lastSignature) {
      this.lastSyncAt = now;
      return false;
    }
    this.lastSyncAt = now;
    this.lastSignature = signature;

    const diskSkills = loadDiskSkillsFromOsmatHome(this.skillsDir, 'global');
    return this.applyDiskSkills(skillsRegistry, diskSkills, onChanged);
  }

  async reconcileIfStaleAsync(
    skillsRegistry: SkillsRegistry,
    onChanged: () => void,
    force = false,
  ): Promise<boolean> {
    if (!this.skillsDir) return false;
    const now = Date.now();
    if (!force && this.lastSignature !== null && now - this.lastSyncAt < DISK_SKILL_SYNC_TTL_MS) {
      return false;
    }
    if (!force && this.inFlightReconcile) {
      return this.inFlightReconcile;
    }
    if (force && this.inFlightReconcile) {
      await this.inFlightReconcile;
    }

    const skillsDir = this.skillsDir;
    const startGeneration = this.mutationGeneration;
    const task = (async (): Promise<boolean> => {
      const signature = await computeDiskSkillsSignatureAsync(skillsDir);
      if (this.mutationGeneration !== startGeneration) {
        return false;
      }
      const checkedAt = Date.now();
      if (!force && signature === this.lastSignature) {
        this.lastSyncAt = checkedAt;
        return false;
      }
      const diskSkills = await loadDiskSkillsFromOsmatHomeAsync(skillsDir, 'global');
      if (this.mutationGeneration !== startGeneration) {
        return false;
      }
      this.lastSyncAt = Date.now();
      this.lastSignature = signature;
      return this.applyDiskSkills(skillsRegistry, diskSkills, onChanged);
    })();

    this.inFlightReconcile = task;
    try {
      return await task;
    } finally {
      if (this.inFlightReconcile === task) {
        this.inFlightReconcile = null;
      }
    }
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

async function sameRealPathAsync(dirA: string | null | undefined, dirB: string): Promise<boolean> {
  if (!dirA) return false;
  try {
    const [realA, realB] = await Promise.all([realpath(dirA), realpath(dirB)]);
    return realA === realB;
  } catch {
    return resolve(dirA) === resolve(dirB);
  }
}

interface ProjectSkillCacheEntry {
  signature: string;
  lastCheckedAt: number;
  skills: SkillDocument[];
}

const projectSkillCache = new Map<string, ProjectSkillCacheEntry>();
const projectSkillInFlight = new Map<string, Promise<SkillDocument[]>>();

function setProjectSkillCache(key: string, entry: ProjectSkillCacheEntry): void {
  if (projectSkillCache.has(key)) {
    projectSkillCache.delete(key);
  } else if (projectSkillCache.size >= PROJECT_SKILL_CACHE_MAX_ENTRIES) {
    const oldestKey = projectSkillCache.keys().next().value;
    if (oldestKey !== undefined) {
      projectSkillCache.delete(oldestKey);
    }
  }
  projectSkillCache.set(key, entry);
}

async function loadCachedProjectSkillsAsync(
  globalSkillsDir: string | null | undefined,
  projectSkillsDir: string,
  forceRefresh = false,
): Promise<SkillDocument[]> {
  if (globalSkillsDir && resolve(globalSkillsDir) === projectSkillsDir) {
    return [];
  }
  const now = Date.now();
  const cached = projectSkillCache.get(projectSkillsDir);
  if (!forceRefresh && cached && now - cached.lastCheckedAt < DISK_SKILL_SYNC_TTL_MS) {
    setProjectSkillCache(projectSkillsDir, cached);
    return cached.skills;
  }
  const existingFlight = projectSkillInFlight.get(projectSkillsDir);
  if (!forceRefresh && existingFlight) {
    return existingFlight;
  }
  if (forceRefresh && existingFlight) {
    await existingFlight;
  }

  const task = (async (): Promise<SkillDocument[]> => {
    if (await sameRealPathAsync(globalSkillsDir, projectSkillsDir)) {
      return [];
    }
    const signature = await computeDiskSkillsSignatureAsync(projectSkillsDir);
    const prev = projectSkillCache.get(projectSkillsDir);
    if (!forceRefresh && prev && prev.signature === signature) {
      setProjectSkillCache(projectSkillsDir, { ...prev, lastCheckedAt: Date.now() });
      return prev.skills;
    }
    const skills = signature === 'empty'
      ? []
      : await loadDiskSkillsFromOsmatHomeAsync(projectSkillsDir, 'project');
    setProjectSkillCache(projectSkillsDir, {
      signature,
      lastCheckedAt: Date.now(),
      skills,
    });
    return skills;
  })();

  projectSkillInFlight.set(projectSkillsDir, task);
  try {
    return await task;
  } finally {
    if (projectSkillInFlight.get(projectSkillsDir) === task) {
      projectSkillInFlight.delete(projectSkillsDir);
    }
  }
}

export interface WorkspaceSkillResolution {
  skills: SkillDocument[];
  registry: SkillsRegistryPort;
  projectSkillIds: string[];
}

function buildWorkspaceSkillResolution(
  productStore: ProductStore,
  projectSkills: SkillDocument[],
  skipGlobalSync: boolean,
): WorkspaceSkillResolution {
  const projectById = new Map<string, SkillDocument>(
    projectSkills.map((s) => [s.id, cloneSkill({ ...s, builtin: false, source: 'project' })]),
  );

  const readOpts = skipGlobalSync ? { skipSync: true } : undefined;
  const buildLayeredList = (): SkillDocument[] => {
    const base = productStore.listSkills(readOpts);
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
      const globalSkill = productStore.getSkill(cleanId, readOpts);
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

  return buildWorkspaceSkillResolution(productStore, projectSkills, false);
}

/**
 * Async cached variant of `resolveWorkspaceSkills` for hot HTTP/SSE paths.
 * Uses TTL+signature caching for both global and project skills and returns a
 * `SkillsRegistryPort` whose `list()` and `view()` perform zero synchronous disk I/O.
 */
export async function resolveWorkspaceSkillsAsync(
  productStore: ProductStore,
  workspaceRoot?: string | null,
  options?: { forceRefresh?: boolean },
): Promise<WorkspaceSkillResolution> {
  const forceRefresh = options?.forceRefresh === true;
  const projectSkillsDir = workspaceRoot?.trim() ? join(resolve(workspaceRoot.trim()), '.Osmat', 'skills') : null;
  const [, projectSkills] = await Promise.all([
    productStore.syncDiskSkillsIfStaleAsync(forceRefresh),
    projectSkillsDir
      ? loadCachedProjectSkillsAsync(productStore.osmatHome?.skillsDir, projectSkillsDir, forceRefresh)
      : Promise.resolve([]),
  ]);

  return buildWorkspaceSkillResolution(productStore, projectSkills, true);
}
