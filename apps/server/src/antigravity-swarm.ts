/**
 * Read-Only Antigravity Swarm Inspector (`antigravity-swarm.ts`).
 * Reads `~/.gemini/antigravity/brain/<uuid>/.system_generated/swarm/{swarm.json,members.json,plan.json,board.jsonl}`
 * strictly in read-only mode so Osmat can display native Antigravity Swarm goal, roster, threads & live board.
 * Author: Tanner
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AntigravitySwarmMember {
  name: string;
  conversationId: string;
  role: 'coordinator' | 'worker';
  desiredState: string;
  phase: string;
  wakeMode: string;
  model: string;
  killed: boolean;
  taskSummary?: string;
}

export interface AntigravitySwarmThread {
  id: string;
  title: string;
  goal: string;
  tasks: string[];
}

export interface AntigravitySwarmBoardEntry {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
}

export interface AntigravitySwarmSnapshot {
  swarmId: string;
  coordinatorConversationId: string;
  title: string;
  backend: string;
  createdAt: string;
  goalTitle: string;
  goalLine: string;
  members: AntigravitySwarmMember[];
  threads: AntigravitySwarmThread[];
  board: AntigravitySwarmBoardEntry[];
  totalBoardCount: number;
  activeCount: number;
  isCurrentWorker?: boolean;
  currentMemberName?: string;
}

export interface AntigravitySwarmSummary {
  swarmId: string;
  coordinatorConversationId: string;
  title: string;
  goalTitle: string;
  memberCount: number;
  activeCount: number;
  createdAt: string;
}

export function normalizeAntigravityUuid(raw: string | undefined | null): string | null {
  const s = (raw ?? '').trim().replace(/^antigravity[_:-]/i, '');
  return UUID_RE.test(s) ? s.toLowerCase() : null;
}

export function resolveAntigravityBrainRoot(overrideRoot?: string): string {
  if (overrideRoot && overrideRoot.trim()) return overrideRoot.trim();
  const envRoot = process.env.OSMAT_ANTIGRAVITY_BRAIN_DIR?.trim();
  if (envRoot) return envRoot;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const MAX_BOARD_TAIL_BYTES = 128 * 1024;
const WORKER_INDEX_TTL_MS = 60_000;
const WORKER_INDEX_MISS_REFRESH_MS = 5_000;
const SWARM_SCAN_CONCURRENCY = 16;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]!);
      }
    }),
  );
  return results;
}

export type SwarmMemberPhaseKind = 'ended' | 'working' | 'waiting' | 'stopped';

export function classifySwarmMemberPhase(killed: boolean, phase: string): SwarmMemberPhaseKind {
  if (killed || /KILL|END/i.test(phase)) return 'ended';
  if (/RUN|WORK|EXEC|ACTIVE/i.test(phase)) return 'working';
  if (/WAIT|IDLE|READY/i.test(phase)) return 'waiting';
  return 'stopped';
}

function resolveMemberPhase(info: Record<string, unknown>, killed: boolean): string {
  return String(info.phase ?? (killed ? 'KILLED' : info.desired_state ?? 'IDLE')).toUpperCase();
}

function isMemberActive(killed: boolean, phase: string): boolean {
  const kind = classifySwarmMemberPhase(killed, phase);
  return kind === 'working' || kind === 'waiting';
}

function getRawMembers(membersDoc: Record<string, unknown> | null): Record<string, Record<string, unknown>> {
  return membersDoc && typeof membersDoc.members === 'object' && membersDoc.members !== null
    ? (membersDoc.members as Record<string, Record<string, unknown>>)
    : {};
}

function getGoalObject(planDoc: Record<string, unknown> | null): Record<string, unknown> | null {
  return planDoc && typeof planDoc.goal === 'object' && planDoc.goal !== null
    ? (planDoc.goal as Record<string, unknown>)
    : null;
}

function resolveSwarmTitle(
  membersDoc: Record<string, unknown> | null,
  goalObj: Record<string, unknown> | null,
): string {
  if (typeof membersDoc?.title === 'string' && membersDoc.title.trim()) {
    return membersDoc.title.trim();
  }
  return typeof goalObj?.title === 'string' ? goalObj.title : 'Antigravity Swarm';
}

export async function readBoardTail(
  filePath: string,
  maxItems = 40,
  maxTailBytes = MAX_BOARD_TAIL_BYTES,
): Promise<{ entries: AntigravitySwarmBoardEntry[]; total: number }> {
  try {
    const stat = await fs.stat(filePath);
    let raw: string;
    let truncatedHead = false;
    if (stat.size <= maxTailBytes) {
      raw = await fs.readFile(filePath, 'utf8');
    } else {
      truncatedHead = true;
      const fh = await fs.open(filePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxTailBytes);
        const { bytesRead } = await fh.read(buf, 0, maxTailBytes, stat.size - maxTailBytes);
        raw = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    }
    if (truncatedHead) {
      const nlIdx = raw.indexOf('\n');
      raw = nlIdx >= 0 ? raw.slice(nlIdx + 1) : '';
    }
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const slice = lines.slice(-maxItems);
    const entries: AntigravitySwarmBoardEntry[] = [];
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const text = typeof parsed.text === 'string' ? parsed.text : '';
        entries.push({
          seq: Number(parsed.seq ?? 0) || 0,
          agent: typeof parsed.agent === 'string' ? parsed.agent : 'unknown',
          text: text.length > 600 ? `${text.slice(0, 600)}…` : text,
          time: typeof parsed.time === 'string' ? parsed.time : '',
          kind: typeof parsed.kind === 'string' ? parsed.kind : undefined,
        });
      } catch {
        /* ignore malformed board line */
      }
    }
    const lastSeq = entries.at(-1)?.seq ?? 0;
    const total = truncatedHead ? Math.max(lines.length, lastSeq) : lines.length;
    return { entries, total };
  } catch {
    return { entries: [], total: 0 };
  }
}

