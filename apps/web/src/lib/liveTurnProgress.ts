/**
 * Osmat — Live Action Text Shimmer, Plan Checklist & Background Task Parsers (`liveTurnProgress.ts`).
 * Consumes `@xiaoran7/agenthub-remote-core` as the single source of truth so AgentHub fixes
 * (background-task pairing, turn-scope isolation, single-row shimmer policy) stay permanently in sync.
 * Author: Tanner
 */
import {
  looksLikeBackgroundTaskOutput,
  normalizePlanStepStatus,
  type PlanStepEntry,
  type PlanStepStatus,
} from '@xiaoran7/agenthub-remote-core/fold';
import {
  collectCurrentTurnToolsFromItems,
  extractLivePlanStepsFromItems,
  extractRunningBackgroundTasksFromItems,
  formatElapsedCompact,
  formatWebToolActionPhrase,
  isWebAwaitingPromptDelivery,
  parsePlanStepsFromTool as parseCorePlanStepsFromTool,
  resolveLiveActivityLabelFromItems,
  shouldShowLowerLiveShimmer,
  type FlatLiveToolSnapshot,
} from '@xiaoran7/agenthub-remote-core/live-progress';

export {
  formatElapsedCompact,
  isWebAwaitingPromptDelivery,
  looksLikeBackgroundTaskOutput,
  normalizePlanStepStatus,
  shouldShowLowerLiveShimmer,
  type PlanStepEntry,
  type PlanStepStatus,
};

export type LiveToolSnapshot = FlatLiveToolSnapshot;

export function formatToolActionPhrase(item: LiveToolSnapshot): string | null {
  if (item.kind && item.kind !== 'tool') return null;
  return formatWebToolActionPhrase({
    id: item.id,
    kind: 'tool',
    text: item.text ?? '',
    title: item.title,
    command: item.command,
    output: item.output,
    description: item.description,
    status: item.status === 'blocked' ? 'running' : item.status,
    background: item.background,
  });
}

/**
 * Formats a tool's secondary command/argument line for live progress drawers:
 * extracts concise shell command / unredacted file path + line range from JSON tool payloads,
 * and suppresses raw JSON parameter blobs (`[local_path_redacted]`, `focus`, etc.).
 */
export function formatCompactToolDetail(item: LiveToolSnapshot): string | null {
  const raw = (item.command ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const cmd =
        typeof parsed.CommandLine === 'string' ? parsed.CommandLine.trim()
          : typeof parsed.command === 'string' ? parsed.command.trim()
            : typeof parsed.cmd === 'string' ? parsed.cmd.trim()
              : '';
      if (cmd) return cmd.includes('[local_path_redacted]') ? null : cmd;
      const query =
        typeof parsed.query === 'string' ? parsed.query.trim()
          : typeof parsed.pattern === 'string' ? parsed.pattern.trim()
            : '';
      if (query) return query.length > 120 ? `${query.slice(0, 120)}…` : query;
      const rawPath =
        typeof parsed.Path === 'string' ? parsed.Path.trim()
          : typeof parsed.path === 'string' ? parsed.path.trim()
            : typeof parsed.file_path === 'string' ? parsed.file_path.trim()
              : '';
      if (rawPath && !rawPath.includes('[local_path_redacted]')) {
        const start = typeof parsed.StartLine === 'number' ? parsed.StartLine : null;
        const end = typeof parsed.EndLine === 'number' ? parsed.EndLine : null;
        const range = start && end ? ` (L${start}-${end})` : start ? ` (L${start}+)` : '';
        return `${rawPath}${range}`;
      }
      return null;
    } catch {
      return null;
    }
  }
  if (raw.includes('[local_path_redacted]')) return null;
  return raw;
}

export function parsePlanStepsFromTool(item: LiveToolSnapshot): PlanStepEntry[] {
  if (item.kind && item.kind !== 'tool') return [];
  return parseCorePlanStepsFromTool({
    id: item.id,
    kind: 'tool',
    text: item.text ?? '',
    title: item.title,
    command: item.command,
    output: item.output,
    description: item.description,
    status: item.status === 'blocked' ? 'running' : item.status,
    background: item.background,
  });
}

export const collectCurrentTurnTools = collectCurrentTurnToolsFromItems;
export const extractLivePlanSteps = extractLivePlanStepsFromItems;
export const extractRunningBackgroundTasks = extractRunningBackgroundTasksFromItems;
export const resolveLiveActivityLabel = resolveLiveActivityLabelFromItems;

