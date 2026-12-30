import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { deriveBranchPreview } from '@osmat/protocol';
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { splitThinkingContent } from '../lib/agenthubRemoteFold';
import { normalizeReadableWorkspacePath } from '../lib/agenthubWorkspaceFormat';
import { firstPromptTitle } from '../lib/codexTranscript';
import type { Conversation } from '../lib/conversationList';
import { readRemoteTurnStart } from '../lib/liveTurnProgress';
import { currentHistory } from '../lib/searchSyncedMessages';
import { runningActivity, type TurnActivity } from '../lib/turnActivity';
import type { SidebarAgentHubSlice, SidebarProductSlice } from '../state/sidebarStoreSlice';
import { getActiveCssZoom, OSMAT_WINDOW_ZOOM_EVENT } from '../utils/desktopZoom';
import type { HoverTooltipSurfaceProps } from './HoverTooltip';
import { IconBranch, IconFolder, IconMonitor } from './Icons';
import { turnActivityLabel } from './TurnProgressIndicator';

export type ReadSessionPreview = () => {
  local?: ReturnType<NonNullable<SidebarProductSlice['getPreviewContext']>>;
  localRunnerId?: string;
  active?: ReturnType<NonNullable<SidebarAgentHubSlice['getActiveRemoteExportContext']>>;
};

function pathKey(path?: string) {
  const clean = normalizeReadableWorkspacePath(path);
  return /^[A-Za-z]:\//.test(clean) ? clean.toLowerCase() : clean;
}

function relativeTime(timestamp: number, now: number, isEn: boolean) {
  const minutes = Math.floor((now - timestamp) / 60_000);
  if (minutes < 1) return isEn ? 'Just now' : '刚刚';
  const format = new Intl.RelativeTimeFormat(isEn ? 'en' : 'zh', { style: 'short' });
  if (minutes < 60) return format.format(-minutes, 'minute');
  if (minutes < 1440) return format.format(-Math.floor(minutes / 60), 'hour');
  return format.format(-Math.floor(minutes / 1440), 'day');
}

function elapsedLabel(start: number | undefined, now: number, isEn: boolean) {
  if (!start || start <= 0 || start > now) return;
  const seconds = Math.floor((now - start) / 1000);
  const minutes = Math.floor(seconds / 60);
  return `${minutes ? `${minutes}${isEn ? 'm' : '分'} ` : ''}${seconds % 60}${isEn ? 's' : '秒'}`;
}

function previewDetails(item: Conversation, { local, active }: ReturnType<ReadSessionPreview>, running: boolean): {
  snippet?: string;
  step?: string;
  activity?: TurnActivity;
  startedAt?: number;
} {
  if (item.kind === 'local') {
    const session = item.session;
    if (!running) {
      const snippet = session.entries.length
        ? deriveBranchPreview(session.entries, session.activeLeafId)
        : 'lastPreview' in session && typeof session.lastPreview === 'string' ? session.lastPreview : '';
      return { snippet };
    }
    const run = local?.streamingRun?.sessionId === session.sessionId ? local.streamingRun : null;
    return {
      step: run?.todos.find(todo => todo.status === 'in_progress')?.title,
      startedAt: run?.startedAtMs,
      activity: runningActivity(run?.activeTools),
    };
  }
  const session = item.boundSession;
  if (!session) return {};
  const selected = active?.activeTarget?.runnerId === session.runnerId && active.activeTarget.hubSessionId === session.hubSessionId;
  const prepared = selected ? undefined : currentHistory(session)?.prepared;
  const turn = session.currentTurnId ?? null;
  const transcript = !running || prepared?.turn === turn ? prepared?.transcript : undefined;
  const items = selected ? active.activeItems : transcript?.items;
  if (!running) {
    const message = items?.findLast(entry => entry.kind === 'assistant' || entry.kind === 'user');
    return { snippet: message?.kind === 'user' ? firstPromptTitle(message.text) : message?.text };
  }
  const steps = selected ? active.activePlanSteps : transcript?.planSteps;
  const timestamp = turn ? items?.findLast(entry => entry.kind === 'user' && entry.turnId === turn)?.timestamp : undefined;
  return {
    step: steps?.find(step => step.status === 'in_progress')?.step,
    activity: runningActivity(items, turn),
    startedAt: (typeof timestamp === 'string' ? Date.parse(timestamp) : timestamp)
      || readRemoteTurnStart(`ah:${session.runnerId}::${session.hubSessionId}`, turn),
  };
}

function WatchingEye() {
  return (
    <svg className="session-preview-eye" width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1.5 10Q5 4 10 4T18.5 10Q15 16 10 16T1.5 10Z" />
      <circle cx="10" cy="10" r="2.7" />
    </svg>
  );
}

