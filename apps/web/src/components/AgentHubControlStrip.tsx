import { useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import type { ControlProgress } from '../lib/codexTakeover';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { migrateSessionDraft } from '../utils/experienceContinuity';
import { triggerTactileFeedback } from '../utils/interactionPhysics';

export function useSessionControl(hub: AgentHubGlobalStore, session: RemoteSessionInfo, visible: boolean | undefined, isEn: boolean) {
  const request = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<ControlProgress | 'releaseQueued' | null>(null);
  const [notice, setNotice] = useState('');
  const [released, setReleased] = useState(false);
  const generation = hub.activeRunner?.hostGeneration || session.hostGeneration;

  // Snapshots may acknowledge control before the command receipt arrives.
  // Only leaving this session or losing its runner generation ends the wait.
  useEffect(() => {
    setProgress(null);
    setNotice('');
    setReleased(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [session.runnerId, session.hubSessionId, session.providerSessionId, generation, visible]);

  useEffect(() => {
    setNotice('');
    if (session.controlConnected || session.currentTurnId || session.desktopActive) setReleased(false);
  }, [session.controlConnected, session.currentTurnId, session.desktopActive]);

  const start = async (mode: 'acquire' | 'release') => {
    if (request.current || hub.cmdBusy) return;
    const current = new AbortController();
    request.current = current;
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(90_000)]);
    setNotice('');
    setReleased(false);
    setProgress(mode === 'acquire' ? 'checking' : 'releasing');
    triggerTactileFeedback('tick');
    try {
      const hubId = await hub.changeSessionControl(mode, signal, phase => {
        if (!signal.aborted) setProgress(mode === 'release' && phase === 'queued' ? 'releaseQueued' : phase);
      });
      if (!hubId || signal.aborted) return;
      triggerTactileFeedback('confirm');
      setReleased(mode === 'release');
      hub.pushToast?.(mode === 'acquire' ? (isEn ? 'Session control acquired' : '已接管会话')
        : (isEn ? 'Control released' : '已释放控制权'));
      if (hubId !== session.hubSessionId) {
        migrateSessionDraft(`ah:${session.runnerId}::${session.hubSessionId}`, `ah:${session.runnerId}::${hubId}`);
        hub.queue?.migrateAttachments?.(
          { runnerId: session.runnerId, hubSessionId: session.hubSessionId },
          { runnerId: session.runnerId, hubSessionId: hubId },
        );
        hub.selectRemoteSession(session.runnerId, hubId);
      }
    } catch (error) {
      if (request.current !== current) return;
      if (current.signal.aborted) {
        hub.pushToast?.(isEn ? 'Stopped waiting. Refreshing status.' : '已停止等待，正在同步会话状态');
        return;
      }
      triggerTactileFeedback('reject');
      setNotice(signal.aborted
        ? (isEn ? 'Timed out. Check control before retrying.' : '等待超时，请核对控制权后重试')
        : error instanceof Error ? error.message : (isEn ? 'Control request failed' : '控制权请求失败'));
    } finally {
      if (request.current === current) {
        request.current = null;
        setProgress(null);
      }
    }
  };

  const label = progress && ({
    checking: isEn ? 'Checking session' : '正在确认会话空闲',
    acquiring: isEn ? 'Requesting control' : '正在请求接管',
    queued: isEn ? 'Takeover queued' : '等待工作站确认接管',
    releaseQueued: isEn ? 'Release queued' : '等待工作站确认释放',
    waiting: isEn ? 'Close this chat in Codex to continue' : '请在 Codex 关闭这条对话，等待自动接管',
    releasing: isEn ? 'Requesting release' : '正在请求释放',
    settling: isEn ? 'Waiting for disconnect' : '等待工作站断开会话',
  })[progress];
  const writerStatus = progress === 'waiting'
    ? (isEn ? 'Close this chat in Codex. Osmat will retry control every 5 seconds.' : '请在 Codex 关闭这条对话。每 5 秒自动重试接管。')
    : label || (released && !session.controlConnected ? (isEn ? 'Control released. Message unsent.' : '已释放控制权，这条消息尚未发送。') : '');
  return {
    start, stop: () => request.current?.abort(), pending: !!progress, notice, label, writerStatus, released,
    stopLabel: isEn ? 'Stop waiting' : '停止等待',
    takeoverLabel: isEn ? 'Take over' : '接管空闲会话',
  };
}

function ControlElapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="ah-control-elapsed" aria-hidden="true">{seconds}s</span>;
}

interface ControlStripProps {
  control: ReturnType<typeof useSessionControl>;
  canRelease: boolean;
  canAcquire: boolean;
  busy: boolean;
  statusNote: string;
  workspace: string;
  isEn: boolean;
  connected: boolean;
  offline: boolean;
}

export function AgentHubControlStrip({
  control, canRelease, canAcquire, busy, statusNote, workspace, isEn, connected, offline,
}: ControlStripProps) {
  return (
    <div className="ah-context-strip is-unified">
      <div className="ah-context-strip-meta">
        {control.label ? (
          <>
            <LoaderCircle size={15} aria-hidden="true" className="ah-control-spinner" />
            <span role="status">{control.label}</span>
            <ControlElapsed />
          </>
        ) : control.notice ? (
          <span role="alert" className="ah-control-error">{control.notice}</span>
        ) : (
          <>
            <span className={`remote-status-dot ${connected ? 'online' : ''}`} />
            {canRelease && <strong>{isEn ? 'In control' : '已接管'}</strong>}
            {control.released && !canRelease && <strong>{isEn ? 'Released' : '已释放'}</strong>}
            <span className="ah-workspace-path" title={workspace}>{workspace}</span>
          </>
        )}
      </div>
      <div className="ah-context-strip-actions">
        {control.pending ? (
          <button type="button" className="btn btn-compact btn-subtle ah-strip-action-btn" onClick={control.stop}>
            {control.stopLabel}
          </button>
        ) : statusNote ? (
          <span className={`pill ${offline ? 'pill-danger' : 'pill-muted'}`}>{statusNote}</span>
        ) : canRelease || canAcquire ? (
          <button type="button" className="btn btn-compact btn-subtle ah-strip-action-btn" disabled={busy}
            onClick={() => void control.start(canRelease ? 'release' : 'acquire')}>
            {canRelease ? (isEn ? 'Release control' : '释放控制权') : control.takeoverLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}
