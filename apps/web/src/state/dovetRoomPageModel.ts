/**
 * Osmat — Pure Dovet room pagination, merge, and revoke-filtering model (`dovetRoomPageModel.ts`).
 * Extracted from `useDovetPluginStore.ts` to keep store state management concise and testable.
 * Author: Tanner
 */
import type { DovetMessageItem } from '@osmat/protocol';

export const PAGE_SIZE = 40;

export type RoomPage = {
  items: DovetMessageItem[];
  hasMore: boolean;
  limit?: number;
};

export function orderedMessages(items: DovetMessageItem[]): DovetMessageItem[] {
  return Array.from(new Map(items.map((item) => [item.id, item])).values()).sort((a, b) => a.id - b.id);
}

export function filterRevokedMessages(
  items: DovetMessageItem[],
  revokedIds?: ReadonlySet<number>,
): DovetMessageItem[] {
  if (!revokedIds || revokedIds.size === 0) return items;
  return items.filter((item) => !revokedIds.has(item.id));
}

export function trimPage(page: RoomPage, reading: boolean): RoomPage {
  const limit = page.limit ?? PAGE_SIZE;
  if (reading || page.items.length <= limit) return page;
  return { ...page, items: page.items.slice(-limit), hasMore: true };
}

export function refreshRoomPage(
  current: RoomPage | undefined,
  page: RoomPage,
  before: RoomPage | undefined,
  reading = false,
  revokedIds?: ReadonlySet<number>,
): RoomPage {
  const rawMinId = page.items.length > 0 ? Math.min(...page.items.map((item) => item.id)) : undefined;
  const fresh = orderedMessages(filterRevokedMessages(page.items, revokedIds));
  if (!current) return trimPage({ ...page, items: fresh }, reading);

  // Retain earlier loaded items strictly below the fetched refresh window even if the boundary item vanished.
  const earlier = page.hasMore && rawMinId !== undefined
    ? filterRevokedMessages(current.items.filter((item) => item.id < rawMinId), revokedIds)
    : [];
  const hasMore = earlier.length > 0 ? current.hasMore : page.hasMore;
  const limit = current.limit;

  if (current === before) {
    const items = earlier.concat(fresh);
    const unchanged =
      hasMore === current.hasMore &&
      items.length === current.items.length &&
      items.every((item, i) => item === current.items[i] || JSON.stringify(item) === JSON.stringify(current.items[i]));
    return trimPage(unchanged ? current : { items, hasMore, limit }, reading);
  }

  const merged = new Map([...earlier, ...fresh].map((item) => [item.id, item]));
  const original = new Map(before?.items.map((item) => [item.id, item]));
  for (const item of current.items) {
    if (original.get(item.id) !== item) merged.set(item.id, item);
    original.delete(item.id);
  }
  for (const removed of original.keys()) merged.delete(removed);
  if (revokedIds && revokedIds.size > 0) {
    for (const id of revokedIds) merged.delete(id);
  }
  return trimPage({ items: Array.from(merged.values()).sort((a, b) => a.id - b.id), hasMore, limit }, reading);
}

export function mergeOlderRoomPage(
  current: RoomPage | undefined,
  olderPage: RoomPage,
  revokedIds?: ReadonlySet<number>,
): RoomPage | undefined {
  if (!current) return undefined;
  const olderItems = filterRevokedMessages(olderPage.items, revokedIds);
  const currentItems = filterRevokedMessages(current.items, revokedIds);
  const items = orderedMessages([...olderItems, ...currentItems]);
  return {
    items,
    hasMore: olderPage.hasMore,
    limit: Math.max(PAGE_SIZE, current.limit ?? PAGE_SIZE, items.length),
  };
}

export function applyReceivedMessage(
  current: RoomPage | undefined,
  msg: DovetMessageItem,
  reading: boolean,
): RoomPage {
  const page = current ?? { items: [], hasMore: true };
  const items = orderedMessages([...page.items, msg]);
  return trimPage({ ...page, items }, reading);
}

export function removeMessageFromPage(
  current: RoomPage | undefined,
  id: number,
): RoomPage | undefined {
  if (!current) return undefined;
  const items = current.items.filter((item) => item.id !== id);
  return items.length === current.items.length ? current : { ...current, items };
}
