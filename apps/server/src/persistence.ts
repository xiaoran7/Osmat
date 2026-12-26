import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  HardwareApprovalRequest,
  InducedMobileSkill,
  OsmatDiyProfile,
  ParkedRunTicket,
} from '@osmat/protocol';
import type { OsmatHubEvent, StoredRunRecord } from './store.js';
import { CorruptJsonFileError, preserveCorruptJsonBackup } from './product-store-io.js';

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
const WARN_THROTTLE_MS = 5_000;

export interface OsmatDiskPersistenceOptions {
  debounceMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxEventsBytes?: number;
}

async function renameAtomically(tmpPath: string, targetPath: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 3) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 15 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

function parseSnapshotText(raw: string, filePath: string): PersistedHubSnapshot {
  const trimmed = raw.trim();
  if (!trimmed) {
    const backupPath = preserveCorruptJsonBackup(filePath, 'empty file', 'state.json');
    throw new CorruptJsonFileError(filePath, 'empty file', backupPath);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `malformed JSON: ${detail}`;
    const backupPath = preserveCorruptJsonBackup(filePath, reason, 'state.json');
    throw new CorruptJsonFileError(filePath, reason, backupPath);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const backupPath = preserveCorruptJsonBackup(filePath, 'expected JSON object', 'state.json');
    throw new CorruptJsonFileError(filePath, 'expected JSON object', backupPath);
  }
  return parsed as PersistedHubSnapshot;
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

  private readonly debounceMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly maxEventsBytes: number;
  private snapshotProvider: (() => PersistedHubSnapshot) | null = null;
  private snapshotDirty = false;
  private pendingEventLines: string[] = [];
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<void> | null = null;
  private dirEnsured = false;
  private consecutiveFailures = 0;
  private lastWarnAt = 0;

  constructor(dataDir: string, options: OsmatDiskPersistenceOptions = {}) {
    this.dataDir = resolve(dataDir);
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
    this.dirEnsured = true;
    this.statePath = join(this.dataDir, 'state.json');
    this.eventsPath = join(this.dataDir, 'events.jsonl');
    this.eventsBackupPath = `${this.eventsPath}.1`;
    this.debounceMs = Math.max(0, options.debounceMs ?? 60);
    this.retryBaseMs = Math.max(1, options.retryBaseMs ?? Math.max(this.debounceMs, 200));
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 10_000);
    this.maxEventsBytes = Math.max(1, options.maxEventsBytes ?? DEFAULT_MAX_EVENTS_BYTES);
  }

  bindSnapshotProvider(provider: () => PersistedHubSnapshot): void {
    this.snapshotProvider = provider;
  }

  loadSnapshot(): PersistedHubSnapshot | null {
    let raw: string;
    try {
      raw = readFileSync(this.statePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      const detail = err instanceof Error ? err.message : String(err);
      const reason = `unreadable file: ${detail}`;
      const backupPath = preserveCorruptJsonBackup(this.statePath, reason, 'state.json');
      throw new CorruptJsonFileError(this.statePath, reason, backupPath);
    }
    return parseSnapshotText(raw, this.statePath);
  }

  async loadSnapshotAsync(): Promise<PersistedHubSnapshot | null> {
    let raw: string;
    try {
      raw = await readFile(this.statePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      const detail = err instanceof Error ? err.message : String(err);
      const reason = `unreadable file: ${detail}`;
      const backupPath = preserveCorruptJsonBackup(this.statePath, reason, 'state.json');
      throw new CorruptJsonFileError(this.statePath, reason, backupPath);
    }
    return parseSnapshotText(raw, this.statePath);
  }

  scheduleSave(): void {
    this.snapshotDirty = true;
    this.armDebounce();
  }

  appendEvent(event: OsmatHubEvent): void {
    this.pendingEventLines.push(`${JSON.stringify(event)}\n`);
    this.armDebounce();
  }

  async flush(): Promise<void> {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.clearRetryTimer();
    while (this.drainPromise !== null || this.snapshotDirty || this.pendingEventLines.length > 0) {
      await this.startDrain();
    }
  }

  private armDebounce(): void {
    if (this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.triggerBackgroundDrain();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  private triggerBackgroundDrain(): void {
    if (this.drainPromise !== null) return;
    this.startDrain().catch((err) => {
      this.handleDrainFailure(err);
    });
  }

  private handleDrainFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    const delayMs = Math.min(
      this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.min(this.consecutiveFailures - 1, 10),
    );
    const now = Date.now();
    if (now - this.lastWarnAt >= WARN_THROTTLE_MS) {
      this.lastWarnAt = now;
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `[osmat] Disk persistence write failed (attempt ${this.consecutiveFailures}, retrying in ${delayMs}ms): ${detail}`,
      );
    }
    if (this.snapshotDirty || this.pendingEventLines.length > 0) {
      this.armRetry(delayMs);
    }
  }

  private armRetry(delayMs: number): void {
    if (this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.triggerBackgroundDrain();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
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
      await renameAtomically(this.eventsPath, this.eventsBackupPath);
    }
  }

  private startDrain(): Promise<void> {
    if (this.drainPromise === null) {
      this.drainPromise = this.drainLoop().finally(() => {
        this.drainPromise = null;
      });
    }
    return this.drainPromise;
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
          await renameAtomically(activeTmpPath, this.statePath);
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
    this.consecutiveFailures = 0;
    this.clearRetryTimer();
  }
}