export async function readAntigravitySwarmByCoordinatorDir(
  coordinatorId: string,
  brainRoot?: string,
): Promise<AntigravitySwarmSnapshot | null> {
  const cleanId = normalizeAntigravityUuid(coordinatorId);
  if (!cleanId) return null;
  const root = resolveAntigravityBrainRoot(brainRoot);
  const swarmDir = path.join(root, cleanId, '.system_generated', 'swarm');
  const meta = await readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'swarm.json'));
  if (!meta) return null;

  const [membersDoc, planDoc, boardRes] = await Promise.all([
    readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'members.json')),
    readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'plan.json')),
    readBoardTail(path.join(swarmDir, 'board.jsonl'), 40),
  ]);

  const rawTasks =
    planDoc && typeof planDoc.tasks === 'object' && planDoc.tasks !== null
      ? (planDoc.tasks as Record<string, unknown>)
      : {};
  const rawMembers = getRawMembers(membersDoc);

  const members: AntigravitySwarmMember[] = Object.entries(rawMembers).map(([name, info]) => {
    const roleRaw = String(info.role ?? '').toLowerCase();
    const killed = Boolean(info.killed);
    const phaseRaw = resolveMemberPhase(info, killed);
    return {
      name,
      conversationId: String(info.conversation_id ?? ''),
      role: roleRaw === 'coordinator' ? 'coordinator' : 'worker',
      desiredState: String(info.desired_state ?? ''),
      phase: phaseRaw,
      wakeMode: String(info.wake_mode ?? ''),
      model: String(info.model ?? ''),
      killed,
      taskSummary: typeof rawTasks[name] === 'string' ? (rawTasks[name] as string) : undefined,
    };
  });

  members.sort((a, b) => {
    if (a.role !== b.role) return a.role === 'coordinator' ? -1 : 1;
    if (a.killed !== b.killed) return a.killed ? 1 : -1;
    return a.name.localeCompare(b.name);
  });

  const activeCount = members.filter((m) => isMemberActive(m.killed, m.phase)).length;
  const goalObj = getGoalObject(planDoc);
  const rawThreads = Array.isArray(planDoc?.threads) ? (planDoc!.threads as Array<Record<string, unknown>>) : [];
  const threads: AntigravitySwarmThread[] = rawThreads.map((t, idx) => ({
    id: String(t.id ?? `thread-${idx + 1}`),
    title: String(t.title ?? ''),
    goal: String(t.goal ?? ''),
    tasks: Array.isArray(t.tasks) ? t.tasks.map((x) => String(x)) : [],
  }));

  return {
    swarmId: String(meta.swarm_id ?? cleanId),
    coordinatorConversationId: cleanId,
    title: resolveSwarmTitle(membersDoc, goalObj),
    backend: String(meta.backend ?? 'native'),
    createdAt: String(meta.created_at ?? ''),
    goalTitle: typeof goalObj?.title === 'string' ? goalObj.title : '',
    goalLine: typeof goalObj?.line === 'string' ? goalObj.line : '',
    members,
    threads,
    board: boardRes.entries,
    totalBoardCount: boardRes.total,
    activeCount,
  };
}