/**
 * Only surfaces genuinely running background tasks from the CURRENT active turn
 * while the session is actively executing — idle/historical sessions never resurrect
 * old background Bash/command entries with fake ticking timers.
 */
export function extractActiveTurnRunningBackgroundTasks(
  items: ReadonlyArray<LiveToolSnapshot>,
  isTurnExecuting: boolean,
): LiveToolSnapshot[] {
  if (!isTurnExecuting || items.length === 0) return [];
  let lastUserIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.kind === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const activeSlice = lastUserIdx >= 0 ? items.slice(lastUserIdx + 1) : items;
  if (activeSlice.length === 0) return [];
  const rawTasks = extractRunningBackgroundTasksFromItems(activeSlice);
  if (rawTasks.length === 0) return [];
  // Drop a background tool if a completed substantive assistant message already followed it with no newer running tool
  const indexById = new Map<string, number>();
  activeSlice.forEach((it, idx) => indexById.set(it.id, idx));
  return rawTasks.filter((task) => {
    const idx = indexById.get(task.id);
    if (idx === undefined) return false;
    const after = activeSlice.slice(idx + 1);
    const hasFinalReplyAfter = after.some(
      (it) => it.kind === 'assistant' && Boolean((it.text ?? '').trim()) && it.status !== 'running',
    );
    const hasNewerRunningTool = after.some((it) => it.kind === 'tool' && it.status === 'running');
    return !hasFinalReplyAfter || hasNewerRunningTool;
  });
}

export function formatCleanBgTaskTitle(task: LiveToolSnapshot, isEn: boolean): string {
  const raw =
    (task.description && task.description.trim()) ||
    formatToolActionPhrase(task) ||
    (task.title && task.title.trim()) ||
    '';
  const cleaned = raw
    .replace(/^(?:run_command|command_status|bash|shell|exec|terminal)\s*:\s*/i, '')
    .replace(/^running\s+/i, '')
    .trim();
  const detail = formatCompactToolDetail(task);
  if (detail && isCommandPreview(cleaned, detail)) return isEn ? 'Command' : '命令';
  if (cleaned && !cleaned.includes('[local_path_redacted]')) return cleaned;
  return isEn ? 'Background task' : '后台任务';
}

export function isCommandPreview(title: string, command: string): boolean {
  const compact = title.trim().replace(/\s+/g, ' ').toLowerCase();
  const prefix = compact.replace(/(?:…|\.\.\.)$/, '').trimEnd();
  const firstLine = command.trimStart().split(/\r?\n/, 1)[0]!.trim().replace(/\s+/g, ' ').toLowerCase();
  return Boolean(prefix) && (firstLine === prefix || (prefix !== compact && firstLine.startsWith(prefix)));
}

const FRIENDLY_TOOL_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  phone_screen_observe: { zh: '正在观察手机屏幕', en: 'Inspecting phone screen' },
  phone_act: { zh: '正在操作手机界面', en: 'Interacting with screen' },
  phone_launch_app: { zh: '正在打开应用', en: 'Opening app' },
  phone_assist_read: { zh: '正在读取页面内容', en: 'Reading screen text' },
  android_notifications_read: { zh: '正在查看手机通知', en: 'Checking notifications' },
  media_control: { zh: '正在控制媒体播放', en: 'Controlling media' },
  termux_exec: { zh: '正在运行终端命令', en: 'Running terminal command' },
  bash: { zh: '正在运行命令', en: 'Running command' },
  run_command: { zh: '正在执行命令', en: 'Running command' },
  exec_command: { zh: '正在执行命令', en: 'Running command' },
  command: { zh: '正在执行命令', en: 'Running command' },
  node_repl: { zh: '正在运行 JavaScript', en: 'Running JavaScript' },
  web_search: { zh: '正在检索网页信息', en: 'Searching the web' },
  web_fetch: { zh: '正在读取网页内容', en: 'Reading web page' },
  read_file: { zh: '正在读取文件', en: 'Reading file' },
  write_file: { zh: '正在写入文件', en: 'Writing file' },
  edit_file: { zh: '正在编辑文件', en: 'Editing file' },
  grep_search: { zh: '正在搜索代码', en: 'Searching code' },
  dovet_deliver: { zh: '正在通过 Dovet 传输', en: 'Delivering via Dovet' },
  memory_manage: { zh: '正在更新记忆', en: 'Updating memory' },
  skill_manage: { zh: '正在管理技能', en: 'Managing skills' },
  todo_write: { zh: '正在更新任务清单', en: 'Updating checklist' },
};

