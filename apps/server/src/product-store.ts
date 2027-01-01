/**
 * Osmat v2.5.0 High-Performance Persistent Product State Store (`ProductStore`).
 * - Backed by embedded native `node:sqlite` (WAL + mmap + FTS5 + Prepared Statements) when `dataDir` is set
 *   with transparent fallback to debounced atomic JSON persistence for memory-only / legacy runtimes
 * - Hot-session LRU cache (32 active sessions) + lazy on-demand entry loading & separated checkpoint blobs
 * - O(1) incremental entry appends (`appendSessionEntriesFast`) & zero-copy summary projections (`listSessionSummaries`)
 * - Monotonic `revision` counter powering zero-serialization ETag/304 & response caching
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { deriveBranchPreview, hasTodoWriteEntries, resolveBranchTodos, truncateSessionTreeEntries } from '@osmat/protocol';
import type {
  DeclarativeMemoryState, FileCheckpointRecord,
  MemoryMutationResult, MemoryTargetFile, PersistentChatSession, RunStreamSseEvent,
  SessionTreeEntry, SkillCategory, SkillDocument, TodoChecklistItem, ToolApprovalDecision, WireUserMessage,
} from '@osmat/protocol';
import { DeclarativeMemoryStore, SessionPromptCache, SkillsRegistry } from '@osmat/harness';
import {
  ensureOsmatHomeLayout,
  loadDiskSkillsFromOsmatHome,
  readOsmatConfigOverrides,
  readOsmatMemoryFileSafe,
  syncCustomSkillsWithOsmatHome,
  syncOsmatConfigFile,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { WorkspaceDreams } from './workspace-dreams.js';
import { ProductRunRegistry } from './product-run-registry.js';
import type { SteerRunConfig } from './steer-config.js';
import {
  ProductSqliteEngine, tryLoadNodeSqlite,
  type SessionSearchHit, type SessionSearchOptions, type SessionSummaryRow,
} from './product-sqlite.js';
import {
  applyOriginSafeSettingsPatch, applySessionMetaPatch, assertValidPatchActiveLeafId, buildBranchedSessionInput, buildDefaultProductSettings, buildNewSessionRecord,
  cloneSession, formatSessionExportMarkdown, loadSqliteBootSnapshot,
  maskSecretKey, mergeSeedSkills, normalizeProductSettings, pruneSessionCheckpoints, searchHotSessionsInMemory, sessionToSummaryRow,
  sortedSessionMeta, stripCheckpointBlobs, summaryRowToSession, syncBranchTodosToSessionAndMeta, toPublicProductSettings,
  type ActiveRunController, type ActiveRunSummary, type CreateSessionInput, type PendingRunApprovalState, type SessionRunSettings,
  type PersistentChatSessionSummary, type ProductSettings, type ProductStoreOptions,
  type PublicProductSettings, type RegisterRunOptions, type UpdateSessionPatch,
} from './product-store-helpers.js';
import {
  ProductStoreAsyncWriter, loadJsonFallbackBootSnapshot, writeAtomicUtf8Sync,
  type PersistedCheckpointRecord,
} from './product-store-io.js';
import { DiskSkillSynchronizer, computeEnabledSkillsDigest, type SkillPromptCacheOptions } from './skill-sync.js';
import { applySessionAppendMutation, deriveIncrementalAppendPreview } from './session-append-helpers.js';
import { SessionHistoryCache } from './session-history-cache.js';
import {
  buildSessionPageFromFull, hasSessionBranches, isActiveLinearTail, prepareLinearSummary, tryBuildColdSessionPage,
  type SessionPageOptions, type SessionPageResult,
} from './session-page-helpers.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export { maskSecretKey };
export type {
  ActiveRunController, CreateSessionInput, PersistentChatSessionSummary,
  ProductSettings, ProductStoreOptions, PublicProductSettings, SessionSearchHit,
  SessionSummaryRow, UpdateSessionPatch,
};

const MAX_CHECKPOINTS = 100;

export class ProductStore {
  readonly dataDir: string | null;
  readonly dreams: WorkspaceDreams;
  readonly osmatHome: OsmatHomeLayout | null;
  readonly promptCache = new SessionPromptCache();
  readonly memoryStore: DeclarativeMemoryStore;
  readonly skillsRegistry: SkillsRegistry;

  private readonly workspaceLabel: string;
  private readonly defaultUpstreamBaseUrl: string;
  private readonly defaultAgentHubBaseUrl: string;
  private sqlite: ProductSqliteEngine | null = null;
  private readonly sessionMeta = new Map<string, SessionSummaryRow>();
  private readonly history = new SessionHistoryCache(
    id => Boolean(this.getActiveRun(id)), () => Boolean(this.sqlite?.hasPendingWrites),
  );
  private readonly sessionEpochs = new Map<string, number>();
  private readonly sessionRevisions = new Map<string, number>();
  private checkpointsMeta: FileCheckpointRecord[] = [];
  private readonly checkpointsMetaById = new Map<string, FileCheckpointRecord>();
  private readonly memoryCheckpointBlobs = new Map<string, { beforeContent: string; afterContent: string }>();
  private settings: ProductSettings;
  private readonly runRegistry = new ProductRunRegistry();
  private readonly skillSync: DiskSkillSynchronizer;
  private enabledSkillsDigest: string;
  private readonly writer: ProductStoreAsyncWriter | null = null;
  private revision = 1;

  constructor(options: ProductStoreOptions = {}) {
    this.dataDir = options.dataDir?.trim() ? resolve(options.dataDir.trim()) : null;
    if (this.dataDir) mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });

    const rawWs = options.workspaceRoot?.trim();
    this.dreams = new WorkspaceDreams(this, rawWs || '.osmat-workspace');
    this.workspaceLabel = rawWs ? basename(resolve(rawWs)) || rawWs : '.osmat-workspace';
    const { defaultSettings, defaultUpstreamBaseUrl, defaultAgentHubBaseUrl } = buildDefaultProductSettings(options.magpieUrl, options.seedMagpieUrlDefault);
    this.defaultUpstreamBaseUrl = defaultUpstreamBaseUrl;
    this.defaultAgentHubBaseUrl = defaultAgentHubBaseUrl;

    if (this.dataDir && tryLoadNodeSqlite()) {
      // A failed migration must surface instead of opening an empty JSON store over live data.
      this.sqlite = new ProductSqliteEngine(this.dataDir, { maxCheckpoints: MAX_CHECKPOINTS });
    }

    let loadedSettings: Partial<ProductSettings> | null = null;
    let loadedSkills: SkillDocument[] | null = null;

    if (this.sqlite) {
      const boot = loadSqliteBootSnapshot(
        this.sqlite,
        this.dataDir ? () => new ProductSqliteEngine(this.dataDir!, { maxCheckpoints: MAX_CHECKPOINTS, skipLegacyMigration: true }) : null,
      );
      this.sqlite = boot.sqlite;
      loadedSettings = boot.settings;
      loadedSkills = boot.skills;
      for (const meta of boot.sessionMetas) this.sessionMeta.set(meta.sessionId, meta);
      for (const rec of boot.checkpointsMeta) {
        this.checkpointsMeta.push(rec);
        this.checkpointsMetaById.set(rec.checkpointId, rec);
      }
    } else if (this.dataDir) {
      const boot = loadJsonFallbackBootSnapshot<Partial<ProductSettings>>(this.dataDir, MAX_CHECKPOINTS);
      loadedSettings = boot.settings;
      loadedSkills = boot.skills;
      for (const s of boot.sessions) {
        const entries = Array.isArray(s.entries) ? s.entries : [];
        const normalized: PersistentChatSession = {
          ...s,
          entries,
          todos: Array.isArray(s.todos)
            ? s.todos.map((t) => ({ ...t }))
            : resolveBranchTodos(entries, s.activeLeafId, []),
        };
        this.sessionMeta.set(s.sessionId, sessionToSummaryRow(normalized));
        this.history.sessions.set(s.sessionId, normalized);
      }
      for (const rec of boot.checkpoints) {
        const meta = stripCheckpointBlobs(rec);
        this.checkpointsMeta.push(meta);
        this.checkpointsMetaById.set(rec.checkpointId, meta);
        if (!rec.blobCorrupt) {
          this.memoryCheckpointBlobs.set(rec.checkpointId, { beforeContent: rec.beforeContent, afterContent: rec.afterContent });
        }
      }
      this.writer = new ProductStoreAsyncWriter(this.dataDir, {
        getSession: (id) => this.history.sessions.get(id),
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

    const memoryRaw = homeLayout
      ? (readOsmatMemoryFileSafe(homeLayout.memoryFile, homeLayout.configDiagnostics, 'memory/MEMORY.md', homeLayout.rootDir)
        ?? readOsmatMemoryFileSafe(join(homeLayout.rootDir, 'MEMORY.md'), homeLayout.configDiagnostics, 'MEMORY.md', homeLayout.rootDir)
        ?? '')
      : '';
    const userRaw = homeLayout
      ? (readOsmatMemoryFileSafe(homeLayout.userMemoryFile, homeLayout.configDiagnostics, 'memory/USER.md', homeLayout.rootDir)
        ?? readOsmatMemoryFileSafe(join(homeLayout.rootDir, 'USER.md'), homeLayout.configDiagnostics, 'USER.md', homeLayout.rootDir)
        ?? '')
      : '';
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
    this.enabledSkillsDigest = computeEnabledSkillsDigest(this.skillsRegistry.list().filter((s) => s.source !== 'project'));
  }

  private commitSkillList(list: SkillDocument[], options?: SkillPromptCacheOptions): void {
    const nextDigest = computeEnabledSkillsDigest(list);
    const enabledMetadataChanged = nextDigest !== this.enabledSkillsDigest;
    this.enabledSkillsDigest = nextDigest;
    if (enabledMetadataChanged && options?.invalidatePromptCache !== false) {
      this.promptCache.invalidateAll();
    }
    this.bumpRevision();
    if (this.sqlite) this.sqlite.setKvJson('skills', list);
    else this.writer?.markSkillsDirty();
  }

  private commitGlobalSkills = (options?: SkillPromptCacheOptions): void => {
    this.commitSkillList(this.skillsRegistry.list().filter((s) => s.source !== 'project'), options);
  };

  private syncDiskSkillsIfStale(force = false, options?: SkillPromptCacheOptions): void {
    this.skillSync.reconcileIfStale(this.skillsRegistry, () => this.commitGlobalSkills(options), force);
  }

  async syncDiskSkillsIfStaleAsync(force = false, options?: SkillPromptCacheOptions): Promise<boolean> {
    return this.skillSync.reconcileIfStaleAsync(this.skillsRegistry, () => this.commitGlobalSkills(options), force);
  }

  get skillsDir(): string | null { return this.osmatHome?.skillsDir ?? null; }
  getRevision(): number { return this.revision; }
  isSqliteEnabled(): boolean { return this.sqlite !== null; }
  private bumpRevision(): void { this.revision += 1; }
  getSessionRevision(id: string): number | undefined { const c = id.trim(); return this.sessionMeta.has(c) ? (this.sessionRevisions.get(c) ?? 1) : undefined; }
  private bumpSessionRevision(id: string): void {
    this.bumpRevision();
    this.sessionRevisions.set(id, this.revision);
    this.history.summaries.delete(id);
  }

  getSessionEpoch(sessionId: string): number {
    return this.sessionEpochs.get(sessionId.trim()) ?? 0;
  }

  bumpSessionEpoch(sessionId: string): number {
    const clean = sessionId.trim();
    const next = (this.sessionEpochs.get(clean) ?? 0) + 1;
    this.sessionEpochs.set(clean, next);
    return next;
  }

  allowToolInSession(sessionId: string, toolName: string, expectedEpoch?: number): string[] {
    const cleanId = sessionId.trim();
    const cleanTool = toolName.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta || !cleanTool) return [];
    if (expectedEpoch !== undefined && this.getSessionEpoch(cleanId) !== expectedEpoch) return [...(meta.allowedTools ?? [])];
    const current = new Set(meta.allowedTools ?? []);
    if (!current.has(cleanTool)) {
      current.add(cleanTool);
      meta.allowedTools = Array.from(current);
      meta.updatedAt = new Date().toISOString();
      const hot = this.history.sessions.get(cleanId);
      if (hot) Object.assign(hot, { allowedTools: [...meta.allowedTools], updatedAt: meta.updatedAt });
      if (this.sqlite) this.sqlite.scheduleUpdateAllowedTools(cleanId, meta.allowedTools, meta.updatedAt);
      else this.writer?.markSessionDirty(cleanId);
      this.bumpSessionRevision(cleanId);
    }
    return [...(meta.allowedTools ?? [])];
  }

  getSessionAllowedTools(id: string): string[] {
    return [...(this.sessionMeta.get(id.trim())?.allowedTools ?? [])];
  }

  private saveLinearSummary(session: PersistentChatSession, meta: SessionSummaryRow): void {
    if (!this.sqlite || this.history.summaries.has(session.sessionId)) return;
    const summary = prepareLinearSummary(session, meta, this.history.indexes.get(session.sessionId));
    if (!summary) return;
    this.history.summaries.set(session.sessionId, summary);
    this.sqlite.savePageSummary(meta, summary);
  }

  private replaceHistory(session: PersistentChatSession, meta: SessionSummaryRow): void {
    const id = session.sessionId;
    this.history.evict(id);
    this.bumpSessionRevision(id);
    if (this.sqlite) {
      this.history.touch(session);
      this.sqlite.scheduleCreateSession(session);
      this.saveLinearSummary(session, meta);
    } else {
      this.history.sessions.set(id, session);
      this.writer?.markSessionDirty(id);
    }
  }

  private getOrLoadSessionRef(cleanId: string): PersistentChatSession | undefined {
    const hot = this.history.sessions.get(cleanId);
    if (hot) {
      if (this.sqlite) this.history.touch(hot);
      return hot;
    }
    const meta = this.sessionMeta.get(cleanId);
    if (!meta || !this.sqlite) return undefined;
    const entries = this.sqlite.getSessionEntries(cleanId);
    const full = summaryRowToSession(meta, entries, false);
    meta.lastPreview = isActiveLinearTail(full, meta)
      ? deriveIncrementalAppendPreview('', entries)
      : deriveBranchPreview(entries, full.activeLeafId);
    this.history.touch(full);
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
    this.bumpRevision();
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
  }

  persistSkills(options?: SkillPromptCacheOptions): void {
    this.skillSync.persist(this.skillsRegistry, (list) => this.commitSkillList(list, options));
  }

  listSessionSummaries(includeArchived = false, limit?: number): PersistentChatSessionSummary[] {
    const rows = sortedSessionMeta(this.sessionMeta.values(), includeArchived);
    return (limit === undefined ? rows : rows.slice(0, limit)).map((meta) => summaryRowToSession(meta, [], true));
  }

  listSessions(includeArchived = false): PersistentChatSession[] {
    return sortedSessionMeta(this.sessionMeta.values(), includeArchived).map((meta) => {
      const full = this.getOrLoadSessionRef(meta.sessionId);
      return full ? cloneSession(full) : summaryRowToSession(meta, [], false);
    });
  }

  getSession(id: string, options?: { summary?: boolean }): PersistentChatSession | undefined {
    if (options?.summary) {
      const meta = this.sessionMeta.get(id.trim());
      return meta && summaryRowToSession(meta, [], true);
    }
    const found = this.getOrLoadSessionRef(id.trim());
    return found ? cloneSession(found) : undefined;
  }

  /** Paginated window access for very long sessions (head-first and tail-first). */
  getSessionPage(id: string, opts?: SessionPageOptions): SessionPageResult | undefined {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return undefined;
    const cold = !this.history.sessions.has(cleanId) && (opts?.limit !== undefined || opts?.tail) ? this.sqlite : null;
    const cached = cold ? cold.loadPageSummary(meta) : this.history.summaries.get(cleanId);
    let page = cold ? tryBuildColdSessionPage(cold, meta, opts, cached) : undefined;
    if (!page) {
      const full = this.getOrLoadSessionRef(cleanId);
      if (!full) return undefined;
      if (full.entries.length !== meta.entryCount) return buildSessionPageFromFull(full, opts);
      page = buildSessionPageFromFull(full, opts, meta, cached && { ...cached });
    }
    if (!cached && page.contextSummary && page.session.entries.length < meta.entryCount) {
      if (!cold) this.history.summaries.set(cleanId, { ...page.contextSummary });
      this.sqlite?.savePageSummary(meta, page.contextSummary);
    }
    return page;
  }

  /** Sub-millisecond cross-session full-text search via SQLite FTS5 unicode61 index (with safe LIKE and in-memory fallback). */
  searchSessions(query: string, limit = 20, offset = 0, options?: SessionSearchOptions): SessionSearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    if (this.sqlite) return this.sqlite.searchSessions(clean, limit, offset, options);
    return searchHotSessionsInMemory(this.history.sessions.values(), clean, limit, offset, options);
  }

  /** Zero-copy scalar accessor for hot paths that only inspect session workspace/metadata. */
  getSessionWorkspacePath(id: string): string | undefined {
    return this.sessionMeta.get(id.trim())?.workspacePath;
  }

  /** Null for an unknown conversation; never loads its entries. */
  getSessionRunSettings(id: string): SessionRunSettings | null {
    const meta = this.sessionMeta.get(id.trim());
    if (!meta) return null;
    const { modelId, workspacePath, agentId, strengthProfile, effort, generationParams, harnessMode, permissionPolicy, executionPlane } = meta;
    return { modelId, workspacePath, agentId, strengthProfile, effort, ...(generationParams ? { generationParams } : {}), harnessMode, ...(permissionPolicy ? { permissionPolicy } : {}), executionPlane };
  }

  /** Undefined for an unknown conversation; never loads its entries. */
  getSessionEntryCount(id: string): number | undefined {
    return this.sessionMeta.get(id.trim())?.entryCount;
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
    if (session.entries.length > 0) {
      session.todos = resolveBranchTodos(session.entries, session.activeLeafId, session.todos);
    }
    const meta = sessionToSummaryRow(session);
    this.sessionMeta.set(session.sessionId, meta);
    this.replaceHistory(session, meta);
    return cloneSession(session);
  }

  updateSession(id: string, patch: UpdateSessionPatch, options?: { summary?: boolean }): PersistentChatSession | undefined {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return undefined;
    const prevLeafId = meta.activeLeafId;
    const summary = options?.summary && patch.activeLeafId === undefined;
    const full = summary && this.sqlite ? this.history.sessions.get(cleanId) : this.getOrLoadSessionRef(cleanId);
    if (full) assertValidPatchActiveLeafId(full.entries, patch.activeLeafId);
    const { changed, invalidateCache } = applySessionMetaPatch(meta, patch, full);
    if (full && meta.activeLeafId !== prevLeafId) {
      meta.lastPreview = deriveBranchPreview(full.entries, meta.activeLeafId);
      if (!Array.isArray(patch.todos)) syncBranchTodosToSessionAndMeta(full, meta, meta.todos);
    }
    if (changed) {
      if (invalidateCache) this.promptCache.invalidate(cleanId);
      this.bumpSessionRevision(cleanId);
      if (this.sqlite) this.sqlite.scheduleUpdateSessionMeta(meta);
      else this.writer?.markSessionDirty(cleanId);
    }
    if (summary) return summaryRowToSession(meta, [], true);
    return full ? cloneSession(full) : undefined;
  }

  /** Zero-copy hot-path todos update for streaming tool callbacks. */
  updateSessionTodosFast(id: string, todos: TodoChecklistItem[], expectedEpoch?: number): void {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta || (expectedEpoch !== undefined && this.getSessionEpoch(cleanId) !== expectedEpoch)) return;
    meta.todos = todos.map((t) => ({ ...t }));
    meta.updatedAt = new Date().toISOString();
    const hot = this.history.sessions.get(cleanId);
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
    preserveActiveLeaf = false,
  ): boolean {
    const cleanId = id.trim();
    if (expectedEpoch !== undefined && this.getSessionEpoch(cleanId) !== expectedEpoch) {
      return false;
    }
    const existing = this.getOrLoadSessionRef(cleanId);
    const meta = this.sessionMeta.get(cleanId);
    if (!existing || !meta) return false;

    const now = new Date().toISOString();
    const { deltaRows, byteDelta } = applySessionAppendMutation(existing, meta, this.history.indexes, incomingEntries, todos, preserveActiveLeaf, now);
    this.bumpSessionRevision(cleanId);

    if (this.sqlite) {
      this.history.resize(cleanId, byteDelta);
      this.sqlite.scheduleAppendEntries(cleanId, deltaRows, {
        updatedAt: now,
        entryCount: meta.entryCount,
        lastPreview: meta.lastPreview,
        todos: meta.todos,
        activeLeafId: meta.activeLeafId,
        hasBranches: meta.hasBranches,
      });
      if (deltaRows.length >= meta.entryCount) this.saveLinearSummary(existing, meta);
    } else {
      this.writer?.markSessionDirty(cleanId);
    }
    return true;
  }

  appendSessionEntries(id: string, incomingEntries: SessionTreeEntry[], todos?: TodoChecklistItem[]): PersistentChatSession | undefined {
    if (!this.appendSessionEntriesFast(id, incomingEntries, todos)) return undefined;
    const found = this.history.sessions.get(id.trim());
    return found ? cloneSession(found) : undefined;
  }

  branchSession(
    sessionId: string,
    entryId?: string,
    newTitle?: string,
    opts?: { beforeEntryId?: string; groupId?: string | null },
  ): PersistentChatSession | undefined {
    const source = this.getOrLoadSessionRef(sessionId.trim());
    if (!source) return undefined;
    const input = buildBranchedSessionInput(source, entryId, newTitle, opts);
    return input ? this.createSession(input) : undefined;
  }

  truncateSessionEntries(
    sessionId: string,
    opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
  ): PersistentChatSession | undefined {
    const cleanId = sessionId.trim();
    const existing = this.getOrLoadSessionRef(cleanId);
    const meta = this.sessionMeta.get(cleanId);
    if (!existing || !meta) return undefined;
    const hadTodoWrites = hasTodoWriteEntries(existing.entries);
    const pruned = truncateSessionTreeEntries(existing.entries, opts);
    if (!pruned) return undefined;
    this.bumpSessionEpoch(cleanId);
    this.runRegistry.abortSessionRun(cleanId);
    existing.entries = pruned.entries;
    if (pruned.activeLeafId !== undefined) {
      existing.activeLeafId = pruned.activeLeafId;
      meta.activeLeafId = pruned.activeLeafId;
    } else {
      delete existing.activeLeafId;
      delete meta.activeLeafId;
    }
    if (hadTodoWrites) syncBranchTodosToSessionAndMeta(existing, meta, []);
    const now = new Date().toISOString();
    existing.updatedAt = now;
    meta.updatedAt = now;
    meta.entryCount = existing.entries.length;
    meta.hasBranches = hasSessionBranches(existing.entries);
    meta.lastPreview = deriveBranchPreview(existing.entries, existing.activeLeafId);
    this.promptCache.invalidate(cleanId);
    this.replaceHistory(existing, meta);
    return cloneSession(existing);
  }

  deleteSession(id: string): boolean {
    const cleanId = id.trim();
    this.bumpSessionEpoch(cleanId);
    this.runRegistry.abortSessionRun(cleanId);
    const deleted = this.sessionMeta.delete(cleanId);
    if (deleted) {
      this.history.evict(cleanId);
      this.sessionEpochs.delete(cleanId);
      this.sessionRevisions.delete(cleanId);
      const onRemoved = !this.sqlite ? (cpId: string) => this.writer?.markCheckpointDeleted(cpId) : undefined;
      pruneSessionCheckpoints(this.checkpointsMeta, this.checkpointsMetaById, this.memoryCheckpointBlobs, cleanId, onRemoved);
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

    const result = await workspace.restoreCheckpoint(target);
    if (!result.ok) return result;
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
  createSkill(input: { id?: string; name: string; category?: SkillCategory; summary: string; content: string; autoLoad?: boolean; enabled?: boolean; requiresTools?: string[] }, options?: SkillPromptCacheOptions) {
    return this.skillSync.mutate(this.skillsRegistry, () => this.commitGlobalSkills(options), (list) => this.commitSkillList(list, options), { kind: 'create', input });
  }
  patchSkill(id: string, patch: Partial<Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>>, options?: SkillPromptCacheOptions) {
    return this.skillSync.mutate(this.skillsRegistry, () => this.commitGlobalSkills(options), (list) => this.commitSkillList(list, options), { kind: 'patch', id, patch });
  }
  toggleSkill(id: string, enabled: boolean, options?: SkillPromptCacheOptions) {
    return this.skillSync.mutate(this.skillsRegistry, () => this.commitGlobalSkills(options), (list) => this.commitSkillList(list, options), { kind: 'toggle', id, enabled });
  }
  deleteSkill(id: string, options?: SkillPromptCacheOptions) {
    return this.skillSync.mutate(this.skillsRegistry, () => this.commitGlobalSkills(options), (list) => this.commitSkillList(list, options), { kind: 'delete', id });
  }

  getSettings(): ProductSettings {
    return {
      ...this.settings,
      sidebarPages: [...this.settings.sidebarPages],
      ...(this.settings.sessionGroups ? { sessionGroups: this.settings.sessionGroups.map((group) => ({ ...group })) } : {}),
      ...(this.settings.modelProfiles ? { modelProfiles: this.settings.modelProfiles.map((p) => ({ ...p })) } : {}),
      ...(this.settings.promptSnippets ? { promptSnippets: this.settings.promptSnippets.map((s) => ({ ...s, agentIds: [...s.agentIds] })) } : {}),
      ...(this.settings.webSearch ? { webSearch: { ...this.settings.webSearch } } : {}),
      ...(this.settings.assistantPersonas ? { assistantPersonas: this.settings.assistantPersonas.map((persona) => ({
        ...persona, ...(persona.generationParams ? { generationParams: { ...persona.generationParams } } : {}),
      })) } : {}),
    };
  }

  getPublicSettings(): PublicProductSettings {
    return toPublicProductSettings(this.settings);
  }

  updateSettings(patch: Parameters<typeof applyOriginSafeSettingsPatch>[1]): ProductSettings {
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

  registerRun(runId: string | undefined, sessionId: string, opts?: RegisterRunOptions): ActiveRunController {
    return this.runRegistry.registerRun(runId, sessionId, opts);
  }

  finishRun(runId: string, expectedCtrl?: ActiveRunController): void {
    const id = this.runRegistry.finishRun(runId, expectedCtrl);
    if (!id || !this.sqlite) return;
    const full = this.history.sessions.get(id);
    const meta = this.sessionMeta.get(id);
    if (full && meta && !this.getActiveRun(id)) this.saveLinearSummary(full, meta);
    this.history.trim();
  }

  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined {
    return this.runRegistry.getActiveRun(runIdOrSessionId);
  }

  getPromptSuggestion(runId: string, sessionId: string): ActiveRunController['promptSuggestion'] {
    return this.runRegistry.getPromptSuggestion(runId, sessionId);
  }

  listActiveRuns(sessionId?: string): ActiveRunSummary[] {
    return this.runRegistry.listActiveRuns(sessionId);
  }

  pushRunEvent(runId: string, event: RunStreamSseEvent, expectedCtrl?: ActiveRunController): number {
    return this.runRegistry.pushRunEvent(runId, event, expectedCtrl);
  }

  subscribeRunEvents(runId: string, afterSeq: number, listener: (seq: number, event: RunStreamSseEvent) => void, onFinish?: () => void) {
    return this.runRegistry.subscribeRun(runId, afterSeq, listener, onFinish);
  }

  setPendingApproval(runId: string, pending: PendingRunApprovalState, expectedCtrl?: ActiveRunController): void {
    this.runRegistry.setPendingApproval(runId, pending, expectedCtrl);
  }

  resolvePendingApproval(approvalIdOrToolCallId: string, decision: ToolApprovalDecision, scope?: { sessionId?: string; runId?: string }) {
    return this.runRegistry.resolvePendingApproval(approvalIdOrToolCallId, decision, scope);
  }

  enqueueSteer(runId: string, message: WireUserMessage, expectedConfig?: SteerRunConfig) {
    return this.runRegistry.enqueueSteer(runId, message, expectedConfig);
  }

  drainSteer(runId: string, expectedCtrl?: ActiveRunController) {
    return this.runRegistry.drainSteer(runId, expectedCtrl);
  }

  abortRun(runId: string): { ok: boolean; sessionId?: string } {
    return this.runRegistry.abortRun(runId);
  }
  abortCompareGroup(compareGroupId: string) { return this.runRegistry.abortCompareGroup(compareGroupId); }

  abortAllActiveRuns(): void {
    this.runRegistry.abortAllActiveRuns();
  }

  abortAndDrainActiveRuns(timeoutMs?: number) {
    return this.runRegistry.abortAndDrainActiveRuns(timeoutMs);
  }

  async flush(): Promise<void> {
    if (this.sqlite) this.sqlite.flushSync();
    if (this.writer) await this.writer.flush();
  }

  close(): void {
    this.history.close();
    this.dreams.close();
    this.sqlite?.close();
  }
}