export async function readAntigravitySwarmSummaryByCoordinatorDir(
  coordinatorId: string,
  brainRoot?: string,
): Promise<AntigravitySwarmSummary | null> {
  const cleanId = normalizeAntigravityUuid(coordinatorId);
  if (!cleanId) return null;
  const root = resolveAntigravityBrainRoot(brainRoot);
  const swarmDir = path.join(root, cleanId, '.system_generated', 'swarm');
  const meta = await readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'swarm.json'));
  if (!meta) return null;

  const [membersDoc, planDoc] = await Promise.all([
    readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'members.json')),
    readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'plan.json')),
  ]);

  const rawMembers = getRawMembers(membersDoc);
  let memberCount = 0;
  let activeCount = 0;
  for (const info of Object.values(rawMembers)) {
    memberCount += 1;
    const killed = Boolean(info.killed);
    if (isMemberActive(killed, resolveMemberPhase(info, killed))) {
      activeCount += 1;
    }
  }
  const goalObj = getGoalObject(planDoc);

  return {
    swarmId: String(meta.swarm_id ?? cleanId),
    coordinatorConversationId: cleanId,
    title: resolveSwarmTitle(membersDoc, goalObj),
    goalTitle: typeof goalObj?.title === 'string' ? goalObj.title : '',
    memberCount,
    activeCount,
    createdAt: String(meta.created_at ?? ''),
  };
}

interface WorkerIndexCacheEntry {
  root: string;
  rootMtimeMs: number;
  builtAt: number;
  expiresAt: number;
  map: Map<string, string>;
}

interface WorkerIndexLookupResult {
  map: Map<string, string>;
  fromCache: boolean;
  builtAt: number;
}

let cachedWorkerIndex: WorkerIndexCacheEntry | null = null;
const inFlightWorkerIndex = new Map<string, Promise<WorkerIndexLookupResult>>();

function clearWorkerIndexCache(root: string): void {
  if (cachedWorkerIndex?.root === root) {
    cachedWorkerIndex = null;
  }
}

async function getWorkerToCoordinatorMap(
  brainRoot?: string,
  forceRefresh = false,
): Promise<WorkerIndexLookupResult> {
  const root = resolveAntigravityBrainRoot(brainRoot);
  let rootMtimeMs: number;
  try {
    const stat = await fs.stat(root);
    rootMtimeMs = stat.mtimeMs;
  } catch {
    clearWorkerIndexCache(root);
    return { map: new Map<string, string>(), fromCache: false, builtAt: Date.now() };
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedWorkerIndex &&
    cachedWorkerIndex.root === root &&
    cachedWorkerIndex.rootMtimeMs === rootMtimeMs &&
    cachedWorkerIndex.expiresAt > now
  ) {
    return { map: cachedWorkerIndex.map, fromCache: true, builtAt: cachedWorkerIndex.builtAt };
  }

  if (forceRefresh) {
    clearWorkerIndexCache(root);
  }

  const existing = inFlightWorkerIndex.get(root);
  if (existing) return existing;

  const refreshPromise = (async (): Promise<WorkerIndexLookupResult> => {
    const map = new Map<string, string>();
    const startedAt = Date.now();
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      const uuidDirs = entries.filter((e) => e.isDirectory() && UUID_RE.test(e.name)).map((e) => e.name.toLowerCase());
      await mapWithConcurrency(uuidDirs, SWARM_SCAN_CONCURRENCY, async (dirId) => {
        const swarmDir = path.join(root, dirId, '.system_generated', 'swarm');
        const membersDoc = await readJsonSafe<Record<string, unknown>>(path.join(swarmDir, 'members.json'));
        if (!membersDoc || typeof membersDoc.members !== 'object' || membersDoc.members === null) return;
        try {
          await fs.access(path.join(swarmDir, 'swarm.json'));
        } catch {
          return;
        }
        for (const info of Object.values(membersDoc.members as Record<string, Record<string, unknown>>)) {
          const cid = normalizeAntigravityUuid(typeof info?.conversation_id === 'string' ? info.conversation_id : '');
          if (cid) map.set(cid, dirId);
        }
      });
      const builtAt = Date.now();
      cachedWorkerIndex = { root, rootMtimeMs, builtAt, expiresAt: builtAt + WORKER_INDEX_TTL_MS, map };
      return { map, fromCache: false, builtAt };
    } catch {
      clearWorkerIndexCache(root);
      return { map, fromCache: false, builtAt: startedAt };
    }
  })().finally(() => {
    if (inFlightWorkerIndex.get(root) === refreshPromise) {
      inFlightWorkerIndex.delete(root);
    }
  });

  inFlightWorkerIndex.set(root, refreshPromise);
  return refreshPromise;
}

