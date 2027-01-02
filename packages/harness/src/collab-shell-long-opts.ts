/**
 * Pure Isomorphic GNU `getopt_long` Prefix Matcher (`collab-shell-long-opts.ts`).
 * - Resolves unambiguous long-option prefixes (e.g. `--in-pl`, `--exp=`, `--fil=`)
 *   against known GNU `sed` and GNU `gawk` long-option tables.
 * - Explicitly distinguishes `matched`, `ambiguous`, and `unknown` outcomes so
 *   mutation guards can fail closed without false positives on valid read-only flags.
 * - Zero `node:*` or DOM imports; runs identically on server, web, and mobile-bridge.
 * Author: Tanner
 */

export const SED_LONG_OPTIONS = [
  'in-place',
  'expression',
  'file',
  'line-length',
  'quiet',
  'silent',
  'regexp-extended',
  'posix',
  'separate',
  'unbuffered',
  'null-data',
  'zero-terminated',
  'follow-symlinks',
  'sandbox',
  'debug',
  'help',
  'version',
] as const;

export const GAWK_LONG_OPTIONS = [
  'file',
  'exec',
  'source',
  'include',
  'load',
  'field-separator',
  'assign',
  'bignum',
  'characters-as-bytes',
  'compat',
  'copyleft',
  'copyright',
  'csv',
  'debug',
  'dump-variables',
  'gen-pot',
  'help',
  'lint',
  'lint-old',
  'non-decimal-data',
  'no-optimize',
  'optimize',
  'persist',
  'posix',
  'pretty-print',
  'profile',
  're-interval',
  'sandbox',
  'traditional',
  'trace',
  'use-lc-numeric',
  'version',
] as const;

export const GAWK_FILE_WRITING_LONG_OPTIONS: ReadonlySet<string> = new Set([
  'dump-variables',
  'pretty-print',
  'profile',
  'gen-pot',
  'persist',
]);

export type GnuLongOptionMatch<T extends string = string> =
  | {
      status: 'matched';
      name: T;
      hasValue: boolean;
      value: string | undefined;
      valueOffset: number;
    }
  | {
      status: 'ambiguous' | 'unknown';
      rawName: string;
      hasValue: boolean;
      value: string | undefined;
      valueOffset: number;
    };

/**
 * Matches a GNU `--name[=value]` token (or bare `-W` `name[=value]` string) against
 * `options` using GNU `getopt_long` semantics: exact match wins, otherwise a unique
 * non-empty prefix matches; zero or multiple matches return `unknown` / `ambiguous`.
 */
export function matchGnuLongOption<T extends string>(
  rawOption: string,
  options: readonly T[],
  caseInsensitive = false,
): GnuLongOptionMatch<T> {
  const nameStart = rawOption.startsWith('--') ? 2 : 0;
  const eqIdx = rawOption.indexOf('=', nameStart);
  const rawName = eqIdx === -1 ? rawOption.slice(nameStart) : rawOption.slice(nameStart, eqIdx);
  const hasValue = eqIdx !== -1;
  const value = hasValue ? rawOption.slice(eqIdx + 1) : undefined;
  const valueOffset = hasValue ? eqIdx + 1 : rawOption.length;
  const optName = caseInsensitive ? rawName.toLowerCase() : rawName;

  if (!optName) {
    return { status: 'unknown', rawName, hasValue, value, valueOffset };
  }

  let prefixMatch: T | undefined;
  let matchCount = 0;
  for (const candidate of options) {
    if (candidate === optName) {
      return { status: 'matched', name: candidate, hasValue, value, valueOffset };
    }
    if (candidate.startsWith(optName)) {
      prefixMatch = candidate;
      matchCount += 1;
    }
  }

  if (matchCount === 1 && prefixMatch !== undefined) {
    return { status: 'matched', name: prefixMatch, hasValue, value, valueOffset };
  }
  return {
    status: matchCount > 1 ? 'ambiguous' : 'unknown',
    rawName,
    hasValue,
    value,
    valueOffset,
  };
}
