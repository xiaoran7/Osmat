/**
 * Osmat — Pure Helpers & Formatting Utilities for Magpie Gateway Console (`magpieStageHelpers.ts`).
 * Author: Tanner
 */
import type { MagpieDashboardSnapshot, MagpieQuotaCard, MagpieQuotaWindow } from '@osmat/protocol';
import { formatCompactTokens, formatUsd } from './agenthubRemoteClient';

export type MagpieStageTabId = 'quotas' | 'usage' | 'accounts' | 'models' | 'settings';

export function isMagpieAccountsHealthy(
  dashboard: MagpieDashboardSnapshot | null,
  degradedSet: ReadonlySet<string>,
): boolean {
  if (!dashboard || degradedSet.has('accounts')) return false;
  return Boolean(
    dashboard.hello != null ||
    dashboard.statusline != null ||
    dashboard.usage != null ||
    dashboard.concurrency != null ||
    dashboard.limit != null ||
    (dashboard.accounts?.length ?? 0) > 0 ||
    (dashboard.recentRequests?.length ?? 0) > 0 ||
    (dashboard.trace?.length ?? 0) > 0 ||
    (dashboard.mcpServers?.length ?? 0) > 0,
  );
}

export function formatMagpieResetTime(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return iso;
  }
}

export function formatMagpieProbedAt(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(dt);
  } catch {
    return iso;
  }
}

export function isMagpieUnreadPlaceholder(card: MagpieQuotaCard): boolean {
  return Boolean(card.notReadYet || (card.error && /not read yet/i.test(card.error)));
}

export function cleanMagpieCardTitle(card: MagpieQuotaCard): string {
  return card.label.replace(/\s*·\s*Remote magpie$/i, '').trim() || card.provider;
}

export function cardAccountIdentity(card: MagpieQuotaCard): string {
  return (card.alias || card.account || '').trim();
}

export function selectMagpieDisplayWindows(card: MagpieQuotaCard): MagpieQuotaWindow[] {
  if (card.windows.length === 0) return [];
  const primary = card.windows.filter((w) => !w.aside);
  return (primary.length > 0 ? primary : card.windows).slice(0, 3);
}

export function resolveMagpieQuotaRemainingPct(remainingPct?: number, usedPct?: number): number | null {
  if (typeof remainingPct === 'number' && Number.isFinite(remainingPct)) {
    return Math.max(0, Math.min(100, Math.round(remainingPct)));
  }
  if (typeof usedPct === 'number' && Number.isFinite(usedPct)) {
    return Math.max(0, Math.min(100, Math.round(100 - usedPct)));
  }
  return null;
}

export function getMagpieQuotaTone(remain: number | null): 'low' | 'mid' | 'ok' | 'unknown' {
  if (remain === null || !Number.isFinite(remain)) return 'unknown';
  return remain <= 15 ? 'low' : remain <= 40 ? 'mid' : 'ok';
}

export function getMagpieQuotaScaleX(remain: number | null): number {
  if (remain === null || !Number.isFinite(remain) || remain <= 0) return 0;
  return Math.min(1, remain / 100);
}

export function getMagpieQuotaWidthPct(remain: number | null): number {
  if (remain === null || !Number.isFinite(remain) || remain <= 0) return 0;
  return Math.min(100, remain);
}

export function formatMagpieOptionalCount(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '--';
}

export function formatMagpieOptionalTokens(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatCompactTokens(value) : '--';
}

export function formatMagpieOptionalUsd(value?: number | null): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatUsd(value) : '--';
}

export function formatMagpieHttpStatus(
  status?: number,
  prefix = '',
): { label: string; pillClass: 'pill-danger' | 'pill-ok' | 'pill-muted' } {
  if (typeof status === 'number' && Number.isFinite(status) && status > 0) {
    return {
      label: `${prefix}${status}`,
      pillClass: status >= 400 ? 'pill-danger' : 'pill-ok',
    };
  }
  return { label: '--', pillClass: 'pill-muted' };
}

export function partitionMagpieQuotaCards(cards: MagpieQuotaCard[]): {
  unreadCards: MagpieQuotaCard[];
  activeQuotaCards: MagpieQuotaCard[];
  issueCards: MagpieQuotaCard[];
} {
  const unreadCards: MagpieQuotaCard[] = [];
  const activeQuotaCards: MagpieQuotaCard[] = [];
  const issueCards: MagpieQuotaCard[] = [];
  for (const c of cards) {
    if (isMagpieUnreadPlaceholder(c)) unreadCards.push(c);
    else if (Boolean(c.balance) || c.windows.length > 0 || c.remainingPct !== undefined) activeQuotaCards.push(c);
    else issueCards.push(c);
  }
  return { unreadCards, activeQuotaCards, issueCards };
}

export function formatMagpieMcpTestOutput(
  serverName: string,
  res: { ok: boolean; tools: Array<{ name: string }>; error?: string },
  locale: 'zh' | 'en' = 'zh',
): string {
  if (locale === 'en') {
    if (!res.ok) return `[${serverName}] tools/list failed: ${res.error || 'check gateway credentials'}`;
    if (res.tools.length === 0) return `[${serverName}] connected (tools/list returned 0 tools)`;
    return `[${serverName}] found ${res.tools.length} ${res.tools.length === 1 ? 'tool' : 'tools'}: ${res.tools.map((t) => t.name).join(', ')}`;
  }
  if (!res.ok) return `[${serverName}] tools/list 失败：${res.error || '请检查网关鉴权'}`;
  if (res.tools.length === 0) return `[${serverName}] 已连通（tools/list 返回 0 个工具）`;
  return `[${serverName}] 已发现 ${res.tools.length} 个工具：${res.tools.map((t) => t.name).join(', ')}`;
}
