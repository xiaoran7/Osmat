/**
 * Shared Lightweight Server-Side Context Bootstrap (`context-bootstrap.ts`).
 * Loads scoped persistent memory (`MEMORY.md`, `USER.md`), disk skills (`skills/`),
 * workspace `AGENTS.md`, and scoped MCP config paths for each `(OSMAT_HOME, cwd)` pair.
 * Author: Tanner
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { MemoryTargetFile } from '@osmat/protocol';
import { DeclarativeMemoryStore, SkillsRegistry } from '@osmat/harness';
import {
  ensureOsmatHomeLayout,
  loadDiskSkillsFromOsmatHome,
  resolveDefaultOsmatHomeDir,
  syncCustomSkillsWithOsmatHome,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { mergeSeedSkills } from './product-store-helpers.js';
import { writeAtomicUtf8Sync } from './product-store-io.js';

const agentsMdCache = new Map<string, { file: string; mtimeMs: number; content: string }>();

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

export function resolveScopedMcpConfigPaths(osmatHomeDir: string, workspaceDir: string): string[] {
  const absHome = resolve(osmatHomeDir);
  const absWs = resolve(workspaceDir);
  const envPath = (process.env.OSMAT_MCP_CONFIG ?? '').trim();
  const candidates = [
    ...(envPath ? [resolve(envPath)] : []),
    join(absHome, 'mcp.json'),
    join(absWs, '.mcp.json'),
    join(absWs, 'mcp.json'),
    join(absWs, '.osmat', 'mcp.json'),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

export interface ScopedAgentContext {
  osmatHomeDir: string;
  workspaceDir: string;
  layout: OsmatHomeLayout;
  memoryStore: DeclarativeMemoryStore;
  skillsRegistry: SkillsRegistry;
  agentsMdContent?: string;
  mcpConfigPaths: string[];
  persistMemoryFiles: (target?: MemoryTargetFile) => void;
  persistSkills: () => void;
  refreshDiskSkills: () => void;
  refreshWorkspaceContext: () => { agentsMdContent?: string; mcpConfigPaths: string[] };
}

export function bootstrapScopedAgentContext(options: {
  osmatHomeDir?: string;
  workspaceDir: string;
}): ScopedAgentContext {
  const osmatHomeDir = options.osmatHomeDir?.trim()
    ? resolve(options.osmatHomeDir.trim())
    : resolveDefaultOsmatHomeDir();
  const workspaceDir = resolve(options.workspaceDir);
  const layout = ensureOsmatHomeLayout(osmatHomeDir);

  const legacyMemoryPath = join(layout.rootDir, 'MEMORY.md');
  const legacyUserPath = join(layout.rootDir, 'USER.md');
  const memoryRaw =
    (existsSync(layout.memoryFile) ? readFileSync(layout.memoryFile, 'utf8') : '') ||
    (existsSync(legacyMemoryPath) ? readFileSync(legacyMemoryPath, 'utf8') : '');
  const userRaw =
    (existsSync(layout.userMemoryFile) ? readFileSync(layout.userMemoryFile, 'utf8') : '') ||
    (existsSync(legacyUserPath) ? readFileSync(legacyUserPath, 'utf8') : '');

  const memoryStore = new DeclarativeMemoryStore({ memoryRaw, userRaw });
  const diskSkills = loadDiskSkillsFromOsmatHome(layout.skillsDir);
  const skillsRegistry = new SkillsRegistry(mergeSeedSkills(diskSkills));
  const mirrorLegacyRoot = basename(layout.rootDir).toLowerCase() !== '.osmat' && (
    existsSync(legacyMemoryPath) || existsSync(legacyUserPath)
  );

  const persistMemoryFiles = (target?: MemoryTargetFile): void => {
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
    syncCustomSkillsWithOsmatHome(layout.skillsDir, skillsRegistry.list());
  };

  const refreshDiskSkills = (): void => {
    const latestDisk = loadDiskSkillsFromOsmatHome(layout.skillsDir);
    if (latestDisk.length === 0) return;
    const existingIds = new Set(skillsRegistry.list().map((s) => s.id));
    for (const ds of latestDisk) {
      if (!existingIds.has(ds.id)) {
        skillsRegistry.create({
          id: ds.id,
          name: ds.name,
          category: ds.category,
          summary: ds.summary,
          content: ds.content,
          autoLoad: ds.autoLoad,
          enabled: ds.enabled,
          requiresTools: ds.requiresTools,
        });
      }
    }
  };

  const agentsMdContent = readWorkspaceAgentsMd(workspaceDir);
  const mcpConfigPaths = resolveScopedMcpConfigPaths(osmatHomeDir, workspaceDir);

  return {
    osmatHomeDir,
    workspaceDir,
    layout,
    memoryStore,
    skillsRegistry,
    ...(agentsMdContent !== undefined ? { agentsMdContent } : {}),
    mcpConfigPaths,
    persistMemoryFiles,
    persistSkills,
    refreshDiskSkills,
    refreshWorkspaceContext: () => ({
      agentsMdContent: readWorkspaceAgentsMd(workspaceDir),
      mcpConfigPaths: resolveScopedMcpConfigPaths(osmatHomeDir, workspaceDir),
    }),
  };
}
