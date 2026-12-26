import { useEffect, useRef, useState } from 'react';
import type { RemotePendingApproval, RemoteSessionInfo } from '../lib/agenthubRemoteClient';
import { approvalAttemptKey } from '../state/agentHubFsm';
import type { AgentHubGlobalStore } from '../state/useAgentHubStore';
import { IconCheck, IconClose, IconShieldKey } from './Icons';
import { ScrollableCodeRegion } from './ScrollableCodeRegion';

type Choice = 'allow' | 'decline' | 'cancel';
type FeedbackStatus = 'submitting' | 'pending' | 'confirmed' | 'already_resolved' | 'failed';
type ApprovalDecision = RemotePendingApproval['decision'];
type Feedback = { choice: Choice; status: FeedbackStatus; baseDecision?: ApprovalDecision };

function isSameApprovalDecision(a: ApprovalDecision, b: ApprovalDecision): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.approved !== b.approved || a.status !== b.status) return false;
  return Boolean(a.clientCmdId && b.clientCmdId && a.clientCmdId === b.clientCmdId);
}

function resolveApprovalCardStatus(feedback: Feedback | null, decision: ApprovalDecision): FeedbackStatus | undefined {
  if (feedback?.status === 'pending' && decision && !isSameApprovalDecision(decision, feedback.baseDecision) && decision.status === 'failed') {
    return 'failed';
  }
  return feedback?.status ?? decision?.status;
}

