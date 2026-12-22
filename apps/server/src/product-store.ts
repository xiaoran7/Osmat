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
  removeCustomSkillFromOsmatHome,
  syncCustomSkillsWithOsmatHome,
  syncOsmatConfigFile,
  writeCustomSkillToOsmatHome,
  type OsmatHomeLayout,
} from './osmat-home.js';
import { DurableParkedApprovalStore, mergeParkedRunsIntoActiveSummaries } from './durable-approval-park.js';
import { ProductRunRegistry } from './product-run-registry.js';
import {
  ProductSqliteEngine, tryLoadNodeSqlite,
  type SessionSearchHit, type SessionSummaryRow,
} from './product-sqlite.js';
import {
  applyOriginSafeSettingsPatch, applySessionMetaPatch, buildDefaultProductSettings, buildNewSessionRecord,
  cloneEntry, cloneSession, derivePreview, formatSessionExportMarkdown, hydrateSessionExtFromRecord,
  maskSecretKey, mergeSeedSkills, normalizeProductSettings, sessionToSummaryRow,
  sliceEntriesUpToBranch, stripCheckpointBlobs, summaryRowToSession, syncSessionExtMapEntry, toPublicProductSettings,
  type ActiveRunController, type ActiveRunSummary, type CreateSessionInput, type PendingRunApprovalState,
  type PersistentChatSessionSummary, type ProductSettings, type ProductStoreOptions,
  type PublicProductSettings, type SessionExtRecord, type UpdateSessionPatch,
} from './product-store-helpers.js';
import {
  ProductStoreAsyncWriter, loadPersistedCheckpoints, loadPersistedSessions,
  readJsonFileSafe, writeAtomicUtf8Sync,
} from './product-store-io.js';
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
  readonly durableParks: DurableParkedApprovalStore;

  private readonly workspaceLabel: string;
  private readonly defaultUpstreamBaseUrl: string;
  private readonly defaultAgentHubBaseUrl: string;
  private readonly sqlite: ProductSqliteEngine | null = null;
  private readonly sessionMeta = new Map<string, SessionSummaryRow>();
  private readonly hotSessions = new Map<string, PersistentChatSession>();
  private readonly sessionEntryIndex = new Map<string, Map<string, number>>();
  private readonly sessionEpochs = new Map<string, number>();
  private readonly sessionRevisions = new Map<string, number>();
  private readonly sessionExtMap = new Map<string, SessionExtRecord>();
  private checkpointsMeta: FileCheckpointRecord[] = [];
  private readonly checkpointsMetaById = new Map<string, FileCheckpointRecord>();
  private readonly memoryCheckpointBlobs = new Map<string, { beforeContent: string; afterContent: string }>();
  private settings: ProductSettings;
  private readonly runRegistry = new ProductRunRegistry();
  private lastDiskSkillsSyncAt = 0;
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
      try {
        this.sqlite = new ProductSqliteEngine(this.dataDir, { maxCheckpoints: MAX_CHECKPOINTS });
      } catch {
        this.sqlite = null;
      }
    }
    this.durableParks = new DurableParkedApprovalStore(this.sqlite);

    let loadedSettings: Partial<ProductSettings> | null = null;
    let loadedSkills: SkillDocument[] | null = null;

    if (this.sqlite) {
      loadedSettings = this.sqlite.getKvJson<Partial<ProductSettings>>('settings');
      loadedSkills = this.sqlite.getKvJson<SkillDocument[]>('skills');
      const extRecord = this.sqlite.getKvJson<Record<string, SessionExtRecord>>('session_ext_map');
      const metas = this.sqlite.listSessionMeta(true);
      hydrateSessionExtFromRecord(extRecord, this.sessionExtMap, metas);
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
        this.memoryCheckpointBlobs.set(rec.checkpointId, { beforeContent: rec.beforeContent, afterContent: rec.afterContent });
      }
      this.writer = new ProductStoreAsyncWriter(this.dataDir, {
        getSession: (id) => this.hotSessions.get(id),
        getCheckpoint: (id) => this.materializeCheckpoint(id),
        getAllCheckpoints: () => this.checkpointsMeta.map((m) => this.materializeCheckpoint(m.checkpointId) ?? m),
        getSettings: () => this.settings,
        getSkills: () => this.skillsRegistry.list(),
      });
    }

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
    const memoryRaw =
      (memoryPath && existsSync(memoryPath) ? readFileSync(memoryPath, 'utf8') : '') ||
      (legacyMemPath && existsSync(legacyMemPath) ? readFileSync(legacyMemPath, 'utf8') : '');
    const userRaw =
      (userPath && existsSync(userPath) ? readFileSync(userPath, 'utf8') : '') ||
      (legacyUserPath && existsSync(legacyUserPath) ? readFileSync(legacyUserPath, 'utf8') : '');
    this.memoryStore = new DeclarativeMemoryStore({ memoryRaw, userRaw });
    const diskSkills = homeLayout ? loadDiskSkillsFromOsmatHome(homeLayout.skillsDir) : [];
    this.skillsRegistry = new SkillsRegistry(mergeSeedSkills([...(loadedSkills ?? []), ...diskSkills]));
    this.lastDiskSkillsSyncAt = Date.now();
  }

  private syncDiskSkillsIfStale(): void {
    if (!this.osmatHome) return;
    const now = Date.now();
    if (now - this.lastDiskSkillsSyncAt < 2_000) return;
    this.lastDiskSkillsSyncAt = now;
    const diskSkills = loadDiskSkillsFromOsmatHome(this.osmatHome.skillsDir);
    if (diskSkills.length === 0) return;
    const existingIds = new Set(this.skillsRegistry.list().map((s) => s.id));
    for (const ds of diskSkills) {
      if (!existingIds.has(ds.id)) {
        this.skillsRegistry.create({
          id: ds.id, name: ds.name, category: ds.category, summary: ds.summary,
          content: ds.content, autoLoad: ds.autoLoad, enabled: ds.enabled, requiresTools: ds.requiresTools,
        });
      }
    }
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

  private syncSessionExt(sessionId: string, meta: SessionSummaryRow): void {
    const serialized = syncSessionExtMapEntry(this.sessionExtMap, sessionId, meta);
    if (this.sqlite) this.sqlite.setKvJson('session_ext_map', serialized);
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
      this.syncSessionExt(cleanId, meta);
      if (!this.sqlite) this.writer?.markSessionDirty(cleanId);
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
    const blob = this.memoryCheckpointBlobs.get(checkpointId);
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
    const list = this.skillsRegistry.list();
    if (this.osmatHome) syncCustomSkillsWithOsmatHome(this.osmatHome.skillsDir, list);
    this.bumpRevision();
    if (this.sqlite) this.sqlite.setKvJson('skills', list);
    else this.writer?.markSkillsDirty();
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

  listSessions(includeArchived = false): PersistentChatSession[] {
    const out: SessionSummaryRow[] = [];
    for (const meta of this.sessionMeta.values()) {
      if (includeArchived || !meta.archived) out.push(meta);
    }
    out.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0));
    return out.map((m) => {
      const full = this.getOrLoadSessionRef(m.sessionId);
      return full ? cloneSession(full) : summaryRowToSession(m, [], false);
    });
  }

  getSession(id: string): PersistentChatSession | undefined {
    const found = this.getOrLoadSessionRef(id.trim());
    return found ? cloneSession(found) : undefined;
  }

  /** Paginated window access for very long sessions. */
  getSessionPage(id: string, opts?: { offset?: number; limit?: number }): { session: PersistentChatSession; totalEntries: number } | undefined {
    const cleanId = id.trim();
    const meta = this.sessionMeta.get(cleanId);
    if (!meta) return undefined;
    if (this.sqlite && !this.hotSessions.has(cleanId) && opts?.limit !== undefined) {
      const pageEntries = this.sqlite.getSessionEntries(cleanId, opts);
      return { session: summaryRowToSession(meta, pageEntries, false), totalEntries: meta.entryCount };
    }
    const full = this.getOrLoadSessionRef(cleanId);
    if (!full) return undefined;
    const totalEntries = full.entries.length;
    const offset = Math.max(0, opts?.offset ?? 0);
    const slice = opts?.limit !== undefined ? full.entries.slice(offset, offset + Math.max(1, opts.limit)) : full.entries;
    return {
      session: { ...full, entries: slice.map(cloneEntry), todos: full.todos.map((t) => ({ ...t })) },
      totalEntries,
    };
  }

  /** Sub-millisecond cross-session full-text search via SQLite FTS5 trigram index (with in-memory fallback). */
  searchSessions(query: string, limit = 20): SessionSearchHit[] {
    const clean = query.trim();
    if (!clean) return [];
    if (this.sqlite) return this.sqlite.searchSessions(clean, limit);
    const lower = clean.toLowerCase();
    const hits: SessionSearchHit[] = [];
    for (const s of this.hotSessions.values()) {
      if (s.title.toLowerCase().includes(lower)) {
        hits.push({ sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt, snippet: s.title });
      } else {
        const hitEntry = s.entries.find((e) => (e.content ?? '').toLowerCase().includes(lower));
        if (hitEntry) {
          hits.push({
            sessionId: s.sessionId,
            title: s.title,
            updatedAt: s.updatedAt,
            entryId: hitEntry.id,
            snippet: (hitEntry.content ?? '').slice(0, 180),
          });
        }
      }
      if (hits.length >= limit) break;
    }
    return hits;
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
    const hot = this.hotSessions.get(cleanId);
    const { changed, invalidateCache } = applySessionMetaPatch(meta, patch, hot);
    if (changed) {
      if (invalidateCache) this.promptCache.invalidate(cleanId);
      if (patch.activeLeafId !== undefined || patch.allowedTools !== undefined) {
        this.syncSessionExt(cleanId, meta);
      }
      this.bumpSessionRevision(cleanId);
      if (this.sqlite) this.sqlite.scheduleUpdateSessionMeta(meta);
      else this.writer?.markSessionDirty(cleanId);
    }
    const full = hot ?? this.getOrLoadSessionRef(cleanId);
    return full ? cloneSession(full) : undefined;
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
      this.syncSessionExt(cleanId, meta);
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
    const sliced = sliceEntriesUpToBranch(source.entries, entryId);
    if (sliced === null) return undefined;
    const resolvedEntryId = entryId?.trim() || sliced.at(-1)?.id;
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
      todos: source.todos,
      parentSessionId: source.sessionId,
      ...(resolvedEntryId ? { branchedFromEntryId: resolvedEntryId } : {}),
    });
  }

  truncateSessionEntries(
    sessionId: string,
    opts: { keepCount?: number; beforeEntryId?: string; afterEntryId?: string },
  ): PersistentChatSession | undefined {
    const cleanId = sessionId.trim();
    this.bumpSessionEpoch(cleanId);
    this.runRegistry.abortSessionRun(cleanId);
    this.durableParks.expireSessionParks(cleanId);
    const existing = this.getOrLoadSessionRef(cleanId);
    const meta = this.sessionMeta.get(cleanId);
    if (!existing || !meta) return undefined;
    let nextLen = existing.entries.length;
    if (typeof opts.keepCount === 'number' && Number.isFinite(opts.keepCount)) {
      nextLen = Math.max(0, Math.min(existing.entries.length, Math.floor(opts.keepCount)));
    } else if (opts.beforeEntryId?.trim()) {
      const idx = existing.entries.findIndex((e) => e.id === opts.beforeEntryId!.trim());
      if (idx === -1) return undefined;
      nextLen = idx;
    } else if (opts.afterEntryId?.trim()) {
      const idx = existing.entries.findIndex((e) => e.id === opts.afterEntryId!.trim());
      if (idx === -1) return undefined;
      nextLen = idx + 1;
    }
    existing.entries = existing.entries.slice(0, nextLen);
    const nextTip = existing.entries.at(-1)?.id;
    existing.activeLeafId = nextTip;
    meta.activeLeafId = nextTip;
    this.syncSessionExt(cleanId, meta);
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
    this.durableParks.expireSessionParks(cleanId);
    const deleted = this.sessionMeta.delete(cleanId);
    if (deleted) {
      this.hotSessions.delete(cleanId);
      this.sessionEntryIndex.delete(cleanId);
      this.sessionEpochs.delete(cleanId);
      this.sessionRevisions.delete(cleanId);
      this.sessionExtMap.delete(cleanId);
      if (this.sqlite) {
        this.sqlite.setKvJson('session_ext_map', Object.fromEntries(this.sessionExtMap.entries()));
      }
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
    const target = this.materializeCheckpoint(cleanId);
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

  listSkills(): SkillDocument[] {
    this.syncDiskSkillsIfStale();
    return this.skillsRegistry.list();
  }
  getSkill(id: string): SkillDocument | undefined {
    this.syncDiskSkillsIfStale();
    return this.skillsRegistry.view(id);
  }
  createSkill(input: { id?: string; name: string; category?: SkillCategory; summary: string; content: string; autoLoad?: boolean; enabled?: boolean; requiresTools?: string[] }) {
    const res = this.skillsRegistry.create(input);
    if (res.ok) {
      if (this.osmatHome && res.skill) writeCustomSkillToOsmatHome(this.osmatHome.skillsDir, res.skill);
      this.persistSkills();
    }
    return res;
  }
  patchSkill(id: string, patch: Partial<Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>>) {
    const res = this.skillsRegistry.patch(id, patch);
    if (res.ok) {
      if (this.osmatHome && res.skill && !res.skill.builtin) writeCustomSkillToOsmatHome(this.osmatHome.skillsDir, res.skill);
      this.persistSkills();
    }
    return res;
  }
  toggleSkill(id: string, enabled: boolean) {
    const res = this.skillsRegistry.toggle(id, enabled);
    if (res.ok) {
      if (this.osmatHome && res.skill && !res.skill.builtin) writeCustomSkillToOsmatHome(this.osmatHome.skillsDir, res.skill);
      this.persistSkills();
    }
    return res;
  }
  deleteSkill(id: string) {
    const res = this.skillsRegistry.delete(id);
    if (res.ok) {
      if (this.osmatHome) removeCustomSkillFromOsmatHome(this.osmatHome.skillsDir, id);
      this.persistSkills();
    }
    return res;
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

  registerRun(runId: string | undefined, sessionId: string): ActiveRunController { return this.runRegistry.registerRun(runId, sessionId); }
  finishRun(runId: string, expectedCtrl?: ActiveRunController): void { this.runRegistry.finishRun(runId, expectedCtrl); }
  getActiveRun(runIdOrSessionId: string): ActiveRunController | undefined { return this.runRegistry.getActiveRun(runIdOrSessionId); }
  listActiveRuns(sessionId?: string): ActiveRunSummary[] {
    return mergeParkedRunsIntoActiveSummaries(this.runRegistry.listActiveRuns(sessionId), this.durableParks.listParked(sessionId));
  }
  pushRunEvent(runId: string, event: RunStreamSseEvent): number { return this.runRegistry.pushRunEvent(runId, event); }
  subscribeRunEvents(runId: string, afterSeq: number, listener: (seq: number, event: RunStreamSseEvent) => void) {
    return this.runRegistry.subscribeRun(runId, afterSeq, listener);
  }
  setPendingApproval(runId: string, pending: PendingRunApprovalState): void { this.runRegistry.setPendingApproval(runId, pending); }
  removePendingApproval(runId: string, approvalId: string): boolean { return this.runRegistry.removePendingApproval(runId, approvalId); }
  resolvePendingApproval(approvalIdOrToolCallId: string, decision: ToolApprovalDecision) {
    return this.runRegistry.resolvePendingApproval(approvalIdOrToolCallId, decision);
  }
  enqueueSteer(runId: string, message: WireUserMessage) { return this.runRegistry.enqueueSteer(runId, message); }
  drainSteer(runId: string) { return this.runRegistry.drainSteer(runId); }
  abortRun(runId: string): { ok: boolean; sessionId?: string } {
    const res = this.runRegistry.abortRun(runId);
    const expired = this.durableParks.expireRunParks(runId);
    return res.ok || expired > 0 ? { ok: true, sessionId: res.sessionId } : res;
  }
  abortAllActiveRuns(): void { this.runRegistry.abortAllActiveRuns(); }
  async flush(): Promise<void> { if (this.sqlite) this.sqlite.flushSync(); if (this.writer) await this.writer.flush(); }
  close(): void { this.sqlite?.close(); }
}