async function resolveWorkerSwarm(
  cleanId: string,
  root: string,
  workerMap: Map<string, string>,
): Promise<AntigravitySwarmSnapshot | null> {
  const coordId = workerMap.get(cleanId);
  if (!coordId) return null;
  const parent = await readAntigravitySwarmByCoordinatorDir(coordId, root);
  if (!parent) return null;
  const selfMember = parent.members.find((m) => normalizeAntigravityUuid(m.conversationId) === cleanId);
  if (!selfMember) return null;
  return {
    ...parent,
    isCurrentWorker: true,
    currentMemberName: selfMember.name,
  };
}

export async function findAntigravitySwarmForConversation(
  conversationId: string,
  brainRoot?: string,
): Promise<AntigravitySwarmSnapshot | null> {
  const cleanId = normalizeAntigravityUuid(conversationId);
  if (!cleanId) return null;

  const root = resolveAntigravityBrainRoot(brainRoot);
  const direct = await readAntigravitySwarmByCoordinatorDir(cleanId, root);
  if (direct) {
    const selfMember = direct.members.find((m) => normalizeAntigravityUuid(m.conversationId) === cleanId);
    return {
      ...direct,
      isCurrentWorker: selfMember?.role === 'worker',
      currentMemberName: selfMember?.name ?? 'coordinator',
    };
  }

  const indexResult = await getWorkerToCoordinatorMap(root);
  if (indexResult.map.has(cleanId)) {
    const resolved = await resolveWorkerSwarm(cleanId, root, indexResult.map);
    if (resolved) return resolved;
    clearWorkerIndexCache(root);
    if (!indexResult.fromCache) return null;
    const refreshed = await getWorkerToCoordinatorMap(root, true);
    return resolveWorkerSwarm(cleanId, root, refreshed.map);
  }

  if (indexResult.fromCache && Date.now() - indexResult.builtAt >= WORKER_INDEX_MISS_REFRESH_MS) {
    const refreshed = await getWorkerToCoordinatorMap(root, true);
    return resolveWorkerSwarm(cleanId, root, refreshed.map);
  }

  return null;
}

export async function listAntigravitySwarms(brainRoot?: string): Promise<AntigravitySwarmSummary[]> {
  const root = resolveAntigravityBrainRoot(brainRoot);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const uuidDirs = entries.filter((e) => e.isDirectory() && UUID_RE.test(e.name)).map((e) => e.name.toLowerCase());
  const results = await mapWithConcurrency(uuidDirs, SWARM_SCAN_CONCURRENCY, (id) =>
    readAntigravitySwarmSummaryByCoordinatorDir(id, root),
  );
  const summaries = results.filter((item): item is AntigravitySwarmSummary => item !== null);
  summaries.sort((a, b) => Date.parse(b.createdAt || '0') - Date.parse(a.createdAt || '0'));
  return summaries;
}
