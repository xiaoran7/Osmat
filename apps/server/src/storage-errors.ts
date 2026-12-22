/**
 * Shared fail-fast storage corruption error & file quarantine helpers (`storage-errors.ts`).
 * Copies damaged SQLite or JSON storage files to `.corrupt.<timestamp>` with `0o600` permissions
 * before throwing a typed `StorageCorruptionError` so original bytes are never silently overwritten.
 * Author: Tanner
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync } from 'node:fs';

export type StorageCorruptionCode = 'sqlite_corrupt' | 'json_corrupt' | 'checkpoint_blob_corrupt';

export interface StorageCorruptionErrorOptions {
  code: StorageCorruptionCode;
  filePath: string;
  quarantinePath?: string;
  message?: string;
  cause?: unknown;
}

export class StorageCorruptionError extends Error {
  readonly code: StorageCorruptionCode;
  readonly filePath: string;
  readonly quarantinePath?: string;

  constructor(options: StorageCorruptionErrorOptions) {
    const backupHint = options.quarantinePath
      ? ` Quarantined backup saved to "${options.quarantinePath}".`
      : '';
    const msg =
      options.message ??
      `Storage corruption (${options.code}) in "${options.filePath}".${backupHint} Inspect the quarantined backup and repair or remove the damaged file before restarting.`;
    super(msg, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'StorageCorruptionError';
    this.code = options.code;
    this.filePath = options.filePath;
    if (options.quarantinePath) this.quarantinePath = options.quarantinePath;
  }
}

export function buildQuarantineTimestamp(now = new Date()): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

export function quarantineCorruptFile(filePath: string, timestamp = buildQuarantineTimestamp()): string | undefined {
  if (!existsSync(filePath)) return undefined;
  let target = `${filePath}.corrupt.${timestamp}`;
  if (existsSync(target)) {
    target = `${filePath}.corrupt.${timestamp}.${randomUUID().slice(0, 6)}`;
  }
  copyFileSync(filePath, target);
  try {
    chmodSync(target, 0o600);
  } catch { /* ignore on platforms without POSIX chmod */ }
  return target;
}

export function quarantineSqliteFiles(dbPath: string, timestamp = buildQuarantineTimestamp()): string | undefined {
  const mainBackup = quarantineCorruptFile(dbPath, timestamp);
  const walBackup = quarantineCorruptFile(`${dbPath}-wal`, timestamp);
  const shmBackup = quarantineCorruptFile(`${dbPath}-shm`, timestamp);
  return mainBackup ?? walBackup ?? shmBackup;
}

export function isSqliteCorruptionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown };
  if (e.errcode === 11 || e.errcode === 26) return true;
  const text = `${String(e.errstr ?? '')} ${String(e.message ?? '')}`;
  return /not a database|malformed|corrupt/i.test(text);
}

export function handleSqliteInitError(dbPath: string, err: unknown): never {
  if (err instanceof StorageCorruptionError) throw err;
  if (isSqliteCorruptionError(err)) {
    const existing =
      typeof (err as { __osmatQuarantinePath?: unknown } | null)?.__osmatQuarantinePath === 'string'
        ? (err as { __osmatQuarantinePath: string }).__osmatQuarantinePath
        : undefined;
    const quarantinePath = existing ?? quarantineSqliteFiles(dbPath);
    throw new StorageCorruptionError({
      code: 'sqlite_corrupt',
      filePath: dbPath,
      quarantinePath,
      cause: err,
    });
  }
  throw err;
}
