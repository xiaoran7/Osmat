/**
 * Shared disk persistence primitives for Osmat server stores:
 * - Debounced single-flight async drain scheduling with exponential retry backoff
 * - Transient-lock atomic rename retries (EPERM / EACCES / EBUSY)
 * - Strict JSON file loading with idempotent corrupt-file backup preservation
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const DEFAULT_WARN_THROTTLE_MS = 5_000;

export interface AsyncDrainSchedulerOptions {
  debounceMs: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  warnThrottleMs?: number;
  logPrefix: string;
  hasPending: () => boolean;
  drain: () => Promise<void>;
}

/**
 * Single-flight debounced async drain scheduler with exponential retry backoff.
 * - Background mutations coalesce under `debounceMs` unless a retry backoff timer is active.
 * - Background failures cancel any pending debounce timer and arm exponential retry backoff.
 * - Explicit `flush()` clears both timers, runs immediately, and re-arms retry backoff if its own drain fails (fail-fast to caller).
 */
export class AsyncDrainScheduler {
  private readonly debounceMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly warnThrottleMs: number;
  private readonly logPrefix: string;
  private readonly hasPending: () => boolean;
  private readonly drain: () => Promise<void>;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private drainPromise: Promise<void> | null = null;
  private consecutiveFailures = 0;
  private lastWarnAt = 0;

