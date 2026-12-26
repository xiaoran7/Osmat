/**
 * Shared Lightweight Server-Side Context Bootstrap (`context-bootstrap.ts`).
 * Loads scoped persistent memory (`MEMORY.md`, `USER.md`), disk skills (`skills/`),
 * and workspace `AGENTS.md` for each `(dataDir/OSMAT_HOME, cwd)` pair.
 * Author: Tanner
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { MemoryTargetFile, SkillDocument, SkillsRegistryPort } from '@osmat/protocol';
import { DeclarativeMemoryStore, SkillsRegistry } from '@osmat/harness';
import {
  buildOsmatHomeLayout,
  ensureOsmatHomeLayout,
  loadDiskSkillsFromOsmatHome,
  readOsmatMemoryFileSafe,
  resolveDefaultOsmatHomeDir,
  syncCustomSkillsWithOsmatHome,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { mergeSeedSkills } from './product-store-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import { DiskSkillSynchronizer, sameRealPath } from './skill-sync.js';

const agentsMdCache = new Map<string, { file: string; mtimeMs: number; content: string }>();

function cloneSkill(skill: SkillDocument): SkillDocument {
  return {
    ...skill,
    requiresTools: [...skill.requiresTools],
    scanFindings: [...skill.scanFindings],
  };
}

export function readWorkspaceAgentsMd(workspaceRoot: string): string | undefined {
  const absRoot = resolve(workspaceRoot);
  for (const name of ['AGENTS.md', 'AGENT.md', 'CLAUDE.md']) {
    const candidate = join(absRoot, name);
    if (!existsSync(candidate)) continue;
    try {
      const st = statSync(candidate);
      const cached = agentsMdCache.get(absRoot);
      if (cached && cached.file === candidate && cached.mtimeMs === st.mtimeMs) return cached.content;
      const content = readFileSync(candidate, 'utf8');
      if (agentsMdCache.size >= 32) {
        const oldest = agentsMdCache.keys().next().value;
        if (oldest !== undefined) agentsMdCache.delete(oldest);
      }
      agentsMdCache.set(absRoot, { file: candidate, mtimeMs: st.mtimeMs, content });
      return content;
    } catch {
      /* ignore unreadable instruction file */
    }
  }
  return undefined;
}

export interface ScopedAgentContext {
  osmatHomeDir: string;
  workspaceDir: string;
  layout: OsmatHomeLayout;
  memoryStore: DeclarativeMemoryStore;
  skillsRegistry: SkillsRegistryPort;
  agentsMdContent?: string;
  persistMemoryFiles: (target?: MemoryTargetFile) => void;
  reloadMemoryFromDisk: () => DeclarativeMemoryStore;
  persistSkills: () => void;
  refreshDiskSkills: (workspaceDir?: string) => void;
  refreshWorkspaceContext: (workspaceDir?: string) => { agentsMdContent?: string };
}

