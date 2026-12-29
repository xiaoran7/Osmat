/**
 * Osmat v2.5.1 — Bare Inline Text Shimmer, Step Checklist & Background Tasks (`LiveTurnProgress.tsx`).
 * Reused & adapted from `xiaoran7/agenthub` v2.8.45 (`6cfe815`, MIT License) per `ui-design` Rule 15.
 * Author: Tanner
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/messages';
import { IconChevronRight, IconTerminal } from './Icons';
import { toolActivity } from '../lib/turnActivity';
import { TurnProgressIndicator } from './TurnProgressIndicator';
import '../styles/live-progress.css';
import {
  collectCurrentTurnTools,
  computeRealElapsedLabel,
  extractActiveTurnRunningBackgroundTasks,
  extractLivePlanSteps,
  formatCleanBgTaskTitle,
  formatCompactToolDetail,
  formatElapsedCompact,
  humanizeToolStatusLabel,
  isCommandPreview,
  looksLikeBackgroundTaskOutput,
  resolveLiveActivityLabel,
  shouldShowLowerLiveShimmer,
  type LiveToolSnapshot,
  type PlanStepEntry,
} from '../lib/liveTurnProgress';

const STATUS_SWITCH_DWELL_MS = 900;
const STATUS_GENERIC_HOLD_MS = 1400;
const GENERIC_STATUS_LABEL_RE =
  /^(?:Thinking|Working|正在思考|正在处理|正在思考与回复…|Thinking…|本机实时同步中…|Live syncing locally…)$/i;

export const TurnDuration = memo(function TurnDuration({ durationMs, isEn }: { durationMs: number; isEn: boolean }) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return null;
  const elapsed = durationMs < 1000 ? '<1s' : formatElapsedCompact(durationMs / 1000);
  return (
    <time className="turn-duration tabular" dateTime={`PT${durationMs / 1000}S`}>
      {isEn ? 'Worked for' : '用时'} {elapsed}
    </time>
  );
});

export function computeStatusLabelTransitionDelayMs(
  prevLabel: string,
  nextLabel: string,
  elapsedSinceLastSwitchMs: number,
): number {
  if (prevLabel === nextLabel) return 0;
  const isPrevGeneric = GENERIC_STATUS_LABEL_RE.test(prevLabel);
  const isNextGeneric = GENERIC_STATUS_LABEL_RE.test(nextLabel);
  // Specific -> Generic: always hold a fresh 1400ms grace window so brief inter-tool gaps
  // never flash "Thinking", while genuine prolonged thinking still transitions cleanly.
  if (!isPrevGeneric && isNextGeneric) return STATUS_GENERIC_HOLD_MS;
  // Generic -> Specific: surface concrete tool activity immediately.
  if (isPrevGeneric && !isNextGeneric) return 0;
  // Specific -> Specific: ensure minimum dwell readability for rapid tool bursts.
  return Math.max(0, STATUS_SWITCH_DWELL_MS - Math.max(0, elapsedSinceLastSwitchMs));
}

export function useRealElapsedLabel(startedAtMs: number | null | undefined, active: boolean): string | null {
  const hasRealStart = active && typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && startedAtMs > 0;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!hasRealStart) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasRealStart, startedAtMs]);
  if (!hasRealStart) return null;
  return computeRealElapsedLabel(startedAtMs, nowMs);
}

export function useStabilizedStatusLabel(rawLabel: string, active: boolean, turnKey: string): string {
  const [shown, setShown] = useState<string>(rawLabel);
  const shownRef = useRef<string>(rawLabel);
  const lastSwitchAtRef = useRef<number>(0);
  const lastTurnKeyRef = useRef<string>(turnKey);

  useEffect(() => {
    if (!active || lastTurnKeyRef.current !== turnKey) {
      lastTurnKeyRef.current = turnKey;
      shownRef.current = rawLabel;
      lastSwitchAtRef.current = 0;
      setShown(rawLabel);
      return;
    }
    if (rawLabel === shownRef.current) return;
    const now = Date.now();
    const waitMs = computeStatusLabelTransitionDelayMs(shownRef.current, rawLabel, now - lastSwitchAtRef.current);
    if (waitMs === 0) {
      shownRef.current = rawLabel;
      lastSwitchAtRef.current = now;
      setShown(rawLabel);
      return;
    }
    const timer = window.setTimeout(() => {
      shownRef.current = rawLabel;
      lastSwitchAtRef.current = Date.now();
      setShown(rawLabel);
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [active, rawLabel, turnKey]);

  return active && lastTurnKeyRef.current === turnKey ? shown : rawLabel;
}

function PlanStepIcon({ status }: { status: PlanStepEntry['status'] }) {
  if (status === 'completed') {
    return (
      <svg className="remote-plan-icon is-done" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.3" />
        <path d="M5.2 8.2L7.1 10.1L10.9 6.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === 'in_progress') {
    return (
      <span className="remote-plan-dots" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <svg className="remote-plan-icon is-failed" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M5 5L11 11M11 5L5 11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="remote-plan-icon is-pending" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

export interface LiveTurnProgressProps {
  items: ReadonlyArray<LiveToolSnapshot>;
  eventPlanSteps?: ReadonlyArray<PlanStepEntry>;
  activeTurnKey?: string | null;
  startedAtMs?: number | null;
  isTurnExecuting: boolean;
  awaitingPromptDelivery?: boolean;
  isolateEmptyTurn?: boolean;
  hasPendingInterventions?: boolean;
  isStreamingAssistant?: boolean;
  retryingText?: string | null;
  fallbackLabel?: string | null;
}

export const LiveTurnProgress = memo(function LiveTurnProgress({
  items,
  eventPlanSteps = [],
  activeTurnKey: _activeTurnKey = null,
  startedAtMs = null,
  isTurnExecuting,
  awaitingPromptDelivery = false,
  isolateEmptyTurn = false,
  hasPendingInterventions = false,
  isStreamingAssistant = false,
  retryingText = null,
  fallbackLabel = null,
}: LiveTurnProgressProps) {
  const { locale } = useI18n();
  const isEn = locale === 'en';
  const [tasksOpen, setTasksOpen] = useState(false);

  const turnScopeOpts = useMemo(
    () => (isolateEmptyTurn ? { isolateEmptyTurn: true } : undefined),
    [isolateEmptyTurn],
  );
  const inFlight = isTurnExecuting && !awaitingPromptDelivery;
  const effectiveExecuting = inFlight && !retryingText;
  const planSteps = useMemo(() => {
    const raw = extractLivePlanSteps(items, eventPlanSteps, effectiveExecuting, turnScopeOpts);
    if (effectiveExecuting) return raw;
    return raw.map((s) => (s.status === 'in_progress' ? { ...s, status: 'pending' as const } : s));
  }, [eventPlanSteps, effectiveExecuting, items, turnScopeOpts]);
  const runningTasks = useMemo(
    () => extractActiveTurnRunningBackgroundTasks(items, inFlight),
    [inFlight, items],
  );
  const currentTurnTools = useMemo(
    () => collectCurrentTurnTools(items, turnScopeOpts),
    [items, turnScopeOpts],
  );

  const hasRunningFg = useMemo(
    () =>
      currentTurnTools.some(
        (it) => it.status === 'running' && !it.background && !looksLikeBackgroundTaskOutput(it.output),
      ),
    [currentTurnTools],
  );
  const showShimmer = inFlight && !hasPendingInterventions;
  const resolvedLabel = useMemo(
    () => resolveLiveActivityLabel(items, null, turnScopeOpts),
    [items, turnScopeOpts],
  );
  const turnKeyNorm = _activeTurnKey ?? '';
  const currentCommand = currentTurnTools.findLast(item => item.status === 'running' && !item.background);
  const activity = currentCommand ? toolActivity(currentCommand) : isStreamingAssistant ? 'reply' : 'thinking';
  const command = currentCommand && formatCompactToolDetail(currentCommand);
  const localizedResolvedLabel = command && resolvedLabel.startsWith('Running ') && isCommandPreview(resolvedLabel.slice(8), command)
    ? (isEn ? 'Running command' : '正在执行命令') : humanizeToolStatusLabel(resolvedLabel, isEn);
  const rawStatusLabel = activity === 'python' ? (isEn ? 'Running Python' : '正在运行 Python')
    : !hasRunningFg && isStreamingAssistant
    ? (isEn ? 'Writing a reply' : '正在回复')
    : (resolvedLabel === 'Thinking' || resolvedLabel === 'Working') && fallbackLabel
      ? fallbackLabel : localizedResolvedLabel;
  const statusLabel = useStabilizedStatusLabel(rawStatusLabel, effectiveExecuting, turnKeyNorm);
  const elapsedLabel = useRealElapsedLabel(startedAtMs, effectiveExecuting && !hasPendingInterventions);
  const hasBg = runningTasks.length > 0;
  const lowerShimmerEnabled = !retryingText && shouldShowLowerLiveShimmer(hasBg);

  if (planSteps.length === 0 && runningTasks.length === 0 && !showShimmer) {
    return null;
  }

  const completedSteps = planSteps.filter((s) => s.status === 'completed').length;
  const tasks = runningTasks.map(task => ({
    id: task.id, title: formatCleanBgTaskTitle(task, isEn), detail: formatCompactToolDetail(task),
  }));
  const commandLabel = isEn ? 'Command' : '命令';
  const bgLabel = tasks.length !== 1
    ? (isEn ? `${tasks.length} background tasks running` : `${tasks.length} 个后台任务运行中`)
    : tasks[0]!.title === commandLabel ? (isEn ? 'Running command in background' : '正在后台执行命令')
      : `${isEn ? 'Background · ' : '后台 · '}${tasks[0]!.title}`;
  const bgHasExpandableDetails = tasks.length > 1 || Boolean(tasks[0]?.detail);
  // Mirror AgentHub RemoteLiveProgress: suppress duplicate lower shimmer when only background tasks are active.
  const showLowerRow = showShimmer && (!hasBg || Boolean(retryingText) || hasRunningFg);

  return (
    <div className="remote-live-progress">
      {planSteps.length > 0 ? (
        <div className="remote-plan-checklist" role="list" aria-label={isEn ? 'Execution steps' : '执行步骤'}>
          <div className="remote-plan-head">
            <span>{isEn ? 'Tasks' : '任务清单'}</span>
            <span className="remote-plan-count tabular">
              {completedSteps} / {planSteps.length}
            </span>
          </div>
          {planSteps.map((s, idx) => (
            <div key={`${idx}-${s.step}`} className={`remote-plan-row is-${s.status}`} role="listitem">
              <PlanStepIcon status={s.status} />
              <span className="remote-plan-title">{s.step}</span>
            </div>
          ))}
        </div>
      ) : null}

      {runningTasks.length > 0 ? (
        <div className="remote-bg-tasks-block">
          {bgHasExpandableDetails ? (
            <button
              type="button"
              className="remote-bg-tasks-trigger"
              aria-expanded={tasksOpen}
              onClick={() => setTasksOpen((v) => !v)}
            >
              <span className="remote-text-shimmer">{bgLabel}</span>
              <span className={`remote-bg-tasks-chevron${tasksOpen ? ' is-open' : ''}`} aria-hidden="true">
                <IconChevronRight size={14} />
              </span>
            </button>
          ) : (
            <div className="remote-live-action-inline">
              <span className="remote-text-shimmer">{bgLabel}</span>
            </div>
          )}
          {bgHasExpandableDetails && tasksOpen ? (
            <div className="remote-bg-tasks-list">
              {tasks.map(({ id, title, detail }) => (
                <div key={id} className="remote-bg-task-item">
                  <IconTerminal size={14} />
                  <div>
                    {tasks.length > 1 && (!detail || title !== commandLabel) &&
                      <span className="remote-bg-task-title">{title}</span>}
                    {detail && <code className="remote-bg-task-cmd" tabIndex={0}>{detail}</code>}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {showLowerRow ? (
        <div className="remote-turn-shimmer-row" role="status" aria-live="polite">
          <div className="remote-live-action-inline">
            <TurnProgressIndicator inline isEn={isEn} activity={!effectiveExecuting || hasPendingInterventions ? 'waiting' : activity} />
            <span className={lowerShimmerEnabled ? 'remote-text-shimmer' : 'remote-live-status-plain'}>
              {retryingText || statusLabel}
            </span>
            {elapsedLabel ? (
              <span className="remote-live-elapsed tabular" aria-label={isEn ? `Elapsed ${elapsedLabel}` : `已耗时 ${elapsedLabel}`}>
                {elapsedLabel}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
});
