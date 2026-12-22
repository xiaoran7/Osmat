/**
 * Multi-Agent Collaboration, Arbitration & Worktree Slot HTTP Routes (`routes-collab.ts`).
 * - `/v1/collab/overview|slots|leases|decisions|resources/*`
 * - `/v1/arbiter/read|check|record|shell` (shared by internal Harness & external CLI hooks)
 * - `CollabRuntime.prepareRunWorkspace()` for dual-track runtime arbitration in `/v1/runs/stream`
 * Author: Tanner
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  CollabDispatchMode,
  RepoCollabOverview,
  WorkspaceOperations,
  WriteScopeSpec,
} from '@osmat/protocol';
import {
  DEFAULT_PROTECTED_HOTSPOTS,
  formatWorkspaceDecisionsDelta,
  normalizeCollabRelPath,
  recommendCollabDispatchMode,
} from '@osmat/harness';
import { stopBackgroundProcessesForWorkspace } from './bg-process-manager.js';
import { computeContentReadToken } from './code-intel-and-edit.js';
import { ArbiterWorkspaceOps, RepoArbiter, resolveCanonicalRepoIdentity } from './repo-arbiter.js';
import { readJsonBody, sendJson } from './routes-v2.js';
import { WorktreeSlotManager } from './worktree-slot-manager.js';
import type { RegisteredWorkspaceBrowser } from './workspace-browser.js';
import { MAX_READ_FILE_BYTES, resolveJailedWorkspacePath } from './workspace-jail.js';
import type { NodeWorkspaceOperations } from './workspace-ops.js';

export interface CollabRuntimeOptions {
  dataDir?: string | null;
  worktreesRoot?: string;
  workspace: NodeWorkspaceOperations;
  workspaceBrowser?: RegisteredWorkspaceBrowser;
}

export interface PrepareRunWorkspaceInput {
  runId: string;
  sessionId: string;
  workspaceRoot: string;
  baseWorkspace: WorkspaceOperations;
  agentLabel: string;
  taskTitle: string;
  intentSummary?: string;
  collabMode?: CollabDispatchMode;
  writeScope?: WriteScopeSpec;
  slotId?: string;
}

export interface PrepareRunWorkspaceResult {
  ok: boolean;
  error?: string;
  code?: string;
  effectiveRoot: string;
  workspace: WorkspaceOperations;
  coordinationContext: string;
  repoKey: string;
  mode: CollabDispatchMode;
  slotId?: string;
  release: () => void;
}

function parseDispatchMode(raw: unknown): CollabDispatchMode | undefined {
  if (raw === 'readonly' || raw === 'scoped_shared' || raw === 'isolated_worktree') return raw;
  return undefined;
}

function parseWriteScopeInput(raw: unknown): WriteScopeSpec | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const allowGlobs = Array.isArray(obj.allowGlobs)
    ? obj.allowGlobs.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((s) => s.trim())
    : [];
  const protectedHotspots = Array.isArray(obj.protectedHotspots)
    ? obj.protectedHotspots.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((s) => s.trim())
    : undefined;
  return {
    allowGlobs,
    ...(protectedHotspots ? { protectedHotspots } : {}),
    ...(obj.allowHotspots === true ? { allowHotspots: true } : {}),
  };
}

export class CollabRuntime {
  readonly arbiter: RepoArbiter;
  readonly slots: WorktreeSlotManager;
  readonly dataDir: string | null;
  private readonly defaultWorkspace: NodeWorkspaceOperations;
  private readonly workspaceBrowser?: RegisteredWorkspaceBrowser;

  constructor(options: CollabRuntimeOptions) {
    this.dataDir = options.dataDir?.trim() || null;
    this.defaultWorkspace = options.workspace;
    this.workspaceBrowser = options.workspaceBrowser;
    this.arbiter = new RepoArbiter(options.dataDir);
    this.slots = new WorktreeSlotManager({
      dataDir: options.dataDir,
      worktreesRoot: options.worktreesRoot,
      arbiter: this.arbiter,
      onRegisterSlotWorkspace: async (wtPath) => {
        if (this.workspaceBrowser) {
          await this.workspaceBrowser.selectWorkspaceDetailed(wtPath);
        }
      },
      onBeforeRemoveSlot: async (wtPath) => {
        await stopBackgroundProcessesForWorkspace(wtPath);
      },
    });
  }

  close(): void {
    this.slots.close();
    this.arbiter.close();
  }

  resolveAuthorizedWorkspace(rawPath?: string | null): string | null {
    const clean = (rawPath ?? '').trim();
    if (!clean) return this.defaultWorkspace.rootDir;
    const slotHit = this.slots.findSlotByWorktreePath(clean);
    if (slotHit && existsSync(slotHit.worktreePath)) return slotHit.worktreePath;
    if (this.workspaceBrowser) {
      const reg = this.workspaceBrowser.resolveRegisteredWorkspacePath(clean);
      if (reg) return reg;
    }
    const abs = resolve(clean);
    const normAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
    const normDef = process.platform === 'win32' ? resolve(this.defaultWorkspace.rootDir).toLowerCase() : resolve(this.defaultWorkspace.rootDir);
    if (normAbs === normDef) return this.defaultWorkspace.rootDir;
    return null;
  }

  async getOverview(workspacePath?: string | null): Promise<{ ok: boolean; status: number; overview?: RepoCollabOverview; error?: string }> {
    const resolvedPath = this.resolveAuthorizedWorkspace(workspacePath);
    if (!resolvedPath) {
      return { ok: false, status: 403, error: 'workspace_not_registered' };
    }
    const radar = await this.slots.scanOverlapRadar(resolvedPath);
    const leases = this.arbiter.listActiveLeases(radar.repoKey);
    const decisions = this.arbiter.listDecisions(radar.repoKey, 24);
    const recentChanges = this.arbiter.listRecentChanges(radar.repoKey, undefined, 30);
    const resourceLocks = this.arbiter.listResourceLocks(radar.repoKey);
    const recommendation = recommendCollabDispatchMode({
      isGitRepo: radar.isGitRepo,
      activeWriteLeases: leases,
    });
    return {
      ok: true,
      status: 200,
      overview: {
        repoKey: radar.repoKey,
        repoRoot: radar.repoRoot,
        isGitRepo: radar.isGitRepo,
        baseBranch: radar.baseBranch,
        mainDirtyFiles: radar.mainDirtyFiles,
        recommendation,
        leases,
        slots: radar.slots,
        overlaps: radar.overlaps,
        decisions,
        recentChanges,
        resourceLocks,
        defaultHotspots: [...DEFAULT_PROTECTED_HOTSPOTS],
      },
    };
  }

  prepareRunWorkspace(input: PrepareRunWorkspaceInput): PrepareRunWorkspaceResult {
    const matchedSlot =
      (input.slotId ? this.slots.getSlot(input.slotId) : null) ??
      this.slots.findSlotByWorktreePath(input.workspaceRoot);
    const effectiveRoot = matchedSlot?.worktreePath ?? input.workspaceRoot;
    const identity = resolveCanonicalRepoIdentity(effectiveRoot);
    const activeLeases = this.arbiter.listActiveLeases(identity.repoKey).filter((l) => l.runId !== input.runId);
    const mode: CollabDispatchMode = matchedSlot
      ? 'isolated_worktree'
      : input.collabMode ?? 'scoped_shared';

    const hasExplicitScope = Boolean(input.writeScope && input.writeScope.allowGlobs.length > 0);
    const effectiveScope: WriteScopeSpec =
      mode === 'readonly'
        ? { allowGlobs: [] }
        : mode === 'isolated_worktree'
          ? { allowGlobs: ['**'], allowHotspots: true }
          : hasExplicitScope
            ? input.writeScope!
            : { allowGlobs: ['**'], allowHotspots: activeLeases.length === 0 };

    const leaseOutcome = this.arbiter.acquireLease({
      runId: input.runId,
      sessionId: input.sessionId,
      repoKey: identity.repoKey,
      workspacePath: effectiveRoot,
      slotId: matchedSlot?.slotId,
      mode,
      agentLabel: input.agentLabel,
      taskTitle: input.taskTitle,
      intentSummary: input.intentSummary ?? input.taskTitle,
      writeScope: effectiveScope,
      // Only enforce hard overlap rejection on lease acquisition when caller explicitly declared collabMode/writeScope;
      // otherwise allow run to proceed under Intent-CAS + destructive git protection so normal chats never brick unexpectedly.
      force: !(input.collabMode === 'scoped_shared' || hasExplicitScope),
    });

    if (!leaseOutcome.ok) {
      return {
        ok: false,
        code: leaseOutcome.code,
        error: leaseOutcome.reason,
        effectiveRoot,
        workspace: input.baseWorkspace,
        coordinationContext: '',
        repoKey: identity.repoKey,
        mode,
        release: () => {},
      };
    }

    const decisions = this.arbiter.listDecisions(identity.repoKey, 12);
    const coordinationContext = formatWorkspaceDecisionsDelta(decisions, activeLeases, 12);
    const wrapped = new ArbiterWorkspaceOps(input.baseWorkspace, {
      arbiter: this.arbiter,
      runId: input.runId,
      repoKey: identity.repoKey,
      authorLabel: input.agentLabel,
      taskTitle: input.taskTitle,
      intentSummary: input.intentSummary ?? input.taskTitle,
    });

    return {
      ok: true,
      effectiveRoot,
      workspace: wrapped,
      coordinationContext,
      repoKey: identity.repoKey,
      mode,
      slotId: matchedSlot?.slotId,
      release: () => {
        this.arbiter.releaseLease(input.runId);
      },
    };
  }
}

type ArbiterFileProbeResult =
  | { ok: true; relPath: string; exists: boolean; hash: string }
  | { ok: false; status: number; error: string; message: string };

async function probeJailedArbiterFile(
  authWs: string,
  relPath: string,
  dataDir: string | null,
  needHash: boolean,
): Promise<ArbiterFileProbeResult> {
  let jailed: { absPath: string; relPath: string };
  try {
    jailed = resolveJailedWorkspacePath(authWs, relPath, { dataDir });
  } catch (err) {
    return {
      ok: false,
      status: 403,
      error: 'workspace_boundary_violation',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const st = await stat(jailed.absPath);
    if (!st.isFile()) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_file_type',
        message: `Path "${jailed.relPath}" is not a regular file.`,
      };
    }
    if (!needHash) {
      return { ok: true, relPath: jailed.relPath, exists: true, hash: '' };
    }
    if (st.size > MAX_READ_FILE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: 'file_too_large',
        message: `File "${jailed.relPath}" exceeds ${Math.round(MAX_READ_FILE_BYTES / (1024 * 1024))} MiB arbiter read limit.`,
      };
    }
    return {
      ok: true,
      relPath: jailed.relPath,
      exists: true,
      hash: computeContentReadToken(await readFile(jailed.absPath)),
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return { ok: true, relPath: jailed.relPath, exists: false, hash: '' };
    }
    if (code === 'ENOTDIR') {
      return {
        ok: false,
        status: 400,
        error: 'invalid_file_type',
        message: `Path "${jailed.relPath}" traverses a non-directory component.`,
      };
    }
    return {
      ok: false,
      status: 403,
      error: 'workspace_boundary_violation',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function handleCollabRoute(
  req: IncomingMessage,
  res: ServerResponse,
  reqUrl: URL,
  runtime: CollabRuntime,
): Promise<boolean> {
  const { pathname } = reqUrl;
  const method = (req.method ?? 'GET').toUpperCase();
  if (!pathname.startsWith('/v1/collab') && !pathname.startsWith('/v1/arbiter')) {
    return false;
  }

  // --- Collaboration Overview & Worktree Slots ---
  if (method === 'GET' && pathname === '/v1/collab/overview') {
    const ws = reqUrl.searchParams.get('workspacePath');
    const result = await runtime.getOverview(ws);
    if (!result.ok || !result.overview) {
      sendJson(res, result.status, { ok: false, error: result.error ?? 'overview_failed' });
      return true;
    }
    sendJson(res, 200, { ok: true, overview: result.overview });
    return true;
  }

  if (method === 'GET' && pathname === '/v1/collab/slots') {
    const ws = reqUrl.searchParams.get('workspacePath');
    const includeClosed = reqUrl.searchParams.get('includeClosed') === '1';
    let repoKey: string | undefined;
    if (ws) {
      const auth = runtime.resolveAuthorizedWorkspace(ws);
      if (!auth) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered' });
        return true;
      }
      repoKey = resolveCanonicalRepoIdentity(auth).repoKey;
    }
    const slots = runtime.slots.listSlots(repoKey, includeClosed);
    sendJson(res, 200, { ok: true, slots });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/collab/slots') {
    const body = await readJsonBody(req);
    const wsRaw = typeof body.workspacePath === 'string' ? body.workspacePath : undefined;
    const authWs = runtime.resolveAuthorizedWorkspace(wsRaw);
    if (!authWs) {
      sendJson(res, 403, { ok: false, error: 'workspace_not_registered', message: 'Workspace path is not registered.' });
      return true;
    }
    const taskTitle = typeof body.taskTitle === 'string' && body.taskTitle.trim() ? body.taskTitle.trim() : '并行任务';
    const created = await runtime.slots.createSlot({
      repoPath: authWs,
      taskTitle,
      intentSummary: typeof body.intentSummary === 'string' ? body.intentSummary : undefined,
      baseBranch: typeof body.baseBranch === 'string' ? body.baseBranch : undefined,
      ownerRunId: typeof body.ownerRunId === 'string' ? body.ownerRunId : undefined,
      ownerSessionId: typeof body.ownerSessionId === 'string' ? body.ownerSessionId : undefined,
      agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
      linkNodeModules: body.linkNodeModules !== false,
    });
    if (!created.ok || !created.slot) {
      sendJson(res, 400, { ok: false, error: created.code ?? 'create_slot_failed', message: created.error });
      return true;
    }
    sendJson(res, 200, { ok: true, slot: created.slot });
    return true;
  }

  const slotDiffMatch = method === 'GET' ? /^\/v1\/collab\/slots\/([^/]+)\/diff$/.exec(pathname) : null;
  if (slotDiffMatch) {
    const slotId = decodeURIComponent(slotDiffMatch[1]!);
    const out = await runtime.slots.getSlotDiff(slotId);
    if (!out.ok || !out.diff) {
      sendJson(res, 404, { ok: false, error: 'slot_not_found', message: out.error });
      return true;
    }
    sendJson(res, 200, { ok: true, diff: out.diff });
    return true;
  }

  const slotMergeMatch = method === 'POST' ? /^\/v1\/collab\/slots\/([^/]+)\/merge$/.exec(pathname) : null;
  if (slotMergeMatch) {
    const slotId = decodeURIComponent(slotMergeMatch[1]!);
    const body = await readJsonBody(req);
    const out = await runtime.slots.mergeSlot(slotId, {
      autoCommitSlot: body.autoCommitSlot !== false,
      cleanupAfterMerge: body.cleanupAfterMerge !== false,
      recordDecision: body.recordDecision !== false,
    });
    sendJson(res, out.ok ? 200 : out.code === 'REBASE_CONFLICT' || out.code === 'MAIN_WORKING_TREE_DIRTY' ? 409 : 400, out);
    return true;
  }

  const slotDeleteMatch = method === 'DELETE' ? /^\/v1\/collab\/slots\/([^/]+)$/.exec(pathname) : null;
  if (slotDeleteMatch) {
    const slotId = decodeURIComponent(slotDeleteMatch[1]!);
    const out = await runtime.slots.removeSlot(slotId);
    sendJson(res, out.ok ? 200 : 404, out);
    return true;
  }

  // --- Leases ---
  if (method === 'GET' && pathname === '/v1/collab/leases') {
    const ws = reqUrl.searchParams.get('workspacePath');
    let repoKey: string | undefined;
    if (ws) {
      const auth = runtime.resolveAuthorizedWorkspace(ws);
      if (!auth) {
        sendJson(res, 403, { ok: false, error: 'workspace_not_registered' });
        return true;
      }
      repoKey = resolveCanonicalRepoIdentity(auth).repoKey;
    }
    sendJson(res, 200, { ok: true, leases: runtime.arbiter.listActiveLeases(repoKey) });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/collab/leases') {
    const body = await readJsonBody(req);
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const mode = parseDispatchMode(body.mode) ?? 'scoped_shared';
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    if (!runId || !authWs) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request', message: 'runId and registered workspacePath are required.' });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const out = runtime.arbiter.acquireLease({
      runId,
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      repoKey: id.repoKey,
      workspacePath: authWs,
      slotId: typeof body.slotId === 'string' ? body.slotId : undefined,
      mode,
      agentLabel: typeof body.agentLabel === 'string' && body.agentLabel.trim() ? body.agentLabel.trim() : 'external-cli',
      taskTitle: typeof body.taskTitle === 'string' && body.taskTitle.trim() ? body.taskTitle.trim() : 'Parallel Task',
      intentSummary: typeof body.intentSummary === 'string' ? body.intentSummary : undefined,
      writeScope: parseWriteScopeInput(body.writeScope),
      ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
      force: body.force === true,
    });
    sendJson(res, out.ok ? 200 : 409, out);
    return true;
  }

  const leaseDeleteMatch = method === 'DELETE' ? /^\/v1\/collab\/leases\/([^/]+)$/.exec(pathname) : null;
  if (leaseDeleteMatch) {
    const runId = decodeURIComponent(leaseDeleteMatch[1]!);
    const released = runtime.arbiter.releaseLease(runId);
    sendJson(res, 200, { ok: true, released, runId });
    return true;
  }

  // --- Workspace Decisions (`doNotRevert`) ---
  if (method === 'POST' && pathname === '/v1/collab/decisions') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
    if (!authWs || !summary) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request', message: 'summary and registered workspacePath are required.' });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const decision = runtime.arbiter.addDecision({
      repoKey: id.repoKey,
      summary,
      scopeGlobs: Array.isArray(body.scopeGlobs) ? body.scopeGlobs.map(String) : [],
      doNotRevert: body.doNotRevert !== false,
      authorRunId: typeof body.authorRunId === 'string' ? body.authorRunId : undefined,
      authorLabel: typeof body.authorLabel === 'string' ? body.authorLabel : 'Tanner',
    });
    sendJson(res, 200, { ok: true, decision });
    return true;
  }

  const decisionDeleteMatch = method === 'DELETE' ? /^\/v1\/collab\/decisions\/([^/]+)$/.exec(pathname) : null;
  if (decisionDeleteMatch) {
    const decisionId = decodeURIComponent(decisionDeleteMatch[1]!);
    const removed = runtime.arbiter.removeDecision(decisionId);
    sendJson(res, 200, { ok: true, removed, decisionId });
    return true;
  }

  // --- Named Resource Locks ---
  if (method === 'POST' && pathname === '/v1/collab/resources/acquire') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const resourceName = typeof body.resourceName === 'string' ? body.resourceName.trim() : '';
    const holderRunId = typeof body.holderRunId === 'string' ? body.holderRunId.trim() : '';
    if (!authWs || !resourceName || !holderRunId) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const out = runtime.arbiter.acquireResourceLock({
      repoKey: id.repoKey,
      resourceName,
      holderRunId,
      holderLabel: typeof body.holderLabel === 'string' ? body.holderLabel : undefined,
      ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined,
    });
    sendJson(res, out.ok ? 200 : 409, out);
    return true;
  }

  if (method === 'POST' && pathname === '/v1/collab/resources/release') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const resourceName = typeof body.resourceName === 'string' ? body.resourceName.trim() : '';
    if (!authWs || !resourceName) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const released = runtime.arbiter.releaseResourceLock({
      repoKey: id.repoKey,
      resourceName,
      holderRunId: typeof body.holderRunId === 'string' ? body.holderRunId : undefined,
    });
    sendJson(res, 200, { ok: true, released });
    return true;
  }

  // --- Unified Internal & External Hook Arbiter Gate (`/v1/arbiter/*`) ---
  if (method === 'POST' && pathname === '/v1/arbiter/read') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const relPath = normalizeCollabRelPath(typeof body.relPath === 'string' ? body.relPath : '');
    if (!authWs || !runId || !relPath) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const providedHash = typeof body.readHash === 'string' ? body.readHash.trim() : '';
    const probe = await probeJailedArbiterFile(authWs, relPath, runtime.dataDir, !providedHash);
    if (!probe.ok) {
      sendJson(res, probe.status, { ok: false, error: probe.error, message: probe.message });
      return true;
    }
    const readHash = providedHash || probe.hash;
    const id = resolveCanonicalRepoIdentity(authWs);
    if (readHash) runtime.arbiter.recordReadSnapshot({ runId, repoKey: id.repoKey, relPath: probe.relPath, readHash });
    sendJson(res, 200, { ok: true, repoKey: id.repoKey, relPath: probe.relPath, readHash });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/arbiter/check') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const relPath = normalizeCollabRelPath(typeof body.relPath === 'string' ? body.relPath : '');
    if (!authWs || !runId || !relPath) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const providedHash = typeof body.currentDiskHash === 'string' ? body.currentDiskHash.trim() : '';
    const probe = await probeJailedArbiterFile(authWs, relPath, runtime.dataDir, !providedHash);
    if (!probe.ok) {
      sendJson(res, probe.status, { ok: false, error: probe.error, message: probe.message });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const currentDiskHash = providedHash || probe.hash;
    const result = runtime.arbiter.checkWriteAllowed({
      runId,
      repoKey: id.repoKey,
      relPath: probe.relPath,
      fileExists: probe.exists,
      currentDiskHash: currentDiskHash || undefined,
      expectedReadHash: typeof body.expectedReadHash === 'string' ? body.expectedReadHash : undefined,
    });
    sendJson(res, result.allowed ? 200 : 409, { ok: result.allowed, ...result });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/arbiter/record') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const authorRunId = typeof body.authorRunId === 'string' ? body.authorRunId.trim() : typeof body.runId === 'string' ? body.runId.trim() : '';
    const relPath = normalizeCollabRelPath(typeof body.relPath === 'string' ? body.relPath : '');
    if (!authWs || !authorRunId || !relPath) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const providedHash = typeof body.nextHash === 'string' ? body.nextHash.trim() : '';
    const probe = await probeJailedArbiterFile(authWs, relPath, runtime.dataDir, !providedHash);
    if (!probe.ok) {
      sendJson(res, probe.status, { ok: false, error: probe.error, message: probe.message });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const nextHash = providedHash || probe.hash;
    const entry = runtime.arbiter.recordFileChange({
      repoKey: id.repoKey,
      relPath: probe.relPath,
      prevHash: typeof body.prevHash === 'string' ? body.prevHash : '',
      nextHash,
      authorRunId,
      authorLabel: typeof body.authorLabel === 'string' ? body.authorLabel : undefined,
      taskTitle: typeof body.taskTitle === 'string' ? body.taskTitle : undefined,
      intentSummary: typeof body.intentSummary === 'string' ? body.intentSummary : undefined,
      additions: typeof body.additions === 'number' ? body.additions : 0,
      deletions: typeof body.deletions === 'number' ? body.deletions : 0,
      changedSummary: typeof body.changedSummary === 'string' ? body.changedSummary : undefined,
    });
    sendJson(res, 200, { ok: true, entry });
    return true;
  }

  if (method === 'POST' && pathname === '/v1/arbiter/shell') {
    const body = await readJsonBody(req);
    const authWs = runtime.resolveAuthorizedWorkspace(typeof body.workspacePath === 'string' ? body.workspacePath : undefined);
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const command = typeof body.command === 'string' ? body.command : '';
    if (!authWs || !runId || !command.trim()) {
      sendJson(res, !authWs ? 403 : 400, { ok: false, error: !authWs ? 'workspace_not_registered' : 'invalid_request' });
      return true;
    }
    const id = resolveCanonicalRepoIdentity(authWs);
    const result = runtime.arbiter.checkShellCommand({ runId, repoKey: id.repoKey, command });
    sendJson(res, result.allowed ? 200 : 409, { ok: result.allowed, ...result });
    return true;
  }

  return false;
}
