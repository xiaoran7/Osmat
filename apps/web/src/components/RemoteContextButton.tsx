import type { RemoteContextUsage } from '@xiaoran7/agenthub-remote-core/fold';
import type { RefObject } from 'react';
import { ContextUsageButton, formatTokensCompactK } from './ComposerContextRing';

export function RemoteContextButton({ usage, cumulative, model, open, isEn, isMobile, card, toggle }: {
  usage?: RemoteContextUsage | null;
  cumulative?: number;
  model?: string;
  open: boolean;
  isEn: boolean;
  isMobile: boolean;
  card: RefObject<HTMLElement | null>;
  toggle: () => void;
}) {
  const pct = usage && usage.window > 0 ? Math.min(100, usage.used / usage.window * 100) : null;
  const value = usage ? formatTokensCompactK(usage.used) + (usage.window > 0 ? ` / ${formatTokensCompactK(usage.window)}` : '')
    : (isEn ? 'Not reported yet' : '工作站暂未返回用量');
  const footnote = cumulative ? `${isEn ? 'Session total' : '会话累计'} · ${formatTokensCompactK(cumulative)} tokens`
    : isEn ? 'Reported by the workstation' : '用量由工作站提供';
  return (
    <ContextUsageButton open={open} onToggle={toggle} isEn={isEn} isMobile={isMobile} card={card}
      value={value} pct={pct} model={model} footnote={footnote}>
      {pct !== null && <div className="ctx-ring-bar">
        <span className="ctx-ring-bar-seg" style={{ width: `${pct}%`, background: 'var(--cds-clay)' }} />
      </div>}
    </ContextUsageButton>
  );
}