  constructor(options: AsyncDrainSchedulerOptions) {
    this.debounceMs = Math.max(0, options.debounceMs);
    this.retryBaseMs = Math.max(1, options.retryBaseMs ?? Math.max(this.debounceMs, 200));
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? 10_000);
    this.warnThrottleMs = Math.max(0, options.warnThrottleMs ?? DEFAULT_WARN_THROTTLE_MS);
    this.logPrefix = options.logPrefix;
    this.hasPending = options.hasPending;
    this.drain = options.drain;
  }

  schedule(): void {
    if (this.debounceTimer !== null || this.retryTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.triggerBackgroundDrain();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  async flush(): Promise<void> {
    this.clearDebounceTimer();
    this.clearRetryTimer();
    while (this.drainPromise !== null || this.hasPending()) {
      const ownsDrain = this.drainPromise === null;
      try {
        await this.startDrain();
      } catch (err) {
        if (ownsDrain) this.handleDrainFailure(err);
        throw err;
      }
    }
  }

  private triggerBackgroundDrain(): void {
    if (this.drainPromise !== null || this.retryTimer !== null) return;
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
    if (now - this.lastWarnAt >= this.warnThrottleMs) {
      this.lastWarnAt = now;
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `${this.logPrefix} (attempt ${this.consecutiveFailures}, retrying in ${delayMs}ms): ${detail}`,
      );
    }
    if (this.hasPending()) {
      this.armRetry(delayMs);
    }
  }

  private armRetry(delayMs: number): void {
    if (this.retryTimer !== null) return;
    this.clearDebounceTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.triggerBackgroundDrain();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private clearDebounceTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private startDrain(): Promise<void> {
    if (this.drainPromise === null) {
      this.drainPromise = this.runDrain().finally(() => {
        this.drainPromise = null;
      });
    }
    return this.drainPromise;
  }

  private async runDrain(): Promise<void> {
    await this.drain();
    this.consecutiveFailures = 0;
    this.clearRetryTimer();
  }
}

export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  delayStepMs = 15,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await rename(fromPath, toPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if ((code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') && attempt < 3) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, delayStepMs * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
}

export class CorruptJsonFileError extends Error {
  readonly filePath: string;
  readonly backupPath: string | null;
  readonly reason: string;

  constructor(filePath: string, reason: string, backupPath: string | null) {
    const location = backupPath
      ? `backup preserved at ${backupPath}; repair or remove ${filePath} before restarting`
      : `backup failed; original file left intact; repair or remove ${filePath} before restarting`;
    super(`Corrupt JSON file ${filePath} (${reason}); ${location}`);
    this.name = 'CorruptJsonFileError';
    this.filePath = filePath;
    this.backupPath = backupPath;
    this.reason = reason;
  }
}

function findMatchingCorruptBackup(filePath: string, srcBuf: Buffer): string | null {
  const dir = dirname(filePath);
  const prefix = `${basename(filePath)}.corrupt.`;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .sort()
    .reverse();
  for (const name of candidates) {
    const candidatePath = join(dir, name);
    try {
      const st = statSync(candidatePath);
      if (!st.isFile() || st.size !== srcBuf.length) continue;
      if (Buffer.compare(readFileSync(candidatePath), srcBuf) === 0) {
        return candidatePath;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function preserveCorruptJsonBackup(filePath: string, reason: string, label?: string): string | null {
  const tag = label || filePath;
  let srcBuf: Buffer;
  try {
    srcBuf = readFileSync(filePath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[product-store-io] Failed to back up corrupt ${tag} (${reason}); leaving original intact: ${detail}`);
    return null;
  }
  const existingBackup = findMatchingCorruptBackup(filePath, srcBuf);
  if (existingBackup) {
    try { chmodSync(existingBackup, 0o600); } catch { /* ignore */ }
    console.warn(`[product-store-io] Corrupt ${tag} (${reason}) still pending recovery; existing backup at ${existingBackup}`);
    return existingBackup;
  }
  const baseBackupPath = `${filePath}.corrupt.${Date.now()}.bak`;
  const backupPath = existsSync(baseBackupPath)
    ? `${filePath}.corrupt.${Date.now()}.${randomUUID().slice(0, 8)}.bak`
    : baseBackupPath;
  try {
    writeFileSync(backupPath, srcBuf, { mode: 0o600, flag: 'wx' });
    try { chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    console.warn(`[product-store-io] Preserved backup of corrupt ${tag} (${reason}) at ${backupPath}; original kept until repaired or removed`);
    return backupPath;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[product-store-io] Failed to back up corrupt ${tag} (${reason}); leaving original intact: ${detail}`);
    return null;
  }
}

export type StrictJsonValidator<T> = (parsed: unknown) => { ok: true; value: T } | { ok: false; reason: string };

export const validatePlainJsonObject: StrictJsonValidator<Record<string, unknown>> = (parsed) =>
  parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? { ok: true, value: parsed as Record<string, unknown> }
    : { ok: false, reason: 'expected JSON object' };

export function parseStrictJsonText<T>(
  raw: string,
  filePath: string,
  validate: StrictJsonValidator<T>,
  label?: string,
): T {
  const trimmed = raw.trim();
  if (!trimmed) {
    const backupPath = preserveCorruptJsonBackup(filePath, 'empty file', label);
    throw new CorruptJsonFileError(filePath, 'empty file', backupPath);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const reason = `malformed JSON: ${detail}`;
    const backupPath = preserveCorruptJsonBackup(filePath, reason, label);
    throw new CorruptJsonFileError(filePath, reason, backupPath);
  }
  const checked = validate(parsed);
  if (!checked.ok) {
    const backupPath = preserveCorruptJsonBackup(filePath, checked.reason, label);
    throw new CorruptJsonFileError(filePath, checked.reason, backupPath);
  }
  return checked.value;
}

function handleReadJsonError(err: unknown, filePath: string, label?: string): null {
  if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
  const detail = err instanceof Error ? err.message : String(err);
  const reason = `unreadable file: ${detail}`;
  const backupPath = preserveCorruptJsonBackup(filePath, reason, label);
  throw new CorruptJsonFileError(filePath, reason, backupPath);
}

export function readJsonFileStrict<T>(
  filePath: string,
  validate: StrictJsonValidator<T>,
  label?: string,
): T | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    return handleReadJsonError(err, filePath, label);
  }
  return parseStrictJsonText(raw, filePath, validate, label);
}

export async function readJsonFileStrictAsync<T>(
  filePath: string,
  validate: StrictJsonValidator<T>,
  label?: string,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    return handleReadJsonError(err, filePath, label);
  }
  return parseStrictJsonText(raw, filePath, validate, label);
}
