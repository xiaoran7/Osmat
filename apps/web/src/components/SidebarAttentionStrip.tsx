/**
 * Unified urgent attention strip for SidebarAgentHubPanel.
 * Surfaces both pending remote approvals and pending remote questions in deterministic order.
 * Author: Tanner
 */
import { memo } from 'react';
import type { RemoteRunnerInfo } from '../lib/agenthubRemoteFold';
import type { GlobalRemoteApproval, GlobalRemoteQuestion } from '../state/agentHubInterventions';
import { selectUrgentRemoteIntervention } from '../state/agentHubInterventionOrder';
import { IconShieldKey } from './Icons';

export interface SidebarAttentionStripProps {
  approvals?: ReadonlyArray<GlobalRemoteApproval>;
  questions?: ReadonlyArray<GlobalRemoteQuestion>;
  runners: ReadonlyArray<RemoteRunnerInfo>;
  isEn: boolean;
  onJump: (runnerId: string, hubSessionId: string) => void;
}

export const SidebarAttentionStrip = memo(function SidebarAttentionStrip({
  approvals,
  questions,
  runners,
  isEn,
  onJump,
}: SidebarAttentionStripProps) {
  const summary = selectUrgentRemoteIntervention(approvals, questions);
  if (!summary.top) return null;

  const { top, approvalCount, questionCount, totalCount } = summary;
  const runnerName =
    runners.find((r) => r.id === top.item.runnerId)?.deviceName || top.item.runnerId;

  const regionLabel =
    approvalCount > 0 && questionCount > 0
      ? (isEn ? 'Pending approvals and questions' : '待处理审批与提问')
      : top.kind === 'approval'
        ? (isEn ? 'Pending approval' : '待审批')
        : (isEn ? 'Pending question' : '待回复提问');

  const actionLabel =
    top.kind === 'approval'
      ? (isEn ? 'Review' : '去处理')
      : (isEn ? 'Answer' : '去回复');

  const desc =
    top.kind === 'approval'
      ? top.item.toolName || top.item.sessionTitle || runnerName
      : top.item.header || top.item.prompt || top.item.sessionTitle || runnerName;

  return (
    <div className="ah-sb-attention-strip" role="region" aria-label={regionLabel}>
      <div className="ah-sb-attention-top">
        <span className="ah-sb-attention-label">
          <IconShieldKey size={12} />
          {approvalCount > 0 && questionCount > 0 ? (
            <span>
              <span className="tabular">{totalCount}</span>
              {isEn ? ' pending (' : ' 项待处理（'}
              <span className="tabular">{approvalCount}</span>
              {isEn ? ' approval, ' : ' 审批 · '}
              <span className="tabular">{questionCount}</span>
              {isEn ? ' question)' : ' 提问）'}
            </span>
          ) : top.kind === 'approval' ? (
            <span>
              <span className="tabular">{approvalCount}</span>
              {isEn
                ? (approvalCount === 1 ? ' pending approval' : ' pending approvals')
                : ' 项待审批'}
            </span>
          ) : (
            <span>
              <span className="tabular">{questionCount}</span>
              {isEn
                ? (questionCount === 1 ? ' pending question' : ' pending questions')
                : ' 项待回复'}
            </span>
          )}
        </span>
        <button
          type="button"
          className="ah-sb-attention-jump"
          onClick={() => onJump(top.item.runnerId, top.item.hubSessionId)}
        >
          {actionLabel}
        </button>
      </div>
      <div className="ah-sb-attention-desc">{desc}</div>
    </div>
  );
});
