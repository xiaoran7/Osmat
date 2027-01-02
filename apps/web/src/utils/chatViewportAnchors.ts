/**
 * Osmat — Chat Viewport Fallback Anchors & Native History Window Pinning (`chatViewportAnchors.ts`).
 * Pure DOM anchor capture/resolution and preference-stable history window boundaries.
 * Author: Tanner
 */

export interface ViewportAnchorCandidate {
  id: string | number;
  offset: number;
  blockIndex?: number;
  blockOffset?: number;
}

export interface HistoryWindowBlockLike {
  kind: string;
  entry?: { id: string };
}

export interface NativeWindowPinState {
  scopeKey: string;
  prefKey: string;
  pinnedEntryId: string | null;
  lastStartEntryId: string | null;
  lastHiddenCount: number;
}

export const EMPTY_NATIVE_WINDOW_PIN: NativeWindowPinState = {
  scopeKey: '',
  prefKey: '',
  pinnedEntryId: null,
  lastStartEntryId: null,
  lastHiddenCount: 0,
};

const VOLATILE_ANCHOR_PREFIXES = ['activity:', 'thinking:', 'panels:', 'tool:'] as const;

export function isVolatileAnchorId(id: string | number): boolean {
  const raw = String(id);
  return VOLATILE_ANCHOR_PREFIXES.some((prefix) => raw.startsWith(prefix));
}

export function findMessageCard(host: HTMLElement, id: string | number): HTMLElement | null {
  const raw = String(id);
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(raw)
    : raw.replace(/["\\]/g, '\\$&');
  return host.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
}

export function measureCardOffset(host: HTMLElement, card: HTMLElement, zoom = 1): number {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return (card.getBoundingClientRect().top - host.getBoundingClientRect().top) / safeZoom;
}

export function chatComposerDock(host: HTMLElement): HTMLElement | null {
  const dock = host.parentElement?.nextElementSibling;
  return dock?.classList.contains('remote-composer-dock') ? (dock as HTMLElement) : null;
}

const COMPOSER_STACK_BANNER_SELECTOR =
  '.ah-interventions, .composer-approval-bar, .composer-quote-tray, .composer-queue-bar, .ah-queued-banner';

/**
 * Computes how far `.remote-scroll-area` may safely extend behind `.remote-composer-dock`:
 * covers any top dock padding / workspace rail and the top rounded corners of `.remote-composer-card`,
 * while terminating strictly above the card's bottom rounded corners and bottom safe-area strip
 * so transcript lines can never peek beneath the composer card or between stacked banners.
 */
export function measureComposerOverlap(dock: HTMLElement | null, zoom = 1): number {
  if (!dock) return 0;
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const card = typeof dock.querySelector === 'function'
    ? dock.querySelector<HTMLElement>('.remote-composer-card')
    : null;
  if (!card) return 0;
  const padTop = typeof getComputedStyle === 'function'
    ? parseFloat(getComputedStyle(dock).paddingTop) || 0
    : 0;
  const hasStackedBanner = typeof dock.querySelectorAll === 'function' && Array.from(
    dock.querySelectorAll<HTMLElement>(COMPOSER_STACK_BANNER_SELECTOR),
  ).some((el) => {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    return (rect && rect.height > 0) || (el.offsetHeight ?? 0) > 0;
  });
  if (hasStackedBanner) {
    return Math.max(0, Math.round(padTop));
  }
  const dockRect = dock.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  if (dockRect.height > 0 && cardRect.height > 0) {
    const topOffset = Math.max(0, (cardRect.top - dockRect.top) / safeZoom);
    const cardHeight = cardRect.height / safeZoom;
    const cornerInset = Math.min(18, Math.floor(cardHeight / 3));
    const maxSafe = Math.max(0, (cardRect.bottom - dockRect.top) / safeZoom - Math.min(24, Math.ceil(cardHeight / 2)));
    return Math.max(0, Math.round(Math.min(topOffset + cornerInset, maxSafe)));
  }
  const dockHeight = dock.offsetHeight || 0;
  const cardHeight = card.offsetHeight || 0;
  if (dockHeight <= 0 || cardHeight <= 0) return 0;
  const cornerInset = Math.min(18, Math.floor(cardHeight / 3));
  const maxSafe = Math.max(0, cardHeight - Math.min(24, Math.ceil(cardHeight / 2)));
  return Math.max(0, Math.round(padTop + Math.min(cornerInset, maxSafe)));
}

export function chatComposerOverlap(host: HTMLElement, zoom = 1): number {
  const cssVal = parseFloat(host.style?.getPropertyValue?.('--composer-overlap') ?? '');
  if (Number.isFinite(cssVal) && cssVal > 0) return cssVal;
  return measureComposerOverlap(chatComposerDock(host), zoom);
}

export function chatReadingHeight(host: HTMLElement, zoom = 1): number {
  return Math.max(0, host.clientHeight - chatComposerOverlap(host, zoom));
}

function rowCards(row: Element) {
  const cards = Array.from(row.querySelectorAll<HTMLElement>('[data-message-id]'));
  if (row.matches('[data-message-id]')) cards.unshift(row as HTMLElement);
  return cards;
}

function* viewportCards(host: HTMLElement, top: number, bottom: number) {
  const rows = host.querySelector('.remote-timeline, .ah-timeline-list')?.children;
  if (!rows?.length) {
    yield* host.querySelectorAll<HTMLElement>('[data-message-id]');
    return;
  }
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (rows[middle]!.getBoundingClientRect().bottom <= top) start = middle + 1;
    else end = middle;
  }
  for (let index = start - 1; index >= 0; index--) {
    if (rows[index]!.matches('[data-turn-gap]')) continue;
    const stable = rowCards(rows[index]!).findLast(card =>
      card.dataset.messageId && !isVolatileAnchorId(card.dataset.messageId) && card.offsetHeight);
    if (stable) {
      yield stable;
      break;
    }
  }
  for (let index = start; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.getBoundingClientRect().top >= bottom) break;
    yield* rowCards(row);
  }
}

