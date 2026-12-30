import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { appendFile, chmod, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  HardwareApprovalRequest,
  InducedMobileSkill,
  OsmatDiyProfile,
  ParkedRunTicket,
} from '@osmat/protocol';
import type { OsmatHubEvent, StoredRunRecord } from './store.js';
import {
  AsyncDrainScheduler,
  readJsonFileStrict,
  readJsonFileStrictAsync,
  renameWithRetry,
  validatePlainJsonObject,
} from './disk-persistence-helpers.js';

export interface PersistedHubSnapshot {
  schemaVersion: 1;
  savedAt: string;
  nextSeq: number;
  shizukuArmed: boolean;
  termuxPaired: boolean;
  diyProfile: OsmatDiyProfile;
  runs: StoredRunRecord[];
  parkedRuns: ParkedRunTicket[];
  approvals: HardwareApprovalRequest[];
  skills: InducedMobileSkill[];
}

const DEFAULT_MAX_EVENTS_BYTES = 10 * 1024 * 1024;

export interface OsmatDiskPersistenceOptions {
  debounceMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxEventsBytes?: number;
}

/**
 * Non-blocking atomic disk persistence for Osmat Hub:
 * - Startup recovery reads `state.json` if present.
 * - Runtime mutations coalesce via a single-flight debounced async queue:
 *   `state.json.tmp.<pid>` -> `fs.promises.rename` to `state.json`
 *   plus buffered async append to `events.jsonl`.
 */
export class OsmatDiskPersistence {
  readonly dataDir: string;
  readonly statePath: string;
  readonly eventsPath: string;
  readonly eventsBackupPath: string;

  private readonly maxEventsBytes: number;
  private readonly scheduler: AsyncDrainScheduler;
  private snapshotProvider: (() => PersistedHubSnapshot) | null = null;
  private snapshotDirty = false;
  private pendingEventLines: string[] = [];
  private dirEnsured = false;

  constructor(dataDir: string, options: OsmatDiskPersistenceOptions = {}) {
    this.dataDir = resolve(dataDir);
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
    this.dirEnsured = true;
    this.statePath = join(this.dataDir, 'state.json');
    this.eventsPath = join(this.dataDir, 'events.jsonl');
    this.eventsBackupPath = `${this.eventsPath}.1`;
    this.maxEventsBytes = Math.max(1, options.maxEventsBytes ?? DEFAULT_MAX_EVENTS_BYTES);
    this.scheduler = new AsyncDrainScheduler({
      debounceMs: options.debounceMs ?? 60,
      retryBaseMs: options.retryBaseMs,
      retryMaxMs: options.retryMaxMs,
      logPrefix: '[osmat] Disk persistence write failed',
      hasPending: () => this.snapshotDirty || this.pendingEventLines.length > 0,
      drain: () => this.drainLoop(),
    });
  }

  bindSnapshotProvider(provider: () => PersistedHubSnapshot): void {
    this.snapshotProvider = provider;
  }

  loadSnapshot(): PersistedHubSnapshot | null {
    return readJsonFileStrict(this.statePath, validatePlainJsonObject, 'state.json') as PersistedHubSnapshot | null;
  }

  loadSnapshotAsync(): Promise<PersistedHubSnapshot | null> {
    return readJsonFileStrictAsync(
      this.statePath,
      validatePlainJsonObject,
      'state.json',
    ) as Promise<PersistedHubSnapshot | null>;
  }

  scheduleSave(): void {
    this.snapshotDirty = true;
    this.scheduler.schedule();
  }

  appendEvent(event: OsmatHubEvent): void {
    this.pendingEventLines.push(`${JSON.stringify(event)}\n`);
    this.scheduler.schedule();
  }

  async flush(): Promise<void> {
    await this.scheduler.flush();
  }

  private async rotateEventsIfNeeded(incomingBytes: number): Promise<void> {
    let currentSize = 0;
    try {
      currentSize = (await stat(this.eventsPath)).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
      throw err;
    }
    if (currentSize > 0 && currentSize + incomingBytes > this.maxEventsBytes) {
      await renameWithRetry(this.eventsPath, this.eventsBackupPath, 15);
    }
  }

  private async drainLoop(): Promise<void> {
    while (this.snapshotDirty || this.pendingEventLines.length > 0) {
      const shouldWriteSnapshot = this.snapshotDirty;
      this.snapshotDirty = false;
      const takenLines =
        this.pendingEventLines.length > 0
          ? this.pendingEventLines.splice(0, this.pendingEventLines.length)
          : [];
      let snapshotDone = false;
      let eventsDone = false;
      let activeTmpPath: string | null = null;

      try {
        if (!this.dirEnsured) {
          await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
          this.dirEnsured = true;
        }

        if (shouldWriteSnapshot && this.snapshotProvider !== null) {
          const snapshot = this.snapshotProvider();
          activeTmpPath = join(this.dataDir, `state.json.tmp.${process.pid}.${randomUUID().slice(0, 8)}`);
          const json = `${JSON.stringify(snapshot)}\n`;
          await writeFile(activeTmpPath, json, { encoding: 'utf8', mode: 0o600 });
          await renameWithRetry(activeTmpPath, this.statePath, 15);
          await chmod(this.statePath, 0o600).catch(() => undefined);
          activeTmpPath = null;
          snapshotDone = true;
        }

        if (takenLines.length > 0) {
          const payload = takenLines.join('');
          await this.rotateEventsIfNeeded(Buffer.byteLength(payload, 'utf8'));
          await appendFile(this.eventsPath, payload, { encoding: 'utf8', mode: 0o600 });
          await chmod(this.eventsPath, 0o600).catch(() => undefined);
          eventsDone = true;
        }
      } catch (err) {
        if (activeTmpPath) {
          await rm(activeTmpPath, { force: true }).catch(() => undefined);
        }
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          this.dirEnsured = false;
        }
        if (shouldWriteSnapshot && !snapshotDone) {
          this.snapshotDirty = true;
        }
        if (takenLines.length > 0 && !eventsDone) {
          this.pendingEventLines.unshift(...takenLines);
        }
        throw err;
      }
    }
  }
}
