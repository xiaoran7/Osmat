/**
 * Expandable audit log row component for PlatformSystemAuditPanel (`PlatformAuditEventRow.tsx`).
 * Author: Tanner
 */
import {
  buildPlatformAuditContextItems,
  formatPlatformAuditMetadata,
} from '../lib/platformAuditFormat';
import type { PlatformAuditEvent, PlatformAuditScope } from '../lib/platformGateway';
import { IconChevronDown, IconChevronRight } from './Icons';
import { formatPlatformShortTime } from './PlatformAccountPanel';

export function PlatformAuditEventRow({
  ev,
  activeScope,
  isEn,
  expanded,
  detailId,
  onToggle,
}: {
  ev: PlatformAuditEvent;
  activeScope: PlatformAuditScope;
  isEn: boolean;
  expanded: boolean;
  detailId: string;
  onToggle: () => void;
}) {
  const contextItems = buildPlatformAuditContextItems(ev, activeScope, isEn);
  const metadataEntries = formatPlatformAuditMetadata(ev.metadata);
  const hasDetails = metadataEntries.length > 0;
  const hasEventId = typeof ev.event_id === 'string' && ev.event_id.trim().length > 0;

  return (
    <div className="platform-audit-row">
      <div className="platform-audit-head">
        <span className="mono">{ev.action}</span>
        <span className="platform-audit-time">{formatPlatformShortTime(ev.created_at, isEn)}</span>
      </div>
      {contextItems.length > 0 || hasDetails ? (
        <div className="platform-audit-meta">
          {contextItems.length > 0 ? (
            <div className="platform-audit-context">
              {contextItems.map((item) => (
                <span key={item.kind} className="platform-audit-context-item">
                  <span className="platform-audit-context-label">{item.label}</span>
                  <span className="platform-audit-context-value mono">{item.value}</span>
                </span>
              ))}
            </div>
          ) : null}
          {hasDetails ? (
            <button
              type="button"
              className="platform-audit-toggle"
              aria-expanded={expanded}
              aria-controls={expanded ? detailId : undefined}
              onClick={onToggle}
            >
              {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
              <span>
                {isEn
                  ? (expanded ? 'Hide details' : `Details (${metadataEntries.length})`)
                  : (expanded ? '收起详情' : `详情 (${metadataEntries.length})`)}
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
      {hasDetails && expanded ? (
        <dl id={detailId} className="platform-audit-details">
          {hasEventId ? (
            <div className="platform-audit-detail-row">
              <dt className="platform-audit-detail-key mono">event_id</dt>
              <dd className="platform-audit-detail-val mono">{ev.event_id}</dd>
            </div>
          ) : null}
          {metadataEntries.map((entry) => (
            <div key={entry.key} className="platform-audit-detail-row">
              <dt className="platform-audit-detail-key mono">{entry.key}</dt>
              <dd className={`platform-audit-detail-val mono${entry.redacted ? ' is-redacted' : ''}`}>
                {entry.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