export function overlayToolLabel(title: string | undefined, isEn: boolean): string {
  const name = title?.split(/[:·]/, 1)[0]?.trim().toLowerCase() ?? '';
  const known = FRIENDLY_TOOL_LABELS[name === '命令执行' ? 'run_command' : name === '文件修改' ? 'edit_file' : name];
  return isEn ? known?.en ?? 'Using a tool' : known?.zh ?? '正在使用工具';
}

/**
 * Turns raw tool names or `Running <snake_case>` strings into concise, human-friendly status labels
 * while keeping already-formatted phrases intact.
 */
export function humanizeToolStatusLabel(rawLabel: string, isEn: boolean): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return isEn ? 'Thinking' : '正在思考';
  if (!isEn && trimmed === 'Thinking') return '正在思考';
  if (!isEn && trimmed === 'Working') return '正在处理';
  const direct = FRIENDLY_TOOL_LABELS[trimmed.toLowerCase()];
  if (direct) return isEn ? direct.en : direct.zh;
  const runMatch = /^(?:running|calling|using|executing|正在调用|正在执行)\s+([a-z0-9_.-]+)(?:[\s·—:-].*)?$/i.exec(trimmed);
  if (runMatch) {
    const mapped = FRIENDLY_TOOL_LABELS[runMatch[1]!.toLowerCase()];
    if (mapped) return isEn ? mapped.en : mapped.zh;
  }
  return trimmed;
}

export const REMOTE_TURN_IDLE_FLICKER_GRACE_MS = 5_000;
export const REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS = 1_500;
export const MAX_REMOTE_TURN_ANCHORS = 256;

interface RemoteTurnAnchorEntry {
  turnKey: string;
  startedAtMs: number;
  wasRunning: boolean;
  wasWaiting: boolean;
  idleSinceMs: number | null;
  lastIdleActivityMs: number | null;
  lastObservedActivityMs: number | null;
  observationInterrupted: boolean;
}

const REMOTE_TURN_ANCHORS = new Map<string, RemoteTurnAnchorEntry>();

export function readRemoteTurnStart(scopeKey: string, turnId?: string | null): number | undefined {
  const anchor = REMOTE_TURN_ANCHORS.get(scopeKey);
  if (anchor?.wasRunning && (!turnId || anchor.turnKey === turnId)) return anchor.startedAtMs;
}

function normalizeActivityMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function setRemoteTurnAnchor(
  scopeKey: string,
  entry: Omit<RemoteTurnAnchorEntry, 'lastObservedActivityMs' | 'observationInterrupted'>,
  activityMs: number | null,
): void {
  const prevObserved = REMOTE_TURN_ANCHORS.get(scopeKey)?.lastObservedActivityMs ?? null;
  const lastObservedActivityMs =
    activityMs !== null
      ? prevObserved !== null
        ? Math.max(prevObserved, activityMs)
        : activityMs
      : prevObserved;
  if (REMOTE_TURN_ANCHORS.has(scopeKey)) {
    REMOTE_TURN_ANCHORS.delete(scopeKey);
  } else if (REMOTE_TURN_ANCHORS.size >= MAX_REMOTE_TURN_ANCHORS) {
    const oldestKey = REMOTE_TURN_ANCHORS.keys().next().value;
    if (oldestKey !== undefined) REMOTE_TURN_ANCHORS.delete(oldestKey);
  }
  REMOTE_TURN_ANCHORS.set(scopeKey, { ...entry, lastObservedActivityMs, observationInterrupted: false });
}

export function setRemoteTurnAnchorObserved(scopeKey: string, observed: boolean): void {
  if (!scopeKey) return;
  const prev = REMOTE_TURN_ANCHORS.get(scopeKey);
  if (!prev) return;
  prev.observationInterrupted = !observed;
}

export function resetRemoteTurnStartAnchorsForTest(): void {
  REMOTE_TURN_ANCHORS.clear();
}

export function getRemoteTurnAnchorCountForTest(): number {
  return REMOTE_TURN_ANCHORS.size;
}

