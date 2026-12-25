/**
 * Pure formatting and sensitive metadata redaction helpers for Platform Audit Log
 * (`platformAuditFormat.ts`).
 * Author: Tanner
 */
import type { PlatformAuditEvent, PlatformAuditScope } from './platformGateway';

export const AUDIT_REDACTED_VALUE = '[redacted]';

const SENSITIVE_AUDIT_KEY_RE =
  /token|secret|password|authorization|cookie|credential|private[_-]?key|api[_-]?key/i;

export type PlatformAuditContextKind = 'actor' | 'workspace' | 'target';

export interface PlatformAuditContextItem {
  kind: PlatformAuditContextKind;
  label: string;
  value: string;
}

export interface PlatformAuditMetadataEntry {
  key: string;
  value: string;
  redacted: boolean;
}

function hasNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isSensitiveAuditMetadataKey(key: string): boolean {
  return SENSITIVE_AUDIT_KEY_RE.test(key);
}

export function formatPlatformAuditMetadata(
  metadata: PlatformAuditEvent['metadata'] | null | undefined,
): PlatformAuditMetadataEntry[] {
  if (!metadata || typeof metadata !== 'object') {
    return [];
  }
  return Object.entries(metadata)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, rawValue]) => {
      const redacted = isSensitiveAuditMetadataKey(key);
      return {
        key,
        value: redacted ? AUDIT_REDACTED_VALUE : String(rawValue),
        redacted,
      };
    });
}

export function buildPlatformAuditContextItems(
  ev: PlatformAuditEvent,
  activeScope: PlatformAuditScope,
  isEn: boolean,
): PlatformAuditContextItem[] {
  const items: PlatformAuditContextItem[] = [];

  if (hasNonEmptyText(ev.actor_user_id)) {
    items.push({
      kind: 'actor',
      label: isEn ? 'Actor' : '操作者',
      value: ev.actor_user_id,
    });
  }

  if (
    activeScope === 'workspace'
    && hasNonEmptyText(ev.workspace_owner_id)
    && ev.workspace_owner_id !== ev.actor_user_id
  ) {
    items.push({
      kind: 'workspace',
      label: isEn ? 'Workspace' : '工作区',
      value: ev.workspace_owner_id,
    });
  }

  const targetType = hasNonEmptyText(ev.target_type) ? ev.target_type : undefined;
  const targetId = hasNonEmptyText(ev.target_id) ? ev.target_id : undefined;
  if (targetType && targetId) {
    items.push({
      kind: 'target',
      label: isEn ? 'Target' : '目标',
      value: `${targetType}: ${targetId}`,
    });
  } else if (targetType) {
    items.push({
      kind: 'target',
      label: isEn ? 'Target' : '目标',
      value: targetType,
    });
  } else if (targetId) {
    items.push({
      kind: 'target',
      label: isEn ? 'Target' : '目标',
      value: targetId,
    });
  }

  return items;
}