/**
 * Captures an ordered list of visible `[data-message-id]` anchors from the scroll host:
 * 1. Primary: the first visible card intersecting the viewport.
 * 2. Visible non-volatile cards (user/assistant/checkpoint) in top-to-bottom order.
 * 3. Visible volatile cards (`activity:`, `thinking:`, `panels:`, `tool:`) in top-to-bottom order.
 * 4. Closest preceding non-volatile card above the viewport when no visible non-volatile card exists.
 */
export function captureVisibleAnchors(
  host: HTMLElement,
  zoom = 1,
  maxCandidates = 8,
): ViewportAnchorCandidate[] {
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const { top, bottom: viewportBottom } = host.getBoundingClientRect();
  const bottom = viewportBottom - chatComposerOverlap(host, safeZoom) * safeZoom;
  let primary: ViewportAnchorCandidate | null = null;
  let lastAboveStable: ViewportAnchorCandidate | null = null;
  const visibleStable: ViewportAnchorCandidate[] = [];
  const visibleVolatile: ViewportAnchorCandidate[] = [];
  const seen = new Set<string>();

  for (const card of viewportCards(host, top, bottom)) {
    const id = card.dataset.messageId;
    if (!id) continue;
    const rect = card.getBoundingClientRect();
    if (!rect.height) continue;
    const offset = (rect.top - top) / safeZoom;
    if (rect.bottom <= top) {
      if (!isVolatileAnchorId(id)) {
        lastAboveStable = { id, offset };
      }
      continue;
    }
    if (rect.top >= bottom) break;
    if (seen.has(id)) continue;
    seen.add(id);
    const candidate: ViewportAnchorCandidate = { id, offset };
    if (!primary) {
      primary = candidate;
      if (rect.top < top && typeof card.querySelectorAll === 'function') {
        const blocks = card.querySelectorAll<HTMLElement>('.remote-md-content > *');
        for (const [index, block] of blocks.entries()) {
          const bounds = block.getBoundingClientRect();
          if (bounds.height && bounds.bottom > top && bounds.top < bottom) {
            primary.blockIndex = index;
            primary.blockOffset = (bounds.top - top) / safeZoom;
            break;
          }
        }
      }
    } else if (isVolatileAnchorId(id)) {
      visibleVolatile.push(candidate);
    } else {
      visibleStable.push(candidate);
    }
  }

  if (!primary) return [];
  const limit = Math.max(1, maxCandidates);
  const hasVisibleStable = !isVolatileAnchorId(primary.id) || visibleStable.length > 0;
  const aboveFallback = !hasVisibleStable && lastAboveStable && !seen.has(String(lastAboveStable.id))
    ? lastAboveStable
    : null;
  if (aboveFallback && limit > 1) {
    return [primary, ...visibleVolatile.slice(0, limit - 2), aboveFallback];
  }
  return [primary, ...visibleStable, ...visibleVolatile].slice(0, limit);
}

