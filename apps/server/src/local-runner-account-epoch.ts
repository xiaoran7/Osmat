/**
 * Epoch-Scoped Cache Container for `LocalOsmatRunnerDirectClient` (`local-runner-account-epoch.ts`).
 * - Isolates per-account mutable caches (`cachedPathToWsId`, `replyDeltaCache`, `receiptBuffer`,
 *   `runnerStatusCache`, snapshots, and `lastKnownCursor`) behind an atomically swappable epoch object.
 * - On account switch (`invalidateAccountCaches()`), swapping `this.epoch` to a fresh instance ensures
 *   any in-flight promises from the prior account mutate only their orphaned epoch and never poison
 *   the active account's caches or trigger cross-account invalidations.
 * Author: Tanner
 */
import { LocalCommandReceiptBuffer } from './local-runner-readback.js';
import { LocalReplyDeltaCache } from './local-runner-reply-assembler.js';
import type {
  CachedSnapshotEntry,
  InFlightSnapshotEntry,
  LocalRunnerIdentity,
  LocalRunnerLightSnapshot,
  LocalRunnerLiveSnapshot,
  LocalRunnerSessionSnapshot,
} from './local-runner-snapshot-helpers.js';

export interface LocalRunnerStatusCacheState {
  forceRefresh: boolean;
}

export class LocalRunnerAccountEpoch {
  public readonly generation: number;
  public snapGeneration = 0;
  public readonly cachedPathToWsId = new Map<string, string>();
  public readonly replyDeltaCache = new LocalReplyDeltaCache();
  public readonly receiptBuffer = new LocalCommandReceiptBuffer();
  public readonly runnerStatusCache: LocalRunnerStatusCacheState = { forceRefresh: false };
  public cachedLiveSnap: CachedSnapshotEntry<LocalRunnerLiveSnapshot> | null = null;
  public inFlightLiveSnap: InFlightSnapshotEntry<LocalRunnerLiveSnapshot> | null = null;
  public cachedSessionSnap: CachedSnapshotEntry<LocalRunnerSessionSnapshot> | null = null;
  public inFlightSessionSnap: InFlightSnapshotEntry<LocalRunnerSessionSnapshot> | null = null;
  public cachedLightSnap: CachedSnapshotEntry<LocalRunnerLightSnapshot> | null = null;
  public inFlightLightSnap: InFlightSnapshotEntry<LocalRunnerLightSnapshot> | null = null;
  public lastKnownCursor: { identity: LocalRunnerIdentity; cursor: number } | null = null;

  constructor(generation: number) {
    this.generation = generation;
  }

  public invalidateSnapshots(): void {
    this.snapGeneration += 1;
    this.cachedLightSnap = null;
    this.cachedSessionSnap = null;
    this.cachedLiveSnap = null;
    this.inFlightLiveSnap = null;
    this.inFlightSessionSnap = null;
    this.inFlightLightSnap = null;
  }

  public invalidateLiveSnapshot(): void {
    this.snapGeneration += 1;
    this.cachedSessionSnap = null;
    this.inFlightSessionSnap = null;
    this.cachedLiveSnap = null;
    this.inFlightLiveSnap = null;
  }

  public invalidateRunnerStatus(): void {
    this.runnerStatusCache.forceRefresh = true;
    this.invalidateSnapshots();
    this.lastKnownCursor = null;
    this.receiptBuffer.clear();
    this.replyDeltaCache.clear();
  }

  public noteLocalCursor(cursor: unknown, expectedGeneration: number, identity: LocalRunnerIdentity): void {
    if (expectedGeneration !== this.snapGeneration) return;
    if (typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0) {
      this.lastKnownCursor = {
        identity: { runnerId: identity.runnerId, hostGeneration: identity.hostGeneration, port: identity.port },
        cursor,
      };
    }
  }
}

export function createLocalRunnerAccountEpoch(generation = 0): LocalRunnerAccountEpoch {
  return new LocalRunnerAccountEpoch(generation);
}
