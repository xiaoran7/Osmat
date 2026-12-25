import type { ConversationItem, RemoteEvent } from "./remote-types.js";

export const MAX_LINEAGE_HOPS = 64;

/**
 * Lightweight immutable link in the append-chain lineage tree.
 * Holds no references to `RemoteEvent` objects so ancestor links never pin
 * historical events, and its `depth` is strictly bounded by `MAX_LINEAGE_HOPS`.
 */
export interface AppendLink {
  readonly parent: AppendLink | null;
  readonly depth: number;
  readonly length: number;
}

/**
 * Immutable append-chain metadata attached via WeakMap to arrays returned by
 * `mergeMonotonicEvents`. Each call allocates a distinct `AppendLink` so
 * React StrictMode double-invocations always produce separate branches.
 *
 * Contract: the lineage fast path assumes arrays returned by
 * `mergeMonotonicEvents` are treated as immutable by callers. The `length`,
 * `first`, and `last` checks act only as O(1) defensive sentinels (catching
 * `push`/`pop` and boundary replacements) and do not inspect interior elements
 * of arrays with length >= 3.
 */
export interface AppendNode {
  readonly link: AppendLink;
  readonly length: number;
  readonly first: RemoteEvent | undefined;
  readonly last: RemoteEvent | undefined;
  readonly maxCursor: number;
  readonly trimmed: boolean;
}

const eventLineage = new WeakMap<RemoteEvent[], AppendNode>();

export function isNonEmptyHistorySnapshot(ev: RemoteEvent): boolean {
  const native = ev.payload.event;
  return (
    native?.kind === "history/snapshot" &&
    Array.isArray(native.raw?.params?.items) &&
    (native.raw.params.items as unknown[]).length > 0
  );
}

export function recordAppendNode(
  events: RemoteEvent[],
  parent: AppendNode | null,
  maxCursor: number,
  trimmed: boolean,
): AppendNode {
  const parentLink =
    parent !== null && parent.link.depth < MAX_LINEAGE_HOPS
      ? parent.link
      : null;
  const link: AppendLink = {
    parent: parentLink,
    depth: parentLink !== null ? parentLink.depth + 1 : 0,
    length: events.length,
  };
  const node: AppendNode = {
    link,
    length: events.length,
    first: events.length > 0 ? events[0] : undefined,
    last: events.length > 0 ? events[events.length - 1] : undefined,
    maxCursor,
    trimmed,
  };
  eventLineage.set(events, node);
  return node;
}

export function getVerifiedAppendNode(
  events: RemoteEvent[],
): AppendNode | undefined {
  const node = eventLineage.get(events);
  if (node === undefined) return undefined;
  if (events.length !== node.length) return undefined;
  if (node.length > 0) {
    if (events[0] !== node.first || events[node.length - 1] !== node.last) {
      return undefined;
    }
  }
  return node;
}

/**
 * Verifies whether `prefix` is a prefix of `all` using bounded append-chain
 * lineage traversal with O(1) boundary sentinel checks (relying on the
 * immutable-return contract for arrays from `mergeMonotonicEvents`), falling
 * back to full element-by-element comparison whenever metadata is absent,
 * branched, depth-reset, or fails boundary checks.
 */
export function isVerifiedEventPrefix(
  prefix: RemoteEvent[],
  all: RemoteEvent[],
): boolean {
  if (prefix.length > all.length) return false;
  if (prefix.length === 0) return true;
  if (prefix === all) return true;

  const prefixNode = getVerifiedAppendNode(prefix);
  const allNode = getVerifiedAppendNode(all);
  if (prefixNode !== undefined && allNode !== undefined) {
    let curr: AppendLink | null = allNode.link;
    let hops = 0;
    while (curr !== null && hops <= MAX_LINEAGE_HOPS) {
      if (curr === prefixNode.link) {
        if (
          all[0] === prefixNode.first &&
          all[prefixNode.length - 1] === prefixNode.last
        ) {
          return true;
        }
        break;
      }
      if (curr.length <= prefixNode.length) {
        break;
      }
      curr = curr.parent;
      hops++;
    }
  }

  for (let index = 0; index < prefix.length; index++) {
    if (prefix[index] !== all[index]) return false;
  }
  return true;
}

