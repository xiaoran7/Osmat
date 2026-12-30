/**
 * Shared Lightweight Server-Side Context Bootstrap (`context-bootstrap.ts`).
 * Loads scoped persistent memory (`MEMORY.md`, `USER.md`), disk skills (`skills/`),
 * and workspace `AGENTS.md` for each `(dataDir/OSMAT_HOME, cwd)` pair.
 * Author: Tanner
 */
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { MemoryTargetFile, SkillDocument, SkillsRegistryPort } from '@osmat/protocol';
import { DeclarativeMemoryStore, SkillsRegistry } from '@osmat/harness';
import {
  buildOsmatHomeLayout,
  ensureOsmatHomeLayout,
  loadDiskSkillsFromOsmatHome,
  readOsmatMemoryFileSafe,
  readOsmatMemoryFileSafeAsync,
  resolveDefaultOsmatHomeDir,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { mergeSeedSkills } from './product-store-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';
import { resolveEnabledProjectRules } from './rules-sync.js';
import { resolveEnabledProjectRulesAsync } from './rules-sync-async.js';
import {
  DiskSkillSynchronizer,
  loadCachedProjectSkillsAsync,
  resolveSafeProjectSkillsDir,
  resolveSafeProjectSkillsDirAsync,
  sameRealPath,
} from './skill-sync.js';

function cloneSkill(skill: SkillDocument): SkillDocument {
  return {
    ...skill,
    requiresTools: [...skill.requiresTools],
    scanFindings: [...skill.scanFindings],
  };
}

export function readWorkspaceAgentsMd(workspaceRoot: string, osmatHomeDir?: string): string | undefined {
  return resolveEnabledProjectRules(osmatHomeDir, workspaceRoot).content;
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
  reloadMemoryFromDiskAsync: () => Promise<DeclarativeMemoryStore>;
  persistSkills: () => void;
  refreshDiskSkills: (workspaceDir?: string) => void;
  refreshDiskSkillsAsync: (workspaceDir?: string) => Promise<void>;
  refreshWorkspaceContext: (workspaceDir?: string) => { agentsMdContent?: string };
  refreshWorkspaceContextAsync: (workspaceDir?: string) => Promise<{ agentsMdContent?: string }>;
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
      readOsmatMemoryFileSafe(layout.memoryFile, layout.configDiagnostics, 'memory/MEMORY.md', layout.rootDir)
      ?? readOsmatMemoryFileSafe(legacyMemoryPath, layout.configDiagnostics, 'MEMORY.md', layout.rootDir)
      ?? '';
    const userRaw =
      readOsmatMemoryFileSafe(layout.userMemoryFile, layout.configDiagnostics, 'memory/USER.md', layout.rootDir)
      ?? readOsmatMemoryFileSafe(legacyUserPath, layout.configDiagnostics, 'USER.md', layout.rootDir)
      ?? '';
    return new DeclarativeMemoryStore({ memoryRaw, userRaw });
  };

  const loadMemoryStoreFromDiskAsync = async (): Promise<DeclarativeMemoryStore> => {
    const [memoryPrimary, userPrimary] = await Promise.all([
      readOsmatMemoryFileSafeAsync(layout.memoryFile, layout.configDiagnostics, 'memory/MEMORY.md', layout.rootDir),
      readOsmatMemoryFileSafeAsync(layout.userMemoryFile, layout.configDiagnostics, 'memory/USER.md', layout.rootDir),
    ]);
    const [memoryFallback, userFallback] = await Promise.all([
      memoryPrimary === null
        ? readOsmatMemoryFileSafeAsync(legacyMemoryPath, layout.configDiagnostics, 'MEMORY.md', layout.rootDir)
        : Promise.resolve(null),
      userPrimary === null
        ? readOsmatMemoryFileSafeAsync(legacyUserPath, layout.configDiagnostics, 'USER.md', layout.rootDir)
        : Promise.resolve(null),
    ]);
    return new DeclarativeMemoryStore({
      memoryRaw: memoryPrimary ?? memoryFallback ?? '',
      userRaw: userPrimary ?? userFallback ?? '',
    });
  };

  let memoryStore = loadMemoryStoreFromDisk();
  const skillsDirExisted = existsSync(layout.skillsDir);
  const diskSkills = skillsDirExisted ? loadDiskSkillsFromOsmatHome(layout.skillsDir, 'global') : [];
  const baseSkillsRegistry = new SkillsRegistry(mergeSeedSkills(null, diskSkills, { hasDiskSkillsDir: skillsDirExisted }));
  const skillSync = new DiskSkillSynchronizer(layout.skillsDir);

  let projectById = new Map<string, SkillDocument>();
  const refreshProjectSkills = (targetWorkspaceDir?: string): void => {
    const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
    const projectSkillsDir = resolveSafeProjectSkillsDir(effectiveWorkspaceDir);
    const projectSkills =
      projectSkillsDir && !sameRealPath(layout.skillsDir, projectSkillsDir)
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
      ensureOsmatHomeLayout(osmatHomeDir);
      return skillSync.mutate(baseSkillsRegistry, () => undefined, () => undefined, { kind: 'create', input });
    },
    patch: (id, patch) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot patch project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      ensureOsmatHomeLayout(osmatHomeDir);
      return skillSync.mutate(baseSkillsRegistry, () => undefined, () => undefined, { kind: 'patch', id, patch });
    },
    toggle: (id, enabled) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot toggle project-scoped skill "${id.trim()}" via global skill_manage; edit <workspace>/.Osmat/skills/ directly.` };
      }
      ensureOsmatHomeLayout(osmatHomeDir);
      return skillSync.mutate(baseSkillsRegistry, () => undefined, () => undefined, { kind: 'toggle', id, enabled });
    },
    delete: (id) => {
      if (projectById.has(id.trim())) {
        return { ok: false, error: `Cannot delete project-scoped skill "${id.trim()}" via global skill_manage; remove it from <workspace>/.Osmat/skills/ directly.` };
      }
      ensureOsmatHomeLayout(osmatHomeDir);
      return skillSync.mutate(baseSkillsRegistry, () => undefined, () => undefined, { kind: 'delete', id });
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
    skillSync.reconcileIfStale(baseSkillsRegistry, () => undefined);
  };

  const refreshProjectSkillsAsync = async (targetWorkspaceDir?: string): Promise<void> => {
    const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
    const projectSkillsDir = await resolveSafeProjectSkillsDirAsync(effectiveWorkspaceDir);
    const projectSkills = projectSkillsDir
      ? await loadCachedProjectSkillsAsync(layout.skillsDir, projectSkillsDir)
      : [];
    projectById = new Map(
      projectSkills.map((s) => [s.id, cloneSkill({ ...s, builtin: false, source: 'project' })]),
    );
  };

  const refreshDiskSkills = (targetWorkspaceDir?: string): void => {
    skillSync.reconcileIfStale(baseSkillsRegistry, () => undefined);
    refreshProjectSkills(targetWorkspaceDir);
  };

  const defaultReloadMemoryFromDisk = (): DeclarativeMemoryStore => {
    memoryStore = loadMemoryStoreFromDisk();
    ctx.memoryStore = memoryStore;
    return memoryStore;
  };

  const defaultRefreshWorkspaceContext = (targetWorkspaceDir?: string): { agentsMdContent?: string } => {
    const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
    return {
      agentsMdContent: readWorkspaceAgentsMd(effectiveWorkspaceDir, osmatHomeDir),
    };
  };

  const agentsMdContent = readWorkspaceAgentsMd(workspaceDir, osmatHomeDir);

  const ctx: ScopedAgentContext = {
    osmatHomeDir,
    workspaceDir,
    layout,
    memoryStore,
    skillsRegistry,
    ...(agentsMdContent !== undefined ? { agentsMdContent } : {}),
    persistMemoryFiles,
    reloadMemoryFromDisk: defaultReloadMemoryFromDisk,
    reloadMemoryFromDiskAsync: async () => {
      if (ctx.reloadMemoryFromDisk !== defaultReloadMemoryFromDisk) {
        return ctx.reloadMemoryFromDisk();
      }
      memoryStore = await loadMemoryStoreFromDiskAsync();
      ctx.memoryStore = memoryStore;
      return memoryStore;
    },
    persistSkills,
    refreshDiskSkills,
    refreshDiskSkillsAsync: async (targetWorkspaceDir?: string) => {
      if (ctx.refreshDiskSkills !== refreshDiskSkills) {
        ctx.refreshDiskSkills(targetWorkspaceDir);
        return;
      }
      await Promise.all([
        skillSync.reconcileIfStaleAsync(baseSkillsRegistry, () => undefined),
        refreshProjectSkillsAsync(targetWorkspaceDir),
      ]);
    },
    refreshWorkspaceContext: defaultRefreshWorkspaceContext,
    refreshWorkspaceContextAsync: async (targetWorkspaceDir?: string) => {
      if (ctx.refreshWorkspaceContext !== defaultRefreshWorkspaceContext) {
        return ctx.refreshWorkspaceContext(targetWorkspaceDir);
      }
      const effectiveWorkspaceDir = targetWorkspaceDir?.trim() ? resolve(targetWorkspaceDir.trim()) : workspaceDir;
      const resolved = await resolveEnabledProjectRulesAsync(osmatHomeDir, effectiveWorkspaceDir);
      return { agentsMdContent: resolved.content };
    },
  };
  return ctx;
}
