/**
 * Osmat v2.5.0 High-Performance Persistent Product State Store (`ProductStore`).
 * - Backed by embedded native `node:sqlite` (WAL + mmap + FTS5 + Prepared Statements) when `dataDir` is set
 *   with transparent fallback to debounced atomic JSON persistence for memory-only / legacy runtimes
 * - Hot-session LRU cache (16 active sessions) + lazy on-demand entry loading & separated checkpoint blobs
 * - O(1) incremental entry appends (`appendSessionEntriesFast`) & zero-copy summary projections (`listSessionSummaries`)
 * - Monotonic `revision` counter powering zero-serialization ETag/304 & response caching
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { hasTodoWriteEntries, resolveBranchTodos, resolveEffectiveSessionLeafId, truncateSessionTreeEntries } from '@osmat/protocol';
import type {
  DeclarativeMemoryState, FileCheckpointRecord,
  MemoryMutationResult, MemoryTargetFile, PersistentChatSession, RunStreamSseEvent,
  SessionTreeEntry, SkillCategory, SkillDocument, TodoChecklistItem, ToolApprovalDecision, WireUserMessage,
} from '@osmat/protocol';
import { DeclarativeMemoryStore, SessionPromptCache, SkillsRegistry, sessionBranch } from '@osmat/harness';
import {
  ensureOsmatHomeLayout,
  loadDiskSkillsFromOsmatHome,
  readOsmatConfigOverrides,
  syncCustomSkillsWithOsmatHome,
  syncOsmatConfigFile,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { ProductRunRegistry } from './product-run-registry.js';
import {
  ProductSqliteEngine, tryLoadNodeSqlite,
  type SessionSearchHit, type SessionSummaryRow,
} from './product-sqlite.js';
import {
  applyOriginSafeSettingsPatch, applySessionMetaPatch, buildDefaultProductSettings, buildNewSessionRecord,
  cloneEntry, cloneSession, derivePreview, formatSessionExportMarkdown,
  maskSecretKey, mergeSeedSkills, normalizeProductSettings, searchHotSessionsInMemory, sessionToSummaryRow,
  sliceEntriesUpToBranch, stripCheckpointBlobs, summaryRowToSession, toPublicProductSettings,
  type ActiveRunController, type ActiveRunSummary, type CreateSessionInput, type PendingRunApprovalState,
  type PersistentChatSessionSummary, type ProductSettings, type ProductStoreOptions,
  type PublicProductSettings, type UpdateSessionPatch,
} from './product-store-helpers.js';
import {
  ProductStoreAsyncWriter, loadPersistedCheckpoints, loadPersistedSessions,
  readJsonFileSafe, writeAtomicUtf8Sync,
  type PersistedCheckpointRecord,
} from './product-store-io.js';
import { DiskSkillSynchronizer } from './skill-sync.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export { maskSecretKey };
export type {
  ActiveRunController, CreateSessionInput, PersistentChatSessionSummary,
  ProductSettings, ProductStoreOptions, PublicProductSettings, SessionSearchHit,
  SessionSummaryRow, UpdateSessionPatch,
};

const MAX_CHECKPOINTS = 100;
const MAX_HOT_SESSIONS = 32;

export class ProductStore {
  readonly dataDir: string | null;
  readonly osmatHome: OsmatHomeLayout | null;
  readonly promptCache = new SessionPromptCache();
  readonly memoryStore: DeclarativeMemoryStore;
  readonly skillsRegistry: SkillsRegistry;

  private readonly workspaceLabel: string;
  private readonly defaultUpstreamBaseUrl: string;
  private readonly defaultAgentHubBaseUrl: string;
  private readonly sqlite: ProductSqliteEngine | null = null;
  private readonly sessionMeta = new Map<string, SessionSummaryRow>();
  private readonly hotSessions = new Map<string, PersistentChatSession>();
  private readonly sessionEntryIndex = new Map<string, Map<string, number>>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly sessionRevisions = new Map<string, number>();
  private checkpointsMeta: FileCheckpointRecord[] = [];
  private readonly checkpointsMetaById = new Map<string, FileCheckpointRecord>();
  private readonly memoryCheckpointBlobs = new Map<string, { beforeContent: string; afterContent: string }>();
  private settings: ProductSettings;
  private readonly runRegistry = new ProductRunRegistry();
  private readonly skillSync: DiskSkillSynchronizer;
  private readonly writer: ProductStoreAsyncWriter | null = null;
  private revision = 1;

  constructor(options: ProductStoreOptions = {}) {
    this.dataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : null;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    const rawWs = options.workspaceRoot?.trim();
    this.workspaceLabel = rawWs ? basename(resolve(rawWs)) || rawWs : '.osmat-workspace';
    const { defaultSettings, defaultUpstreamBaseUrl, defaultAgentHubBaseUrl } = buildDefaultProductSettings(options.magpieUrl);
    this.defaultUpstreamBaseUrl = defaultUpstreamBaseUrl;
    this.defaultAgentHubBaseUrl = defaultAgentHubBaseUrl;

    if (this.dataDir && tryLoadNodeSqlite()) {
      // A failed migration must surface instead of opening an empty JSON store over live data.
      this.sqlite = new ProductSqliteEngine(this.dataDir, { maxCheckpoints: MAX_CHECKPOINTS });
    }

    let loadedSettings: Partial<ProductSettings> | null = null;
    let loadedSkills: SkillDocument[] | null = null;

    if (this.sqlite) {
      loadedSettings = this.sqlite.getKvJson<Partial<ProductSettings>>('settings');
      loadedSkills = this.sqlite.getKvJson<SkillDocument[]>('skills');
      const metas = this.sqlite.listSessionMeta(true);
      for (const meta of metas) this.sessionMeta.set(meta.sessionId, meta);
      // Load checkpoint metadata ONLY (zero large blobs loaded into RAM at boot!)
      const cps = this.sqlite.listCheckpointsMeta();
      for (let i = cps.length - 1; i >= 0; i -= 1) {
        const rec = cps[i]!;
        this.checkpointsMeta.push(rec);
        this.checkpointsMetaById.set(rec.checkpointId, rec);
      }
    } else if (this.dataDir) {
      loadedSettings = readJsonFileSafe<Partial<ProductSettings>>(join(this.dataDir, 'product-settings.json'));
      loadedSkills = readJsonFileSafe<SkillDocument[]>(join(this.dataDir, 'product-skills.json'));
      for (const s of loadPersistedSessions(this.dataDir)) {
        const normalized: PersistentChatSession = {
          ...s,
          entries: Array.isArray(s.entries) ? s.entries : [],
          todos: Array.isArray(s.todos) ? s.todos : [],
        };
        this.sessionMeta.set(s.sessionId, sessionToSummaryRow(normalized));
        this.hotSessions.set(s.sessionId, normalized);
        this.buildEntryIndex(s.sessionId, normalized.entries);
      }
      for (const rec of loadPersistedCheckpoints(this.dataDir, MAX_CHECKPOINTS)) {
        const meta = stripCheckpointBlobs(rec);
        this.checkpointsMeta.push(meta);
        this.checkpointsMetaById.set(rec.checkpointId, meta);
        if (!rec.blobCorrupt) {
          this.memoryCheckpointBlobs.set(rec.checkpointId, { beforeContent: rec.beforeContent, afterContent: rec.afterContent });
        }
      }
      this.writer = new ProductStoreAsyncWriter(this.dataDir, {
        getSession: (id) => this.hotSessions.get(id),
        getCheckpoint: (id) => ((this.checkpointsMetaById.get(id) as PersistedCheckpointRecord | undefined)?.blobCorrupt ? undefined : this.materializeCheckpoint(id)),
        getAllCheckpoints: () => this.checkpointsMeta,
        getSettings: () => this.settings,
        getSkills: () => this.skillsRegistry.list(),
      });
    }

    const skillsDirExisted = this.dataDir ? existsSync(join(this.dataDir, 'skills')) : false;
    const homeLayout = this.dataDir ? ensureOsmatHomeLayout(this.dataDir) : null;
    this.osmatHome = homeLayout;
    const configOverrides = !loadedSettings && homeLayout ? readOsmatConfigOverrides(homeLayout) : null;
    this.settings = normalizeProductSettings(defaultSettings, {
      ...(configOverrides ?? {}),
      ...(loadedSettings ?? {}),
    });
    if (homeLayout && !existsSync(homeLayout.configFile)) {
      syncOsmatConfigFile(homeLayout, this.settings);
    }

    const memoryPath = homeLayout ? homeLayout.memoryFile : (this.dataDir ? join(this.dataDir, 'MEMORY.md') : null);
    const userPath = homeLayout ? homeLayout.userMemoryFile : (this.dataDir ? join(this.dataDir, 'USER.md') : null);
    const legacyMemPath = this.dataDir ? join(this.dataDir, 'MEMORY.md') : null;
    const legacyUserPath = this.dataDir ? join(this.dataDir, 'USER.md') : null;
    const memoryRaw = memoryPath && existsSync(memoryPath)
      ? readFileSync(memoryPath, 'utf8')
      : (legacyMemPath && existsSync(legacyMemPath) ? readFileSync(legacyMemPath, 'utf8') : '');
    const userRaw = userPath && existsSync(userPath)
      ? readFileSync(userPath, 'utf8')
      : (legacyUserPath && existsSync(legacyUserPath) ? readFileSync(legacyUserPath, 'utf8') : '');
    this.memoryStore = new DeclarativeMemoryStore({ memoryRaw, userRaw });
    const diskSkills = homeLayout ? loadDiskSkillsFromOsmatHome(homeLayout.skillsDir, 'global') : null;
    this.skillsRegistry = new SkillsRegistry(mergeSeedSkills(loadedSkills, diskSkills, { hasDiskSkillsDir: skillsDirExisted }));
    if (!skillsDirExisted && homeLayout) {
      const migratedCustom = this.skillsRegistry.list().filter((s) => !s.builtin && s.source !== 'project');
      if (migratedCustom.length > 0) {
        syncCustomSkillsWithOsmatHome(homeLayout.skillsDir, migratedCustom);
      }
    }
    this.skillSync = new DiskSkillSynchronizer(homeLayout?.skillsDir ?? null);
  }

  private commitSkillList(list: SkillDocument[]): void {
    this.promptCache.invalidateAll();
    this.bumpRevision();
    if (this.sqlite) this.sqlite.setKvJson('skills', list);
    else this.writer?.markSkillsDirty();
  }

  private commitGlobalSkills = (): void => {
    this.commitSkillList(this.skillsRegistry.list().filter((s) => s.source !== 'project'));
  };

  private syncDiskSkillsIfStale(force = false): void {
    this.skillSync.reconcileIfStale(this.skillsRegistry, this.commitGlobalSkills, force);
  }

  async syncDiskSkillsIfStaleAsync(force = false): Promise<boolean> {
    return this.skillSync.reconcileIfStaleAsync(this.skillsRegistry, this.commitGlobalSkills, force);
  }

  getRevision(): number { return this.revision; }
  isSqliteEnabled(): boolean { return this.sqlite !== null; }
  private bumpRevision(): void { this.revision += 1; }
  getSessionRevision(id: string): number | undefined { const c = id.trim(); return this.sessionMeta.has(c) ? (this.sessionRevisions.get(c) ?? 1) : undefined; }
  private bumpSessionRevision(id: string): void { const c = id.trim(); this.bumpRevision(); this.sessionRevisions.set(c, this.revision); }

  getSessionEpoch(sessionId: string): number {
    return this.sessionEpochs.get(sessionId.trim()) ?? 0;
  }

  bumpSessionEpoch(sessionId: string): number {
    const clean = sessionId.trim();
    const next = (this.sessionEpochs.get(clean) ?? 0) + 1;
    this.sessionEpochs.set(clean, next);
    return next;
  }

  allowToolInSession(sessionId: string, toolName: string): string[] {
    const cleanId = sessionId.trim();
    const cleanTool = toolName.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta || !cleanTool) return [];
    const current = new Set(meta.allowedTools ?? []);
    if (!current.has(cleanTool)) {
      current.add(cleanTool);
      meta.allowedTools = Array.from(current);
      const hot = this.hotSessions.get(cleanId);
      if (hot) hot.allowedTools = [...meta.allowedTools];
      if (this.sqlite) this.sqlite.scheduleUpdateAllowedTools(cleanId, meta.allowedTools);
      else this.writer?.markSessionDirty(cleanId);
      this.bumpSessionRevision(cleanId);
    }
    return [...(meta.allowedTools ?? [])];
  }

  private buildEntryIndex(sessionId: string, entries: readonly SessionTreeEntry[]): Map<string, number> {
    const idxMap = new Map<string, number>();
    for (let i = 0; i < entries.length; i += 1) idxMap.set(entries[i]!.id, i);
    this.sessionEntryIndex.set(sessionId, idxMap);
    return idxMap;
  }

  private touchHotSession(session: PersistentChatSession): void {
    this.hotSessions.delete(session.sessionId);
    this.hotSessions.set(session.sessionId, session);
    if (this.sqlite && this.hotSessions.size > MAX_HOT_SESSIONS) {
      const oldest = this.hotSessions.keys().next().value;
      if (oldest !== undefined && oldest !== session.sessionId) {
        this.hotSessions.delete(oldest);
        this.sessionEntryIndex.delete(oldest);
      }
    }
  }

  private getOrLoadSessionRef(cleanId: string): PersistentChatSession | undefined {
    const hot = this.hotSessions.get(cleanId);
    if (hot) {
      if (this.sqlite) this.touchHotSession(hot);
      return hot;
    }
    const meta = this.sessionMeta.get(cleanId);
    if (!meta || !this.sqlite) return undefined;
    const entries = this.sqlite.getSessionEntries(cleanId);
    const full = summaryRowToSession(meta, entries, false);
    this.touchHotSession(full);
    this.buildEntryIndex(cleanId, full.entries);
    return full;
  }

  private materializeCheckpoint(checkpointId: string): FileCheckpointRecord | undefined {
    if (this.sqlite) return this.sqlite.getCheckpointWithBlobs(checkpointId);
    const meta = this.checkpointsMetaById.get(checkpointId);
    if (!meta) return undefined;
    if ((meta as PersistedCheckpointRecord).blobCorrupt === true) {
      throw new Error(`Checkpoint "${checkpointId}" has a missing or corrupt externalized blob; workspace restore aborted.`);
    }
    const blob = this.memoryCheckpointBlobs.get(checkpointId);
    if (!blob && (meta as { truncated?: boolean }).truncated !== true) {
      throw new Error(`Missing in-memory checkpoint blob for "${checkpointId}"; workspace restore aborted.`);
    }
    return {
      ...meta,
      beforeContent: blob?.beforeContent ?? '',
      afterContent: blob?.afterContent ?? '',
    };
  }

  persistMemoryFiles(target?: MemoryTargetFile): void {
    if (!this.dataDir) return;
    const mirrorLegacyRoot = basename(this.dataDir).toLowerCase() !== '.osmat';
    if (!target || target === 'MEMORY.md') {
      const serialized = this.memoryStore.serialize('MEMORY.md');
      if (this.osmatHome) writeAtomicUtf8Sync(this.osmatHome.memoryFile, serialized, true);
      if (mirrorLegacyRoot) writeAtomicUtf8Sync(join(this.dataDir, 'MEMORY.md'), serialized, true);
    }
    if (!target || target === 'USER.md') {
      const serialized = this.memoryStore.serialize('USER.md');
      if (this.osmatHome) writeAtomicUtf8Sync(this.osmatHome.userMemoryFile, serialized, true);
      if (mirrorLegacyRoot) writeAtomicUtf8Sync(join(this.dataDir, 'USER.md'), serialized, true);
    }
    this.bumpRevision();
  }

  persistSkills(): void {
    this.skillSync.persist(this.skillsRegistry, (list) => this.commitSkillList(list));
  }

  /** Fast O(S log S) zero-entry projection for sidebar & bootstrap (zero entry deep-clones or disk reads). */
  listSessionSummaries(includeArchived = false): PersistentChatSessionSummary[] {
    const out: SessionSummaryRow[] = [];
    for (const meta of this.sessionMeta.values()) {
      if (includeArchived || !meta.archived) out.push(meta);
    }
    out.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
    return out.map((m) => summaryRowToSession(m, [], true));
  }

  private cloneSessionWithBranchTodos(session: PersistentChatSession): PersistentChatSession {
    const cloned = cloneSession(session);
    cloned.todos = resolveBranchTodos(session.entries, session.activeLeafId, session.todos);
    return cloned;
  }

  listSessions(includeArchived = false): PersistentChatSession[] {
    const out: SessionSummaryRow[] = [];
    for (const meta of this.sessionMeta.values()) {
      if (includeArchived || !meta.archived) out.push(meta);
    }
    out.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
    return out.map((m) => {
      const full = this.getOrLoadSessionRef(m.sessionId);
      return full ? this.cloneSessionWithBranchTodos(full) : summaryRowToSession(m, [], false);
    });
  }

  getSession(id: string): PersistentChatSession | undefined {
    const found = this.getOrLoadSessionRef(id.trim());
    return found ? this.cloneSessionWithBranchTodos(found) : undefined;
  }

  /** Paginated window access for very long sessions. */
  getSessionPage(
    id: string,
    opts?: { offset?: number; limit?: number; activeBranchOnly?: boolean },
  ): { session: PersistentChatSession; totalEntries: number } | undefined {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return undefined;
    if (this.sqlite && !this.hotSessions.has(cleanId) && opts?.limit !== undefined && !opts.activeBranchOnly) {
      const pageEntries = this.sqlite.getSessionEntries(cleanId, opts);
      return { session: summaryRowToSession(meta, pageEntries, false), totalEntries: meta.entryCount };
    }
    const full = this.getOrLoadSessionRef(cleanId);
    if (!full) return undefined;
    const sourceEntries = opts?.activeBranchOnly
      ? sessionBranch(full.entries, resolveEffectiveSessionLeafId(full.entries, full.activeLeafId))
      : full.entries;
    const totalEntries = sourceEntries.length;
    const offset = Math.max(0, opts?.offset ?? 0);
    const slice = opts?.limit !== undefined ? sourceEntries.slice(offset, offset + Math.max(1, opts.limit)) : sourceEntries;
    return {
      session: { ...full, entries: slice.map(cloneEntry), todos: resolveBranchTodos(full.entries, full.activeLeafId, full.todos) },
      totalEntries,
    };
  }

  /** Sub-millisecond cross-session full-text search via SQLite FTS5 unicode61 index (with safe LIKE and in-memory fallback). */
  searchSessions(query: string, limit = 20, offset = 0): SessionSearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    if (this.sqlite) return this.sqlite.searchSessions(clean, limit, offset);
    return searchHotSessionsInMemory(this.hotSessions.values(), clean, limit, offset);
  }

  /** Zero-copy scalar accessor for hot paths that only inspect session workspace/metadata. */
  getSessionWorkspacePath(id: string): string | undefined {
    return this.sessionMeta.get(id.trim())?.workspacePath;
  }

  /** Zero-copy existence check used on error recovery paths. */
  hasSessionUserPrompt(id: string, prompt: string): boolean {
    const found = this.getOrLoadSessionRef(id.trim());
    if (!found) return false;
    for (let i = found.entries.length - 1; i >= 0; i -= 1) {
      const e = found.entries[i]!;
      if (e.kind === 'user' && e.content === prompt) return true;
    }
    return false;
  }

  createSession(input: CreateSessionInput = {}): PersistentChatSession {
    const session = buildNewSessionRecord(input, { workspaceLabel: this.workspaceLabel, settings: this.settings });
    this.sessionMeta.set(session.sessionId, sessionToSummaryRow(session));
    this.touchHotSession(session);
    this.buildEntryIndex(session.sessionId, session.entries);
    this.bumpRevision(); this.sessionRevisions.set(session.sessionId, this.revision);
    if (this.sqlite) this.sqlite.scheduleCreateSession(session);
    else this.writer?.markSessionDirty(session.sessionId);
    return cloneSession(session);
  }

  updateSession(id: string, patch: UpdateSessionPatch): PersistentChatSession | undefined {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return undefined;
    const prevLeafId = meta.activeLeafId;
    const hot = this.hotSessions.get(cleanId);
    const { changed, invalidateCache } = applySessionMetaPatch(meta, patch, hot);
    const full = hot ?? this.getOrLoadSessionRef(cleanId);
    if (full && meta.activeLeafId !== prevLeafId && !Array.isArray(patch.todos)) {
      const projected = resolveBranchTodos(full.entries, meta.activeLeafId, meta.todos);
      meta.todos = projected;
      full.todos = projected.map((t) => ({ ...t }));
    }
    if (changed) {
      if (invalidateCache) this.promptCache.invalidate(cleanId);
      this.bumpSessionRevision(cleanId);
      if (this.sqlite) this.sqlite.scheduleUpdateSessionMeta(meta);
      else this.writer?.markSessionDirty(cleanId);
    }
    return full ? this.cloneSessionWithBranchTodos(full) : undefined;
  }

  /** Zero-copy hot-path todos update for streaming tool callbacks. */
  updateSessionTodosFast(id: string, todos: TodoChecklistItem[]): void {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return;
    meta.todos = todos.map((t) => ({ ...t }));
    meta.updatedAt = new Date().toISOString();
    const hot = this.hotSessions.get(cleanId);
    if (hot) {
      hot.todos = meta.todos;
      hot.updatedAt = meta.updatedAt;
    }
    this.bumpSessionRevision(cleanId);
    if (this.sqlite) this.sqlite.scheduleUpdateTodos(cleanId, meta.updatedAt, meta.todos);
    else this.writer?.markSessionDirty(cleanId);
  }

  /** Zero-copy O(k) incremental entry append without returning a full deep-cloned session. */
  appendSessionEntriesFast(
    id: string,
    incomingEntries: SessionTreeEntry[],
    todos?: TodoChecklistItem[],
    expectedEpoch?: number,
  ): boolean {
    const cleanId = id.trim();
    if (expectedEpoch !== undefined && this.getSessionEpoch(cleanId) !== expectedEpoch) {
      return false;
    }
    const existing = this.getOrLoadSessionRef(cleanId);
    const meta = this.sessionMeta.get(cleanId);
    if (!existing || !meta) return false;

    let indexById = this.sessionEntryIndex.get(cleanId);
    if (!indexById) indexById = this.buildEntryIndex(cleanId, existing.entries);

    const deltaRows: Array<{ seq: number; entry: SessionTreeEntry }> = [];
    for (let i = 0; i < incomingEntries.length; i += 1) {
      const cloned = cloneEntry(incomingEntries[i]!);
      const prevIdx = indexById.get(cloned.id);
      if (prevIdx !== undefined) {
        existing.entries[prevIdx] = cloned;
        deltaRows.push({ seq: prevIdx, entry: cloned });
      } else {
        const nextSeq = existing.entries.length;
        indexById.set(cloned.id, nextSeq);
        existing.entries.push(cloned);
        deltaRows.push({ seq: nextSeq, entry: cloned });
      }
    }
    if (incomingEntries.length > 0) {
      const lastAppendedId = incomingEntries[incomingEntries.length - 1]!.id;
      existing.activeLeafId = lastAppendedId;
      meta.activeLeafId = lastAppendedId;
    }
    if (Array.isArray(todos)) {
      const clonedTodos = todos.map((t) => ({ ...t }));
      existing.todos = clonedTodos;
      meta.todos = clonedTodos;
    }
    const now = new Date().toISOString();
    existing.updatedAt = now;
    meta.updatedAt = now;
    meta.entryCount = existing.entries.length;
    meta.lastPreview = derivePreview(existing.entries);
    this.bumpSessionRevision(cleanId);

    if (this.sqlite) {
      this.sqlite.scheduleAppendEntries(cleanId, deltaRows, {
        updatedAt: now,
        entryCount: meta.entryCount,
        lastPreview: meta.lastPreview,
        todos: meta.todos,
        activeLeafId: meta.activeLeafId,
      });
    } else {
      this.writer?.markSessionDirty(cleanId);
    }
    return true;
  }

  appendSessionEntries(id: string, incomingEntries: SessionTreeEntry[], todos?: TodoChecklistItem[]): PersistentChatSession | undefined {
    if (!this.appendSessionEntriesFast(id, incomingEntries, todos)) return undefined;
    const found = this.hotSessions.get(id.trim());
    return found ? cloneSession(found) : undefined;
  }

  branchSession(sessionId: string, entryId?: string, newTitle?: string): PersistentChatSession | undefined {
    const source = this.getOrLoadSessionRef(sessionId.trim());
    if (!source) return undefined;
    const explicitEntryId = entryId?.trim() || undefined;
    const effectiveLeafId = resolveEffectiveSessionLeafId(source.entries, source.activeLeafId);
    let sliced: SessionTreeEntry[];
    let resolvedEntryId: string | undefined;
    let branchedActiveLeafId: string | null | undefined;
    if (explicitEntryId) {
      const explicitSliced = sliceEntriesUpToBranch(source.entries, explicitEntryId);
      if (explicitSliced === null) return undefined;
      sliced = explicitSliced;
      resolvedEntryId = explicitEntryId;
      branchedActiveLeafId = explicitEntryId;
    } else if (source.activeLeafId === null) {
      sliced = [];
      branchedActiveLeafId = null;
    } else {
      const activeSliced = effectiveLeafId ? sliceEntriesUpToBranch(source.entries, effectiveLeafId) : [];
      sliced = activeSliced ?? [];
      resolvedEntryId = activeSliced ? (effectiveLeafId ?? undefined) : undefined;
      branchedActiveLeafId = resolvedEntryId;
    }
    const copyFallbackTodos = source.activeLeafId !== null
      && (effectiveLeafId !== null ? resolvedEntryId === effectiveLeafId : source.entries.length === 0);
    const branchTodos = resolveBranchTodos(source.entries, resolvedEntryId ?? null, copyFallbackTodos ? source.todos : []);
    return this.createSession({
      title: newTitle?.trim() || `${source.title} (分支)`,
      workspaceLabel: source.workspaceLabel,
      workspacePath: source.workspacePath,
      agentId: source.agentId,
      strengthProfile: source.strengthProfile,
      effort: source.effort,
      modelId: source.modelId,
      harnessMode: source.harnessMode,
      executionPlane: source.executionPlane,
      entries: sliced,
      todos: branchTodos,
      parentSessionId: source.sessionId,
      ...(resolvedEntryId ? { branchedFromEntryId: resolvedEntryId } : {}),
      ...(branchedActiveLeafId !== undefined ? { activeLeafId: branchedActiveLeafId } : {}),
      ...(source.allowedTools && source.allowedTools.length > 0 ? { allowedTools: [...source.allowedTools] } : {}),
    });
  }

  truncateSessionEntries(
    sessionId: string,
    opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
  ): PersistentChatSession | undefined {
    const cleanId = sessionId.trim();
    this.bumpSessionEpoch(cleanId);
    this.runRegistry.abortSessionRun(cleanId);
    const existing = this.getOrLoadSessionRef(cleanId);
    const meta = this.sessionMeta.get(cleanId);
    if (!existing || !meta) return undefined;
    const hadTodoWrites = hasTodoWriteEntries(existing.entries);
    const pruned = truncateSessionTreeEntries(existing.entries, opts);
    if (!pruned) return undefined;
    existing.entries = pruned.entries;
    if (pruned.activeLeafId !== undefined) {
      existing.activeLeafId = pruned.activeLeafId;
      meta.activeLeafId = pruned.activeLeafId;
    } else {
      delete existing.activeLeafId;
      delete meta.activeLeafId;
    }
    if (hadTodoWrites) {
      const projected = resolveBranchTodos(existing.entries, existing.activeLeafId, []);
      existing.todos = projected;
      meta.todos = projected.map((t) => ({ ...t }));
    }
    this.buildEntryIndex(cleanId, existing.entries);
    const now = new Date().toISOString();
    existing.updatedAt = now;
    meta.updatedAt = now;
    meta.entryCount = existing.entries.length;
    meta.lastPreview = derivePreview(existing.entries);
    this.promptCache.invalidate(cleanId);
    this.bumpSessionRevision(cleanId);
    if (this.sqlite) this.sqlite.scheduleCreateSession(cloneSession(existing));
    else this.writer?.markSessionDirty(cleanId);
    return cloneSession(existing);
  }

  deleteSession(id: string): boolean {
    const cleanId = id.trim();
    this.bumpSessionEpoch(cleanId);
    this.runRegistry.abortSessionRun(cleanId);
    const deleted = this.sessionMeta.delete(cleanId);
    if (deleted) {
      this.hotSessions.delete(cleanId);
      this.sessionEntryIndex.delete(cleanId);
      this.sessionEpochs.delete(cleanId);
      this.sessionRevisions.delete(cleanId);
      this.promptCache.invalidate(cleanId);
      this.bumpRevision();
      if (this.sqlite) this.sqlite.scheduleDeleteSession(cleanId);
      else this.writer?.markSessionDeleted(cleanId);
    }
    return deleted;
  }

  exportSessionMarkdown(id: string): { markdown: string; filename: string } | undefined {
    const session = this.getOrLoadSessionRef(id.trim());
    return session ? formatSessionExportMarkdown(session) : undefined;
  }

  addCheckpoint(rec: FileCheckpointRecord): FileCheckpointRecord {
    if (this.checkpointsMetaById.has(rec.checkpointId)) {
      let n = 1;
      for (let i = 0; i < this.checkpointsMeta.length; i += 1) {
        if (this.checkpointsMeta[i]!.sessionId === rec.sessionId) n += 1;
      }
      rec.checkpointId = `${rec.sessionId}-cp-${String(n).padStart(2, '0')}-${randomUUID().slice(0, 4)}`;
    }
    const meta = stripCheckpointBlobs(rec);
    this.checkpointsMeta.push(meta);
    this.checkpointsMetaById.set(meta.checkpointId, meta);

    if (this.sqlite) {
      this.sqlite.scheduleAddCheckpoint(rec, MAX_CHECKPOINTS);
    } else {
      this.memoryCheckpointBlobs.set(meta.checkpointId, { beforeContent: rec.beforeContent, afterContent: rec.afterContent });
    }

    if (this.checkpointsMeta.length > MAX_CHECKPOINTS) {
      const evicted = this.checkpointsMeta.splice(0, this.checkpointsMeta.length - MAX_CHECKPOINTS);
      for (const old of evicted) {
        this.checkpointsMetaById.delete(old.checkpointId);
        this.memoryCheckpointBlobs.delete(old.checkpointId);
        this.writer?.markCheckpointDeleted(old.checkpointId);
      }
    }
    this.bumpRevision();
    if (!this.sqlite) this.writer?.markCheckpointDirty(meta.checkpointId);
    return { ...meta };
  }

  /** Lightweight metadata listing (zero beforeContent/afterContent large blobs in RAM or network!). */
  listCheckpoints(sessionId?: string): FileCheckpointRecord[] {
    const sid = sessionId?.trim();
    const out: FileCheckpointRecord[] = [];
    for (let i = this.checkpointsMeta.length - 1; i >= 0; i -= 1) {
      const c = this.checkpointsMeta[i]!;
      if (!sid || c.sessionId === sid) out.push({ ...c });
    }
    return out;
  }

  /** Lightweight metadata-only lookup (never loads or inflates blobs). */
  getCheckpointMeta(checkpointId: string): FileCheckpointRecord | undefined {
    const meta = this.checkpointsMetaById.get(checkpointId.trim());
    return meta ? { ...meta } : undefined;
  }

  /** On-demand full checkpoint fetch (loads compressed blob from SQLite only when requested). */
  getCheckpoint(checkpointId: string): FileCheckpointRecord | undefined {
    return this.materializeCheckpoint(checkpointId.trim());
  }

  async rollbackCheckpoint(
    checkpointId: string,
    workspace: NodeWorkspaceOperations,
  ): Promise<{ ok: boolean; checkpoint?: FileCheckpointRecord; error?: string }> {
    const cleanId = checkpointId.trim();
    const meta = this.checkpointsMetaById.get(cleanId);
    if (!meta) return { ok: false, error: `Checkpoint "${checkpointId}" not found.` };
    if ((meta as { truncated?: boolean }).truncated === true) {
      return { ok: false, error: `Checkpoint "${checkpointId}" exceeded 8 MiB capture limit and cannot be rolled back.` };
    }
    if ((meta as PersistedCheckpointRecord).blobCorrupt === true) {
      return { ok: false, error: `Checkpoint "${checkpointId}" has a missing or corrupt externalized blob; workspace restore aborted.` };
    }
    let target: FileCheckpointRecord | undefined;
    try {
      target = this.materializeCheckpoint(cleanId);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (!target) return { ok: false, error: `Checkpoint "${checkpointId}" not found.` };

    if (target.existedBefore) {
      const wr = await workspace.writeFile({ path: target.filePath, content: target.beforeContent });
      if (!wr.ok) return { ok: false, error: wr.error ?? `Failed to restore "${target.filePath}".` };
    } else {
      const del = await workspace.deleteFile(target.filePath);
      if (!del.ok) return { ok: false, error: del.error ?? `Failed to delete "${target.filePath}".` };
    }
    meta.rolledBack = true;
    this.bumpRevision();
    if (this.sqlite) this.sqlite.scheduleMarkCheckpointRolledBack(cleanId);
    else this.writer?.markCheckpointDirty();
    return { ok: true, checkpoint: { ...meta } };
  }

  getMemoryState(): DeclarativeMemoryState { return this.memoryStore.getState(); }
  serializeMemory(target: MemoryTargetFile): string { return this.memoryStore.serialize(target); }

  mutateMemory(params: { action: 'read' | 'add' | 'patch' | 'remove'; target: MemoryTargetFile; content?: string; oldText?: string }): MemoryMutationResult {
    const res = this.memoryStore.mutate(params);
    if (res.ok && params.action !== 'read') this.persistMemoryFiles(res.target);
    return res;
  }

  listSkills(options?: { skipSync?: boolean }): SkillDocument[] {
    if (!options?.skipSync) this.syncDiskSkillsIfStale();
    return this.skillsRegistry.list();
  }
  getSkill(id: string, options?: { skipSync?: boolean }): SkillDocument | undefined {
    if (!options?.skipSync) this.syncDiskSkillsIfStale();
    return this.skillsRegistry.view(id);
  }
  createSkill(input: { id?: string; name: string; category?: SkillCategory; summary: string; content: string; autoLoad?: boolean; enabled?: boolean; requiresTools?: string[] }) {
    return this.skillSync.mutate(this.skillsRegistry, this.commitGlobalSkills, (list) => this.commitSkillList(list), { kind: 'create', input });
  }
  patchSkill(id: string, patch: Partial<Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>>) {
    return this.skillSync.mutate(this.skillsRegistry, this.commitGlobalSkills, (list) => this.commitSkillList(list), { kind: 'patch', id, patch });
  }
  toggleSkill(id: string, enabled: boolean) {
    return this.skillSync.mutate(this.skillsRegistry, this.commitGlobalSkills, (list) => this.commitSkillList(list), { kind: 'toggle', id, enabled });
  }
  deleteSkill(id: string) {
    return this.skillSync.mutate(this.skillsRegistry, this.commitGlobalSkills, (list) => this.commitSkillList(list), { kind: 'delete', id });
  }

  getSettings(): ProductSettings { return { ...this.settings, sidebarPages: [...this.settings.sidebarPages] }; }

  getPublicSettings(): PublicProductSettings {
    return toPublicProductSettings(this.settings);
  }

  updateSettings(patch: Partial<ProductSettings>): ProductSettings {
    this.settings = applyOriginSafeSettingsPatch(this.settings, patch, {
      defaultUpstreamBaseUrl: this.defaultUpstreamBaseUrl,
      defaultAgentHubBaseUrl: this.defaultAgentHubBaseUrl,
    });
    this.bumpRevision();
    if (this.sqlite) this.sqlite.setKvJson('settings', this.settings);
    else this.writer?.markSettingsDirty();
    if (this.osmatHome) syncOsmatConfigFile(this.osmatHome, this.settings);
    return this.getSettings();
  }

  registerRun(runId: string | undefined, sessionId: string): ActiveRunController {
    return this.runRegistry.registerRun(runId, sessionId);
  }

  finishRun(runId: string, expectedCtrl?: ActiveRunController): void {
    this.runRegistry.finishRun(runId, expectedCtrl);
  }

  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined {
    return this.runRegistry.getActiveRun(runIdOrSessionId);
  }

  listActiveRuns(sessionId?: string): ActiveRunSummary[] {
    return this.runRegistry.listActiveRuns(sessionId);
  }

  pushRunEvent(runId: string, event: RunStreamSseEvent, expectedCtrl?: ActiveRunController): number {
    return this.runRegistry.pushRunEvent(runId, event, expectedCtrl);
  }

  subscribeRunEvents(runId: string, afterSeq: number, listener: (seq: number, event: RunStreamSseEvent) => void) {
    return this.runRegistry.subscribeRun(runId, afterSeq, listener);
  }

  setPendingApproval(runId: string, pending: PendingRunApprovalState, expectedCtrl?: ActiveRunController): void {
    this.runRegistry.setPendingApproval(runId, pending, expectedCtrl);
  }

  resolvePendingApproval(approvalIdOrToolCallId: string, decision: ToolApprovalDecision, scope?: { sessionId?: string; runId?: string }) {
    return this.runRegistry.resolvePendingApproval(approvalIdOrToolCallId, decision, scope);
  }

  enqueueSteer(runId: string, message: WireUserMessage) {
    return this.runRegistry.enqueueSteer(runId, message);
  }

  drainSteer(runId: string, expectedCtrl?: ActiveRunController) {
    return this.runRegistry.drainSteer(runId, expectedCtrl);
  }

  abortRun(runId: string): { ok: boolean; sessionId?: string } {
    return this.runRegistry.abortRun(runId);
  }

  abortAllActiveRuns(): void {
    this.runRegistry.abortAllActiveRuns();
  }

  async flush(): Promise<void> {
    if (this.sqlite) this.sqlite.flushSync();
    if (this.writer) await this.writer.flush();
  }

  close(): void {
    this.sqlite?.close();
  }
}