/**
 * Shared monotonic start-time anchor for remote AgentHub turns across Header, Stage, and Android overlay.
 * - Never resets back to `0s` when `lastActivityAtMs` updates mid-turn (including continuous runs with empty `turnKey`
 *   or delayed `turnKey` hydration).
 * - Immediately returns `null` when `isRunning` is `false` so genuine completions converge with zero delay.
 * - Preserves `startedAtMs` across approval/input waiting pauses (`options.isWaiting`) regardless of pause duration,
 *   and across brief idle flickers (5s for matching `turnKey`, 1.5s when `prev.turnKey` is empty).
 * - On an `idle -> running` revisit, honors recent `fallbackLastActivityMs` (`< 1h`) when it is strictly newer than
 *   the last recorded same-host `lastIdleActivityMs`, or when no running baseline exists yet (`startedAtMs === 0` and
 *   `lastIdleActivityMs === null`); otherwise anchors cleanly to `nowMs`.
 * - On a direct `running`/`waiting -> running` turn switch (including empty-key reuse rejected after an observation
 *   interruption with an `activityMs` jump past `REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS`), honors recent
 *   `fallbackLastActivityMs` (`< 1h`) when it is strictly newer than the monotonic `lastObservedActivityMs` watermark;
 *   otherwise anchors cleanly to `nowMs`.
 * - On first observation of an ALREADY-running session, honors recent `fallbackLastActivityMs` (`< 1h`) so resumed progress stays truthful.
 */