export function AgentHubApprovalCard({ approval, session, agentHub, isEn, busy: externalBusy = false }: {
  approval: RemotePendingApproval;
  session: RemoteSessionInfo;
  agentHub: AgentHubGlobalStore;
  isEn: boolean;
  busy?: boolean;
}) {
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const submittingRef = useRef(false);
  const decision = approval.decision;
  const status = resolveApprovalCardStatus(feedback, decision);
  const supersededFailure = feedback?.status === 'pending' && status === 'failed';
  const choice = (supersededFailure ? undefined : feedback?.choice) ?? (decision?.approved ? 'allow' : 'decline');
  const attemptKey = approvalAttemptKey(session.runnerId, approval);
  const busy = externalBusy || status === 'submitting' || agentHub.cmdBusy ||
    agentHub.resolvingIds.has(attemptKey);
  const offline = !agentHub.browserOnline || !session.online;
  const stale = Boolean((session.currentTurnId && approval.turnId && session.currentTurnId !== approval.turnId) ||
    (approval.hostGeneration && session.hostGeneration && approval.hostGeneration !== session.hostGeneration));
  const cancel = approval.canDecline === false;
  const canCancelTurn = Boolean(session.controlConnected && session.executionState !== 'releasing_control');
  const cancelBlocked = cancel && !canCancelTurn;
  const risk = approval.riskLevel;
  const tool = approval.toolName === 'Bash' && session.agent === 'codex'
    ? (isEn ? 'Run command' : '运行命令') : approval.toolName;
  const preview = approval.commandPreview?.replaceAll('[local_path_redacted]', isEn ? '[local path hidden]' : '[本地路径已隐藏]');
  const riskText = risk && (isEn ? { high: 'High risk', medium: 'Medium risk', low: 'Low risk' }
    : { high: '高风险', medium: '中风险', low: '低风险' })[risk];
  const submit = async (next: Choice) => {
    if (busy || submittingRef.current || (next === 'cancel' && !canCancelTurn)) return;
    submittingRef.current = true;
    const baseDecision = approval.decision;
    setFeedback({ choice: next, status: 'submitting', baseDecision });
    try {
      const result = next === 'cancel'
        ? await agentHub.sendSessionCommand({ action: 'interrupt' }, '取消当前轮次') && 'pending'
        : await agentHub.resolveApproval(approval, next === 'allow', session.runnerId);
      setFeedback({ choice: next, status: result || 'failed', baseDecision });
    } catch {
      setFeedback({ choice: next, status: 'failed', baseDecision });
    } finally {
      submittingRef.current = false;
    }
  };

  useEffect(() => {
    if (supersededFailure) setFeedback(null);
  }, [supersededFailure]);

  const { refreshSnapshot, refreshActiveHistory } = agentHub;
  useEffect(() => {
    if (offline || status !== 'pending') return;
    const timer = setInterval(() => {
      void refreshSnapshot({ silent: true, forceHello: true });
      void refreshActiveHistory(false, { background: true });
    }, 3000);
    const deadline = setTimeout(() => setFeedback({ choice, status: 'failed' }), 15000);
    return () => { clearInterval(timer); clearTimeout(deadline); };
  }, [choice, offline, status, refreshSnapshot, refreshActiveHistory]);
  if (status === 'confirmed' || status === 'already_resolved' || stale) return null;

  const negative = cancel ? (isEn ? 'Cancel turn' : '取消本轮') : (isEn ? 'Decline' : '拒绝执行');
  const positive = isEn ? 'Allow once' : '允许一次';
  const action = choice === 'allow' ? positive : negative;
  return (
    <section
      className="ah-approval-card"
      tabIndex={-1}
      data-osmat-intervention="approval"
      data-intervention-key={attemptKey}
      aria-label={isEn ? 'Action approval' : '远端操作审批'}
      aria-busy={status === 'submitting'}
    >
      <div className="ah-approval-head">
        <span className="ah-approval-title">
          <IconShieldKey size={16} />
          <span>{isEn ? 'Approval needed' : '需要确认'}{tool ? ` · ${tool}` : ''}</span>
        </span>
        {riskText ? <span className={`pill ${risk === 'high' ? 'pill-danger' : 'pill-muted'}`}>{riskText}</span> : null}
      </div>
      <div className="approval-details">
        {approval.description ? <p className="ah-approval-desc">{approval.description}</p> : null}
        {approval.path && approval.path !== approval.commandPreview ? <code>{approval.path}</code> : null}
        {preview ? <ScrollableCodeRegion className="ah-code-pre mono" aria-label={isEn ? 'Command preview' : '命令预览'}>{preview}</ScrollableCodeRegion> : null}
        {approval.diff ? <details><summary>{isEn ? 'View changes' : '查看修改内容'}</summary><ScrollableCodeRegion className="ah-output-pre mono" aria-label={isEn ? 'Change diff preview' : '修改差异预览'}>{approval.diff}</ScrollableCodeRegion></details> : null}
      </div>
      {offline || status === 'pending' ? (
        <div className="ah-approval-actions">
          <span role="status" className={status === 'pending' && !offline ? 'osmat-text-shimmer is-inline' : ''}>
            {offline ? (isEn ? 'Waiting for connection' : '等待工作站重新连接')
              : (isEn ? 'Sending decision…' : '正在同步决定…')}
          </span>
        </div>
      ) : (
        <>
          {status === 'failed' ? <span role="alert" className="ah-opt-failed">
            {isEn ? `${action} was not confirmed. Try again.` : `${action}未获确认，可重试`}
          </span> : null}
          {cancelBlocked ? <p role="status" className="ah-approval-desc">
            {isEn ? 'Control required to cancel this turn' : '需接管会话后才能取消本轮'}
          </p> : null}
          <div className="ah-approval-actions">
            <button type="button" className="btn btn-subtle ah-touch-btn" disabled={busy || cancelBlocked}
              onClick={() => void submit(cancel ? 'cancel' : 'decline')}>
              <IconClose size={14} />
              {status === 'submitting' && choice !== 'allow' ? (isEn ? 'Submitting…' : '提交中…') : negative}
            </button>
            {approval.canApprove !== false ? (
              <button type="button" className="btn btn-primary ah-touch-btn" disabled={busy} onClick={() => void submit('allow')}>
                <IconCheck size={14} />
                {status === 'submitting' && choice === 'allow' ? (isEn ? 'Submitting…' : '提交中…') : positive}
              </button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}