/**
 * Lightweight immutable link in the conversation-item prefix-lineage tree.
 * Holds no references to `ConversationItem` objects so ancestor links never
 * pin superseded streaming snapshots in memory, and its `depth` is strictly
 * bounded by `MAX_LINEAGE_HOPS`.
 */
export interface ItemPrefixLink {
  readonly parent: ItemPrefixLink | null;
  readonly depth: number;
  readonly sharedPrefixLength: number;
}

/**
 * Immutable prefix-lineage metadata attached via WeakMap to arrays returned by
 * `conversationItems`, enabling completed-group prefix reuse in
 * `groupConversationItems`.
 *
 * Contract: the prefix-reuse fast path assumes arrays and `ConversationItem`
 * objects returned by `conversationItems` are treated as immutable by callers.
 * The `length`, `first`, and `last` checks act only as O(1) defensive
 * sentinels (catching `push`/`pop` and boundary replacements) and do not guard
 * against arbitrary interior element replacement on arrays of length >= 3 or
 * in-place `item.text` mutation on lineage-tracked prefix items.
 */
export interface ItemPrefixNode {
  readonly link: ItemPrefixLink;
  readonly length: number;
  readonly first: ConversationItem | undefined;
  readonly last: ConversationItem | undefined;
}

const itemLineage = new WeakMap<ConversationItem[], ItemPrefixNode>();

export function recordItemPrefixNode(
  items: ConversationItem[],
  parent: ItemPrefixNode | null,
  sharedPrefixLength: number,
): ItemPrefixNode {
  const parentLink =
    parent !== null && parent.link.depth < MAX_LINEAGE_HOPS
      ? parent.link
      : null;
  const link: ItemPrefixLink = {
    parent: parentLink,
    depth: parentLink !== null ? parentLink.depth + 1 : 0,
    sharedPrefixLength: parentLink !== null ? sharedPrefixLength : 0,
  };
  const node: ItemPrefixNode = {
    link,
    length: items.length,
    first: items.length > 0 ? items[0] : undefined,
    last: items.length > 0 ? items[items.length - 1] : undefined,
  };
  itemLineage.set(items, node);
  return node;
}

export function getVerifiedItemPrefixNode(
  items: ConversationItem[],
): ItemPrefixNode | undefined {
  const node = itemLineage.get(items);
  if (node === undefined) return undefined;
  if (items.length !== node.length) return undefined;
  if (node.length > 0) {
    if (items[0] !== node.first || items[node.length - 1] !== node.last) {
      return undefined;
    }
  }
  return node;
}

/**
 * Returns the verified shared prefix length between two distinct
 * `ConversationItem[]` arrays linked by `conversationItems` lineage, or `0`
 * if lineage is absent, branched, depth-reset, or fails boundary verification.
 */
export function verifiedSharedItemPrefixLength(
  prev: ConversationItem[],
  next: ConversationItem[],
): number {
  if (prev === next || prev.length === 0 || next.length === 0) return 0;
  const prevNode = getVerifiedItemPrefixNode(prev);
  const nextNode = getVerifiedItemPrefixNode(next);
  if (prevNode === undefined || nextNode === undefined) return 0;

  let curr: ItemPrefixLink | null = nextNode.link;
  let minShared = Math.min(prevNode.length, nextNode.length);
  let hops = 0;
  while (curr !== null && hops <= MAX_LINEAGE_HOPS) {
    if (curr === prevNode.link) {
      if (
        minShared > 0 &&
        next[0] === prevNode.first &&
        next[minShared - 1] === prev[minShared - 1]
      ) {
        return minShared;
      }
      return 0;
    }
    if (curr.sharedPrefixLength < minShared) {
      minShared = curr.sharedPrefixLength;
    }
    if (minShared === 0) return 0;
    curr = curr.parent;
    hops++;
  }
  return 0;
}