export function resolveAnchoredRemoteTurnStart(
  scopeKey: string,
  turnKey: string,
  isRunning: boolean,
  fallbackLastActivityMs: number | null | undefined,
  nowMs = Date.now(),
  options?: { isWaiting?: boolean },
): number | null {
  if (!scopeKey) return null;
  const prev = REMOTE_TURN_ANCHORS.get(scopeKey);
  const isWaiting = Boolean(options?.isWaiting);
  const activityMs = normalizeActivityMs(fallbackLastActivityMs);
  const hasRecentActivity =
    activityMs !== null &&
    nowMs - activityMs >= 0 &&
    nowMs - activityMs < 3_600_000;

  if (!isRunning) {
    if (isWaiting) {
      if (prev && (prev.wasRunning || prev.wasWaiting) && prev.startedAtMs > 0) {
        setRemoteTurnAnchor(scopeKey, {
          turnKey: prev.turnKey || turnKey,
          startedAtMs: prev.startedAtMs,
          wasRunning: false,
          wasWaiting: true,
          idleSinceMs: null,
          lastIdleActivityMs: prev.lastIdleActivityMs,
        }, activityMs);
      } else {
        const seededStartMs =
          hasRecentActivity &&
          activityMs !== null &&
          (!prev || (prev.lastIdleActivityMs !== null && activityMs > prev.lastIdleActivityMs))
            ? activityMs
            : 0;
        setRemoteTurnAnchor(scopeKey, {
          turnKey,
          startedAtMs: seededStartMs,
          wasRunning: false,
          wasWaiting: true,
          idleSinceMs: null,
          lastIdleActivityMs: prev?.lastIdleActivityMs ?? null,
        }, activityMs);
      }
      return null;
    }
    if (prev && (prev.wasRunning || prev.wasWaiting) && prev.startedAtMs > 0) {
      setRemoteTurnAnchor(scopeKey, {
        turnKey: prev.turnKey || turnKey,
        startedAtMs: prev.startedAtMs,
        wasRunning: false,
        wasWaiting: false,
        idleSinceMs: nowMs,
        lastIdleActivityMs: activityMs,
      }, activityMs);
    } else if (prev && !prev.wasRunning && !prev.wasWaiting && prev.startedAtMs > 0 && prev.idleSinceMs !== null) {
      setRemoteTurnAnchor(scopeKey, {
        ...prev,
        lastIdleActivityMs: activityMs ?? prev.lastIdleActivityMs,
      }, activityMs);
    } else {
      setRemoteTurnAnchor(scopeKey, {
        turnKey,
        startedAtMs: 0,
        wasRunning: false,
        wasWaiting: false,
        idleSinceMs: nowMs,
        lastIdleActivityMs: activityMs ?? prev?.lastIdleActivityMs ?? null,
      }, activityMs);
    }
    return null;
  }

  const sameConcreteTurnKey = Boolean(prev?.turnKey && turnKey && prev.turnKey === turnKey);
  const hasInterruptedEmptyKeyActivityJump =
    Boolean(prev?.observationInterrupted) &&
    !sameConcreteTurnKey &&
    prev?.lastObservedActivityMs !== null &&
    prev?.lastObservedActivityMs !== undefined &&
    activityMs !== null &&
    activityMs - prev.lastObservedActivityMs > REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS;

  if (
    prev &&
    prev.wasRunning &&
    prev.startedAtMs > 0 &&
    (sameConcreteTurnKey || ((!turnKey || !prev.turnKey) && !hasInterruptedEmptyKeyActivityJump))
  ) {
    const resolvedTurnKey = turnKey || prev.turnKey;
    setRemoteTurnAnchor(scopeKey, {
      turnKey: resolvedTurnKey,
      startedAtMs: prev.startedAtMs,
      wasRunning: true,
      wasWaiting: false,
      idleSinceMs: null,
      lastIdleActivityMs: null,
    }, activityMs);
    return prev.startedAtMs;
  }

  if (prev && prev.wasWaiting && prev.startedAtMs > 0 && (prev.turnKey === turnKey || !turnKey || !prev.turnKey)) {
    setRemoteTurnAnchor(scopeKey, {
      turnKey: turnKey || prev.turnKey,
      startedAtMs: prev.startedAtMs,
      wasRunning: true,
      wasWaiting: false,
      idleSinceMs: null,
      lastIdleActivityMs: null,
    }, activityMs);
    return prev.startedAtMs;
  }

  if (
    prev &&
    !prev.wasRunning &&
    !prev.wasWaiting &&
    prev.startedAtMs > 0 &&
    prev.idleSinceMs !== null &&
    nowMs >= prev.idleSinceMs
  ) {
    const idleGapMs = nowMs - prev.idleSinceMs;
    const sameTurnFlicker =
      Boolean(turnKey) &&
      prev.turnKey === turnKey &&
      idleGapMs <= REMOTE_TURN_IDLE_FLICKER_GRACE_MS;
    const emptyKeyFlicker =
      !prev.turnKey &&
      idleGapMs <= REMOTE_TURN_EMPTY_KEY_FLICKER_GRACE_MS;
    if (sameTurnFlicker || emptyKeyFlicker) {
      setRemoteTurnAnchor(scopeKey, {
        turnKey: turnKey || prev.turnKey,
        startedAtMs: prev.startedAtMs,
        wasRunning: true,
        wasWaiting: false,
        idleSinceMs: null,
        lastIdleActivityMs: null,
      }, activityMs);
      return prev.startedAtMs;
    }
  }

  const isFirstRunningWithoutBaseline =
    !prev ||
    (!prev.wasRunning && !prev.wasWaiting && prev.startedAtMs === 0 && prev.lastIdleActivityMs === null);
  const hasNewerActivitySinceIdle =
    Boolean(prev && !prev.wasRunning && !prev.wasWaiting) &&
    prev?.lastIdleActivityMs !== null &&
    prev?.lastIdleActivityMs !== undefined &&
    activityMs !== null &&
    activityMs > prev.lastIdleActivityMs;
  const hasNewerActivityOnTurnSwitch =
    Boolean(prev && (prev.wasRunning || prev.wasWaiting) && !sameConcreteTurnKey) &&
    prev?.lastObservedActivityMs !== null &&
    prev?.lastObservedActivityMs !== undefined &&
    activityMs !== null &&
    activityMs > prev.lastObservedActivityMs;
  const startedAtMs =
    hasRecentActivity &&
    activityMs !== null &&
    (isFirstRunningWithoutBaseline || hasNewerActivitySinceIdle || hasNewerActivityOnTurnSwitch)
      ? activityMs
      : nowMs;
  setRemoteTurnAnchor(scopeKey, {
    turnKey,
    startedAtMs,
    wasRunning: true,
    wasWaiting: false,
    idleSinceMs: null,
    lastIdleActivityMs: null,
  }, activityMs);
  return startedAtMs;
}

/**
 * Formats a real elapsed duration from `startedAtMs` (never fabricates a clock when `startedAtMs` is absent).
 */
export function computeRealElapsedLabel(startedAtMs: number | null | undefined, nowMs = Date.now()): string | null {
  if (typeof startedAtMs !== 'number' || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  const elapsedSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  return formatElapsedCompact(elapsedSec);
}
