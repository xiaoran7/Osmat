/**
 * SQLite error classification helpers for `ProductSqliteEngine`.
 * Author: Tanner
 */

const SQLITE_BUSY_CODE = 5;
const SQLITE_LOCKED_CODE = 6;
const SQLITE_POISON_BASE_CODES = new Set([18, 19, 20, 25]); // TOOBIG, CONSTRAINT, MISMATCH, RANGE
const TRANSIENT_LOCK_RE = /SQLITE_BUSY|SQLITE_LOCKED|database(?: table| schema)? is locked|database is busy/i;
const POISON_PILL_RE = /SQLITE_CONSTRAINT|SQLITE_MISMATCH|SQLITE_TOOBIG|SQLITE_RANGE|constraint failed|datatype mismatch|string or blob too big/i;

export class SqlitePermanentFlushError extends Error {
  readonly quarantined: readonly { label: string; error: string }[];

  constructor(message: string, quarantined: readonly { label: string; error: string }[]) {
    super(message);
    this.name = 'SqlitePermanentFlushError';
    this.quarantined = quarantined;
  }
}

function matchSqliteError(err: unknown, codes: readonly number[] | Set<number>, pattern: RegExp): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && pattern.test(err);
  }
  const e = err as { errcode?: unknown; errstr?: unknown; code?: unknown; message?: unknown };
  if (typeof e.errcode === 'number') {
    const base = e.errcode & 0xff;
    if (codes instanceof Set ? codes.has(base) : codes.includes(base)) return true;
  }
  return (
    (typeof e.errstr === 'string' && pattern.test(e.errstr)) ||
    (typeof e.code === 'string' && pattern.test(e.code)) ||
    (typeof e.message === 'string' && pattern.test(e.message))
  );
}

export function isTransientSqliteError(err: unknown): boolean {
  return matchSqliteError(err, [SQLITE_BUSY_CODE, SQLITE_LOCKED_CODE], TRANSIENT_LOCK_RE);
}

export function isPoisonPillSqliteError(err: unknown): boolean {
  return matchSqliteError(err, SQLITE_POISON_BASE_CODES, POISON_PILL_RE);
}