interface PreviewProps {
  item: Conversation;
  read: ReadSessionPreview;
  running: boolean;
  activity?: TurnActivity;
  reconnecting: boolean;
  isEn: boolean;
}

export function SessionPreviewContent({ item, read, running, activity, reconnecting, isEn }: PreviewProps) {
  const [now, setNow] = useState(Date.now);
  const context = read();
  const status = item.kind === 'local' ? item.status : item.ownActivity?.status ?? item.status;
  const details = previewDetails(item, context, running);
  const elapsed = running && elapsedLabel(details.startedAt, now, isEn);
  const summary = splitThinkingContent(details.snippet || '', true).cleanText.replace(/\s+/g, ' ').trim().slice(0, 220);
  const sourcePath = item.kind === 'local' ? item.session.workspacePath : item.boundSession?.workspacePath ?? item.candidate?.workspacePath;
  const paths = [pathKey(sourcePath), pathKey(item.workspacePath)].filter(Boolean);
  const workspace = item.kind === 'local' || item.runnerId === context.localRunnerId
    ? context.local?.workspaces?.find(entry => entry.exists && paths.includes(pathKey(entry.path)))
    : undefined;
  const git = [workspace?.gitBranch, workspace?.gitLastCommitSubject].filter(Boolean).join(' · ');
  const notice = reconnecting ? (isEn ? 'Reconnecting' : '重连中')
    : !item.canOpen ? (isEn ? 'Active on PC (preview unavailable)' : '电脑端运行中（暂不支持预览）')
    : status.badgeKind === 'waiting' || status.badgeKind === 'reconnecting' ? status.badgeLabel : '';
  useEffect(() => {
    if (!running && (item.kind !== 'bound' || details.snippet)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, item.kind, details.snippet]);
  return (
    <>
      <div className="session-preview-head">
        <strong>{item.title}</strong>
        {item.lastActivityAtMs ? <time dateTime={new Date(item.lastActivityAtMs).toISOString()}>
          {relativeTime(item.lastActivityAtMs, now, isEn)}
        </time> : null}
      </div>
      {running ? (
        <div className="session-preview-line is-live">
          <WatchingEye />
          <span>{details.step || turnActivityLabel(activity ?? details.activity, isEn, status.badgeLabel)}</span>
          {elapsed && <span className="tabular">{elapsed}</span>}
        </div>
      ) : notice || (summary && summary !== item.title) ? (
        <div className="session-preview-summary">{notice || summary}</div>
      ) : null}
      <div className="session-preview-meta">
        {item.workspaceLeaf && <div className="session-preview-line"><IconFolder size={15} /><span>{item.workspaceLeaf}</span></div>}
        <div className="session-preview-line"><IconMonitor size={15} /><span>{item.runnerLabel} · {getAgentBrandMeta(item.agent).label}</span></div>
        {git && <div className="session-preview-line"><IconBranch size={15} /><span>{git}</span></div>}
      </div>
    </>
  );
}

export function SessionPreview({ id, anchor, tooltipProps, onDismiss, ...props }: PreviewProps & {
  id: string;
  anchor: RefObject<HTMLElement | null>;
  tooltipProps: HoverTooltipSurfaceProps;
  onDismiss: () => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const target = anchor.current;
    const panel = card.current;
    if (!target || !panel) return;
    const place = () => {
      const zoom = getActiveCssZoom();
      const row = target.getBoundingClientRect();
      const width = window.innerWidth / zoom;
      const height = window.innerHeight / zoom;
      const left = (target.closest('.remote-sidebar')?.getBoundingClientRect().right ?? row.right) / zoom + 4;
      panel.style.maxWidth = `${Math.max(0, width - left - 10)}px`;
      panel.style.maxHeight = `${height - 20}px`;
      panel.style.left = `${left}px`;
      panel.style.top = `${Math.max(10, Math.min(row.top / zoom, height - panel.offsetHeight - 10))}px`;
    };
    const dismissOutside = (event: Event) => {
      if (!panel.contains(event.target as Node)) onDismiss();
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    window.addEventListener('blur', onDismiss);
    window.addEventListener('resize', onDismiss);
    window.addEventListener(OSMAT_WINDOW_ZOOM_EVENT, onDismiss);
    document.addEventListener('scroll', dismissOutside, true);
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('blur', onDismiss);
      window.removeEventListener('resize', onDismiss);
      window.removeEventListener(OSMAT_WINDOW_ZOOM_EVENT, onDismiss);
      document.removeEventListener('scroll', dismissOutside, true);
      document.removeEventListener('pointerdown', dismissOutside, true);
    };
  }, [anchor, onDismiss]);
  return createPortal(
    <div ref={card} {...tooltipProps} id={id} className="session-preview"><SessionPreviewContent {...props} /></div>,
    document.body,
  );
}
