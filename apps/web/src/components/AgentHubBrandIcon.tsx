/**
 * Osmat v2.6.3 — Authentic AgentHub Provider Brand Icon (`AgentHubBrandIcon.tsx`).
 * Reuses Osmat's bundled vendor SVG icons (`public/icons/models/*`) with crisp fallback.
 * Author: Tanner
 */
import { getAgentBrandMeta } from '../lib/agenthubSessionTree';
import { IconCodeLab, IconMonitor } from './Icons';

export function AgentHubBrandIcon({
  agent,
  size = 15,
}: {
  agent?: string;
  size?: number;
}) {
  const meta = getAgentBrandMeta(agent);
  if (meta.iconSrc) {
    return (
      <img
        src={meta.iconSrc}
        alt=""
        width={size}
        height={size}
        aria-hidden="true"
        className={`ah-brand-svg${meta.mono ? ' is-mono' : ''}`}
        style={meta.id === 'osmat' ? { borderRadius: Math.max(3, Math.round(size * 0.25)) } : undefined}
        decoding="sync"
      />
    );
  }
  if (meta.id === 'opencode') {
    return <IconCodeLab size={size} aria-hidden="true" />;
  }
  return <IconMonitor size={size} aria-hidden="true" />;
}
