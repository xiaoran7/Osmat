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
  const rawMembers =
    membersDoc && typeof membersDoc.members === 'object' && membersDoc.members !== null
      ? (membersDoc.members as Record<string, Record<string, unknown>>)
      : {};

  const members: AntigravitySwarmMember[] = Object.entries(rawMembers).map(([name, info]) => {
    const roleRaw = String(info.role ?? '').toLowerCase();
    const killed = Boolean(info.killed);
    const phaseRaw = String(info.phase ?? (killed ? 'KILLED' : info.desired_state ?? 'IDLE')).toUpperCase();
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

  const activeCount = members.filter((m) => !m.killed && /RUN|WORK|WAIT|ACTIVE/i.test(m.phase)).length;
  const goalObj =
    planDoc && typeof planDoc.goal === 'object' && planDoc.goal !== null
      ? (planDoc.goal as Record<string, unknown>)
      : null;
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
    title: typeof membersDoc?.title === 'string' && membersDoc.title.trim() ? membersDoc.title.trim() : (typeof goalObj?.title === 'string' ? goalObj.title : 'Antigravity Swarm'),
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

let cachedWorkerIndex: { root: string; expiresAt: number; map: Map<string, string> } | null = null;

async function getWorkerToCoordinatorMap(brainRoot?: string): Promise<Map<string, string>> {
  const root = resolveAntigravityBrainRoot(brainRoot);
  const now = Date.now();
  if (cachedWorkerIndex && cachedWorkerIndex.root === root && cachedWorkerIndex.expiresAt > now) {
    return cachedWorkerIndex.map;
  }
  const map = new Map<string, string>();
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const uuidDirs = entries.filter((e) => e.isDirectory() && UUID_RE.test(e.name)).map((e) => e.name.toLowerCase());
    await Promise.all(
      uuidDirs.map(async (dirId) => {
        const membersDoc = await readJsonSafe<Record<string, unknown>>(
          path.join(root, dirId, '.system_generated', 'swarm', 'members.json'),
        );
        if (!membersDoc || typeof membersDoc.members !== 'object' || membersDoc.members === null) return;
        for (const info of Object.values(membersDoc.members as Record<string, Record<string, unknown>>)) {
          const cid = normalizeAntigravityUuid(typeof info?.conversation_id === 'string' ? info.conversation_id : '');
          if (cid) map.set(cid, dirId);
        }
      }),
    );
  } catch {
    /* ignore missing brain directory */
  }
  cachedWorkerIndex = { root, expiresAt: now + 5_000, map };
  return map;
}

export async function findAntigravitySwarmForConversation(
  conversationId: string,
  brainRoot?: string,
): Promise<AntigravitySwarmSnapshot | null> {
  const cleanId = normalizeAntigravityUuid(conversationId);
  if (!cleanId) return null;

  const direct = await readAntigravitySwarmByCoordinatorDir(cleanId, brainRoot);
  if (direct) {
    const selfMember = direct.members.find((m) => normalizeAntigravityUuid(m.conversationId) === cleanId);
    return {
      ...direct,
      isCurrentWorker: selfMember?.role === 'worker',
      currentMemberName: selfMember?.name ?? 'coordinator',
    };
  }

  const workerMap = await getWorkerToCoordinatorMap(brainRoot);
  const coordId = workerMap.get(cleanId);
  if (!coordId) return null;
  const parent = await readAntigravitySwarmByCoordinatorDir(coordId, brainRoot);
  if (!parent) return null;
  const selfMember = parent.members.find((m) => normalizeAntigravityUuid(m.conversationId) === cleanId);
  return {
    ...parent,
    isCurrentWorker: true,
    currentMemberName: selfMember?.name,
  };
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
  const snapshots = await Promise.all(uuidDirs.map((id) => readAntigravitySwarmByCoordinatorDir(id, root)));
  const summaries: AntigravitySwarmSummary[] = [];
  for (const snap of snapshots) {
    if (!snap) continue;
    summaries.push({
      swarmId: snap.swarmId,
      coordinatorConversationId: snap.coordinatorConversationId,
      title: snap.title,
      goalTitle: snap.goalTitle,
      memberCount: snap.members.length,
      activeCount: snap.activeCount,
      createdAt: snap.createdAt,
    });
  }
  summaries.sort((a, b) => Date.parse(b.createdAt || '0') - Date.parse(a.createdAt || '0'));
  return summaries;
}
