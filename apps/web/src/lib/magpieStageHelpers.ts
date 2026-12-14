/**
 * Osmat — Pure Helpers & Formatting Utilities for Magpie Gateway Console (`magpieStageHelpers.ts`).
 * Author: Tanner
 */
import type { MagpieQuotaCard, MagpieQuotaWindow } from '@osmat/protocol';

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