export function resolveAnchorChain(
  host: HTMLElement,
  primary: ViewportAnchorCandidate | undefined,
  fallbacks: readonly ViewportAnchorCandidate[],
): { anchor: ViewportAnchorCandidate; card: HTMLElement } | null {
  const tried = new Set<string>();
  const tryCandidate = (anchor: ViewportAnchorCandidate | undefined) => {
    if (!anchor) return null;
    const key = String(anchor.id);
    if (tried.has(key)) return null;
    tried.add(key);
    const card = findMessageCard(host, anchor.id);
    if (card?.offsetHeight) return { anchor, card };
    return null;
  };

  const primaryHit = tryCandidate(primary);
  if (primaryHit) return primaryHit;
  for (const candidate of fallbacks) {
    const hit = tryCandidate(candidate);
    if (hit) return hit;
  }
  return null;
}

export function findFirstEntryIdFrom(
  blocks: readonly HistoryWindowBlockLike[],
  startIndex: number,
): string | null {
  for (let i = Math.max(0, startIndex); i < blocks.length; i += 1) {
    const block = blocks[i];
    if (block?.kind === 'entry' && block.entry?.id) return block.entry.id;
  }
  return null;
}

/**
 * Pins the active native history start boundary to its first rendered `entry` block ID
 * across display preference toggles (`showToolActivity`, `showReasoning`, `mergeAdjacentTools`)
 * so `visibleBlocks` shrinkage never silently mounts hidden earlier turns.
 */
export function resolveStableHistoryStart(params: {
  blocks: readonly HistoryWindowBlockLike[];
  defaultHidden: number;
  scopeKey: string;
  prefKey: string;
  activeJumpTarget: boolean;
  pinState: NativeWindowPinState;
}): { hiddenEarlierCount: number; nextPinState: NativeWindowPinState } {
  const { blocks, defaultHidden, scopeKey, prefKey, activeJumpTarget, pinState } = params;
  if (activeJumpTarget || !scopeKey) {
    const count = activeJumpTarget ? 0 : defaultHidden;
    return {
      hiddenEarlierCount: count,
      nextPinState: {
        scopeKey,
        prefKey,
        pinnedEntryId: null,
        lastStartEntryId: findFirstEntryIdFrom(blocks, count),
        lastHiddenCount: count,
      },
    };
  }
  const sameScope = pinState.scopeKey === scopeKey;
  let pinnedEntryId = sameScope ? pinState.pinnedEntryId : null;
  if (
    sameScope &&
    pinState.prefKey !== prefKey &&
    !pinnedEntryId &&
    pinState.lastHiddenCount > 0 &&
    pinState.lastStartEntryId
  ) {
    pinnedEntryId = pinState.lastStartEntryId;
  }
  let hiddenEarlierCount = defaultHidden;
  if (pinnedEntryId) {
    const idx = blocks.findIndex((b) => b.kind === 'entry' && b.entry?.id === pinnedEntryId);
    if (idx >= 0) {
      hiddenEarlierCount = idx;
    } else {
      pinnedEntryId = null;
    }
  }
  return {
    hiddenEarlierCount,
    nextPinState: {
      scopeKey,
      prefKey,
      pinnedEntryId,
      lastStartEntryId: findFirstEntryIdFrom(blocks, hiddenEarlierCount),
      lastHiddenCount: hiddenEarlierCount,
    },
  };
}