export function bootstrapScopedAgentContext(options: {
  osmatHomeDir?: string;
  workspaceDir: string;
}): ScopedAgentContext {
  const osmatHomeDir = options.osmatHomeDir?.trim()
    ? resolve(options.osmatHomeDir.trim())
    : resolveDefaultOsmatHomeDir();
  const workspaceDir = resolve(options.workspaceDir);
  const layout = buildOsmatHomeLayout(osmatHomeDir);

  const legacyMemoryPath = join(layout.rootDir, 'MEMORY.md');
  const legacyUserPath = join(layout.rootDir, 'USER.md');
  const loadMemoryStoreFromDisk = (): DeclarativeMemoryStore => {
    const memoryRaw =
      readOsmatMemoryFileSafe(layout.memoryFile, layout.configDiagnostics, 'memory/MEMORY.md')
      ?? readOsmatMemoryFileSafe(legacyMemoryPath, layout.configDiagnostics, 'MEMORY.md')
      ?? '';
    const userRaw =
      readOsmatMemoryFileSafe(layout.userMemoryFile, layout.configDiagnostics, 'memory/USER.md')
      ?? readOsmatMemoryFileSafe(legacyUserPath, layout.configDiagnostics, 'USER.md')
      ?? '';
    return new DeclarativeMemoryStore({ memoryRaw, userRaw });
  };

  let memoryStore = loadMemoryStoreFromDisk();
  const skillsDirExisted = existsSync(layout.skillsDir);
  const diskSkills = skillsDirExisted ? loadDiskSkillsFromOsmatHome(layout.skillsDir, 'global') : [];
  const baseSkillsRegistry = new SkillsRegistry(mergeSeedSkills(null, diskSkills, { hasDiskSkillsDir: skillsDirExisted }));
  const skillSync = new DiskSkillSynchronizer(layout.skillsDir);

  let projectById = new Map<string, SkillDocument>();
  const refreshProjectSkills = (targetWorkspaceDir?: string): void => {
    const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
    const projectSkillsDir = join(effectiveWorkspaceDir, '.Osmat', 'skills');
    const projectSkills = !sameRealPath(layout.skillsDir, projectSkillsDir)
      ? loadDiskSkillsFromOsmatHome(projectSkillsDir, 'project')
      : [];
    projectById = new Map(
      projectSkills.map((s) => [s.id, cloneSkill({ ...s, builtin: false, source: 'project' })]),
    );
  };
  refreshProjectSkills();

  const buildLayeredList = (): SkillDocument[] => {
    const byId = new Map<string, SkillDocument>();
    for (const s of baseSkillsRegistry.list()) {
      byId.set(s.id, cloneSkill({ ...s, source: s.builtin ? 'builtin' : (s.source ?? 'global') }));
    }
    for (const [id, proj] of projectById) {
      byId.set(id, cloneSkill(proj));
    }
    return Array.from(byId.values());
  };

  const skillsRegistry: SkillsRegistryPort = {
    list: () => buildLayeredList(),
    view: (id) => {
      const cleanId = id.trim();
      const proj = projectById.get(cleanId);
      if (proj) return cloneSkill(proj);
      const base = baseSkillsRegistry.view(cleanId);
      return base ? cloneSkill({ ...base, source: base.builtin ? 'builtin' : (base.source ?? 'global') }) : undefined;
    },
    create: (input) => {
      const candidateId = (input.id?.trim() || input.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
      if (candidateId && projectById.has(candidateId)) {
        return { ok: false, error: `Skill "${candidateId}" is defined in project .Osmat/skills/ and is read-only from global skill_manage.` };
      }
      return baseSkillsRegistry.create(input);
    },
    patch: (id, patch) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot patch project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      return baseSkillsRegistry.patch(id, patch);
    },
    toggle: (id, enabled) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot toggle project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      return baseSkillsRegistry.toggle(id, enabled);
    },
    delete: (id) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot delete project-scoped skill "${id.trim()}" via global skill_manage; remove it from <workspace>/.Osmat/skills/ directly.` };
      }
      return baseSkillsRegistry.delete(id);
    },
  };

  const mirrorLegacyRoot = basename(layout.rootDir).toLowerCase() !== '.osmat' && (
    existsSync(legacyMemoryPath) || existsSync(legacyUserPath)
  );

  const persistMemoryFiles = (target?: MemoryTargetFile): void => {
    ensureOsmatHomeLayout(osmatHomeDir);
    if (!target || target === 'MEMORY.md') {
      const serialized = memoryStore.serialize('MEMORY.md');
      writeAtomicUtf8Sync(layout.memoryFile, serialized, true);
      if (mirrorLegacyRoot) writeAtomicUtf8Sync(legacyMemoryPath, serialized, true);
    }
    if (!target || target === 'USER.md') {
      const serialized = memoryStore.serialize('USER.md');
      writeAtomicUtf8Sync(layout.userMemoryFile, serialized, true);
      if (mirrorLegacyRoot) writeAtomicUtf8Sync(legacyUserPath, serialized, true);
    }
  };

  const persistSkills = (): void => {
    ensureOsmatHomeLayout(osmatHomeDir);
    syncCustomSkillsWithOsmatHome(
      layout.skillsDir,
      baseSkillsRegistry.list().filter((s) => s.source !== 'project'),
    );
    skillSync.markClean();
  };

  const refreshDiskSkills = (targetWorkspaceDir?: string): void => {
    skillSync.reconcileIfStale(baseSkillsRegistry, () => undefined);
    refreshProjectSkills(targetWorkspaceDir);
  };

  const agentsMdContent = readWorkspaceAgentsMd(workspaceDir);

  const ctx: ScopedAgentContext = {
    osmatHomeDir,
    workspaceDir,
    layout,
    memoryStore,
    skillsRegistry,
    ...(agentsMdContent !== undefined ? { agentsMdContent } : {}),
    persistMemoryFiles,
    reloadMemoryFromDisk: () => {
      memoryStore = loadMemoryStoreFromDisk();
      ctx.memoryStore = memoryStore;
      return memoryStore;
    },
    persistSkills,
    refreshDiskSkills,
    refreshWorkspaceContext: (targetWorkspaceDir?: string) => {
      const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
      return {
        agentsMdContent: readWorkspaceAgentsMd(effectiveWorkspaceDir),
      };
    },
  };
  return ctx;
}
