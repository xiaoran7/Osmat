/**
 * Osmat — Pure Helpers & Formatting Utilities for Magpie Gateway Console (`magpieStageHelpers.ts`).
 * Author: Tanner
 */
import type { MagpieQuotaCard, MagpieQuotaWindow } from '@osmat/protocol';
import { formatCompactTokens, formatUsd } from './agenthubRemoteClient';

export type MagpieStageTabId = 'quotas' | 'usage' | 'accounts' | 'models' | 'settings';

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

export function isMagpieUnreadPlaceholder(card: MagpieQuotaCard): boolean {
  return Boolean(card.notReadYet || (card.error && /not read yet/i.test(card.error)));
}

export function cleanMagpieCardTitle(card: MagpieQuotaCard): string {
  return card.label.replace(/\s*·\s*Remote magpie$/i, '').trim() || card.provider;
}

export function selectMagpieDisplayWindows(card: MagpieQuotaCard): MagpieQuotaWindow[] {
  if (card.windows.length === 0) return [];
  const primary = card.windows.filter((w) => !w.aside);
  return (primary.length > 0 ? primary : card.windows).slice(0, 3);
}

export function getMagpieQuotaTone(remain: number): 'low' | 'mid' | 'ok' {
  return remain <= 15 ? 'low' : remain <= 40 ? 'mid' : 'ok';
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

export interface MagpieQuotaWindowDisplay {
  remain: number | null;
  tone: 'low' | 'mid' | 'ok' | 'unknown';
  labelText: string;
  barScale: number;
}

export function resolveMagpieQuotaWindowDisplay(
  w: MagpieQuotaWindow,
  isEn = false,
): MagpieQuotaWindowDisplay {
  const rawRemain =
    typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)
      ? w.remainingPct
      : typeof w.usedPct === 'number' && Number.isFinite(w.usedPct)
        ? 100 - w.usedPct
        : null;
  if (rawRemain === null) {
    return {
      remain: null,
      tone: 'unknown',
      labelText: w.display || (isEn ? '--' : '未知'),
      barScale: 0,
    };
  }
  const remain = Math.max(0, Math.min(100, Math.round(rawRemain)));
  return {
    remain,
    tone: getMagpieQuotaTone(remain),
    labelText: w.display || (isEn ? `${remain}% left` : `余 ${remain}%`),
    barScale: remain > 0 ? Math.max(0.02, Math.min(1, remain / 100)) : 0,
  };
}

export function resolveMagpieStatusPill(status?: number | null): { className: string; label: string } {
  if (typeof status !== 'number' || !Number.isFinite(status)) {
    return { className: 'pill pill-muted tabular', label: '--' };
  }
  return {
    className: `pill ${status >= 400 ? 'pill-danger' : 'pill-ok'} tabular`,
    label: String(status),
  };
}
