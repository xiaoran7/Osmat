/**
 * Shared web approval review policy & risk badge metadata (`approvalReview.ts`).
 * Mirrors Android's `resolveApprovalApproveClick` so high-risk approvals require
 * an explicit two-step confirmation while low/medium/unspecified risks stay one-click.
 * Author: Tanner
 */

export type ApprovalApproveClickOutcome = 'enter_confirmation' | 'dispatch';
export type ApprovalRiskLevel = 'high' | 'medium' | 'low' | 'controlled';
export type ApprovalRiskBadgeTone = 'danger' | 'warn' | 'muted';

export interface ApprovalRiskBadgeMeta {
  level: ApprovalRiskLevel;
  label: string;
  tone: ApprovalRiskBadgeTone;
}

function normalizeRiskLevel(riskLevel?: string | null): string {
  return typeof riskLevel === 'string' ? riskLevel.trim().toLowerCase() : '';
}

export function isHighRiskApproval(riskLevel?: string | null): boolean {
  return normalizeRiskLevel(riskLevel) === 'high';
}

export function resolveApprovalApproveClick(
  riskLevel: string | null | undefined,
  confirmingHighRisk: boolean,
): ApprovalApproveClickOutcome {
  if (isHighRiskApproval(riskLevel) && !confirmingHighRisk) {
    return 'enter_confirmation';
  }
  return 'dispatch';
}

export function approvalRiskBadgeMeta(
  riskLevel?: string | null,
  isEn = false,
): ApprovalRiskBadgeMeta {
  switch (normalizeRiskLevel(riskLevel)) {
    case 'high':
      return { level: 'high', label: isEn ? 'High risk' : '高风险', tone: 'danger' };
    case 'medium':
      return { level: 'medium', label: isEn ? 'Medium risk' : '中风险', tone: 'warn' };
    case 'low':
      return { level: 'low', label: isEn ? 'Low risk' : '低风险', tone: 'muted' };
    default:
      return { level: 'controlled', label: isEn ? 'Controlled' : '受控操作', tone: 'muted' };
  }
}
