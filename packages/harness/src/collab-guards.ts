/**
 * Pure Isomorphic Multi-Agent Anti-Conflict Guardrails (`collab-guards.ts`).
 * - WriteScope glob matching & protected hotspot guard
 * - Static scope overlap detection for dual-track dispatch
 * - Destructive Git command guard (mode-aware: `readonly` / `scoped_shared` / `isolated_worktree`)
 * - Intent-CAS anti-revert feedback & KV-cache-safe tail `system_delta` formatter
 * - Mitchell Hashimoto OSC 7501 Program Status Protocol parser (pure UTF-8, zero `node:*`)
 * Author: Tanner
 */
import type {
  ArbiterConflictCode,
  CollabDispatchMode,
  CollabRecommendation,
  CollabWriteLease,
  FileChangeLedgerEntry,
  OscBlockedKind,
  OscProgramStatus,
  OscProgramStatusState,
  WorkspaceDecisionRecord,
  WriteScopeSpec,
} from '@osmat/protocol';
import { detectShellMutationGuard } from './collab-shell-guard.js';

export const DEFAULT_PROTECTED_HOTSPOTS: readonly string[] = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'CHANGELOG.md',
  'Cargo.toml',
  'Cargo.lock',
  'packages/protocol/**',
  'apps/web/src/App.tsx',
  'apps/web/src/main.tsx',
];

export function normalizeCollabRelPath(raw: string): string {
  const slashed = (raw ?? '').trim().replaceAll('\\', '/');
  if (!slashed || slashed.includes('\0') || slashed.startsWith('/')) return '';
  const stack: string[] = [];
  for (const seg of slashed.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return '';
      stack.pop();
      continue;
    }
    if (stack.length === 0 && /^[a-z]:/i.test(seg)) return '';
    stack.push(seg);
  }
  return stack.join('/');
}

// A wildcard can span several directories. Never cancel it with a parent segment.
export function normalizeCollabGlob(raw: string): string {
  const parts = raw.trim().replaceAll('\\', '/').split('/');
  const firstWildcard = parts.findIndex(isWildcardPattern);
  if (firstWildcard >= 0 && parts.indexOf('..', firstWildcard) >= 0) return '';
  return normalizeCollabRelPath(raw);
}

function isWildcardPattern(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?');
}

export function compileCollabGlob(pattern: string): RegExp {
  const norm = normalizeCollabGlob(pattern);
  if (!norm) return /^(?!)/;
  if (norm === '*' || norm === '**') {
    return /^.*$/;
  }
  let regex = '^';
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.+/)?';
          i += 3;
        } else {
          regex += '.*';
          i += 2;
        }
      } else {
        regex += '[^/]*';
        i += 1;
      }
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchesCollabGlob(relPath: string, pattern: string, caseInsensitive = false): boolean {
  const normPath = normalizeCollabRelPath(relPath);
  const normPattern = normalizeCollabGlob(pattern);
  if (!normPath || !normPattern) return false;
  const effectivePath = caseInsensitive ? normPath.toLowerCase() : normPath;
  const effectivePattern = caseInsensitive ? normPattern.toLowerCase() : normPattern;
  if (!isWildcardPattern(effectivePattern)) {
    return effectivePath === effectivePattern || effectivePath.startsWith(`${effectivePattern}/`);
  }
  return compileCollabGlob(effectivePattern).test(effectivePath);
}

function extractStaticPrefix(pattern: string): string | null {
  const norm = normalizeCollabGlob(pattern).toLowerCase();
  if (!norm) return null;
  const wildcardIdx = norm.search(/[*?]/);
  if (wildcardIdx === -1) return norm;
  const before = norm.slice(0, wildcardIdx).replace(/\/+$/, '');
  const lastSlash = before.lastIndexOf('/');
  if (wildcardIdx > 0 && norm[wildcardIdx - 1] === '/') return before;
  return lastSlash === -1 ? '' : before.slice(0, lastSlash);
}

function prefixesOverlap(a: string, b: string): boolean {
  if (!a || !b) return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

export function doWriteScopesOverlap(a: WriteScopeSpec, b: WriteScopeSpec): boolean {
  if (a.allowGlobs.length === 0 || b.allowGlobs.length === 0) return false;
  for (const pa of a.allowGlobs) {
    const preA = extractStaticPrefix(pa);
    if (preA === null) continue;
    for (const pb of b.allowGlobs) {
      const preB = extractStaticPrefix(pb);
      if (preB !== null && prefixesOverlap(preA, preB)) return true;
    }
  }
  return false;
}

export function evaluateWriteScope(
  relPath: string,
  scope: WriteScopeSpec,
  defaultHotspots: readonly string[] = DEFAULT_PROTECTED_HOTSPOTS,
  caseInsensitive = false,
): { allowed: boolean; code?: 'OUT_OF_SCOPE' | 'HOTSPOT_PROTECTED'; reason?: string } {
  const normPath = normalizeCollabRelPath(relPath);
  if (!normPath) {
    return { allowed: false, code: 'OUT_OF_SCOPE', reason: 'Target relative path is empty.' };
  }
  if (!scope.allowGlobs || scope.allowGlobs.length === 0) {
    return {
      allowed: false,
      code: 'OUT_OF_SCOPE',
      reason: `Write scope is empty; "${normPath}" cannot be modified without an explicit allowGlob.`,
    };
  }

  const matchedAllowed = scope.allowGlobs.filter((pat) => matchesCollabGlob(normPath, pat, caseInsensitive));
  if (matchedAllowed.length === 0) {
    return {
      allowed: false,
      code: 'OUT_OF_SCOPE',
      reason: `File "${normPath}" is outside this run's writeScope (${scope.allowGlobs.join(', ')}).`,
    };
  }

  const hotspots = scope.protectedHotspots ?? defaultHotspots;
  if (!scope.allowHotspots && hotspots.length > 0) {
    const hitHotspot = hotspots.find((h) => matchesCollabGlob(normPath, h, caseInsensitive));
    if (hitHotspot) {
      // Allow ONLY when the caller explicitly named the exact non-wildcard file in allowGlobs
      const explicitlyPinned = matchedAllowed.some((pat) => {
        const clean = normalizeCollabGlob(pat);
        if (isWildcardPattern(clean)) return false;
        return caseInsensitive ? clean.toLowerCase() === normPath.toLowerCase() : clean === normPath;
      });
      if (!explicitlyPinned) {
        return {
          allowed: false,
          code: 'HOTSPOT_PROTECTED',
          reason: `File "${normPath}" matches protected hotspot "${hitHotspot}". Propose changes to the integrator or explicitly claim this hotspot.`,
        };
      }
    }
  }

  return { allowed: true };
}

const READONLY_GIT_MUTATION_RE =
  /\bgit\b(?:\s+-[cC]\s+\S+)*\s+(?:add|commit|push|reset|checkout|switch|restore|clean|stash|merge|rebase|cherry-pick|revert|rm|mv|apply|am|pull|tag|branch\s+-[dDmM])\b/i;

const SHARED_DESTRUCTIVE_GIT_RULES: ReadonlyArray<{ id: string; re: RegExp; reason: string }> = [
  {
    id: 'git_reset',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+reset\b/i,
    reason: 'git reset is forbidden in shared working-tree mode because it rewinds or discards sibling agents\' edits.',
  },
  {
    id: 'git_checkout_discard_or_switch',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+checkout\b(?!\s+--help\b)/i,
    reason: 'git checkout is forbidden in shared working-tree mode because it overwrites files or switches branches under active agents.',
  },
  {
    id: 'git_switch',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+switch\b/i,
    reason: 'git switch is forbidden in shared working-tree mode; use an isolated worktree slot instead.',
  },
  {
    id: 'git_restore',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+restore\b/i,
    reason: 'git restore is forbidden in shared working-tree mode because it can revert sibling agents\' uncommitted changes.',
  },
  {
    id: 'git_stash',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+stash\b(?!\s+(?:list|show)\b)/i,
    reason: 'git stash mutates the entire working tree and would wipe other parallel agents\' changes.',
  },
  {
    id: 'git_clean',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+clean\b/i,
    reason: 'git clean deletes untracked files created by concurrent agents.',
  },
  {
    id: 'git_add_all',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+add\b(?:[^;&|\n]*?)\s+(?:-A(?=\s|$|[;&|])|--all(?=\s|$|[;&|])|\.(?=\s|$|[;&|]))/i,
    reason: 'git add -A / git add . stages unrelated edits from other agents; stage only your own modified file paths.',
  },
  {
    id: 'git_commit_all',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+commit\b(?:[^;&|\n]*?)\s+(?:-[a-zA-Z]*a[a-zA-Z]*(?=\s|$|[;&|'"])|--all(?=\s|$|[;&|]))/i,
    reason: 'git commit -a/--all commits sibling agents\' uncommitted changes; stage only owned paths.',
  },
  {
    id: 'git_history_rewrite',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+(?:rebase|merge|pull|cherry-pick)\b/i,
    reason: 'git rebase/merge/pull is forbidden while multiple agents share one working tree; use Osmat Merge Queue.',
  },
];

const WORKTREE_MAIN_MUTATION_RULES: ReadonlyArray<{ id: string; re: RegExp; reason: string }> = [
  {
    id: 'git_push_from_slot',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+push\b/i,
    reason: 'Worktree slot workers may not push directly; finish changes and submit via Osmat sequential Merge Queue.',
  },
  {
    id: 'git_switch_main_from_slot',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+(?:checkout|switch)\s+(?:main|master)\b/i,
    reason: 'Worktree slot workers must remain on their isolated slot branch instead of switching to main/master.',
  },
  {
    id: 'git_delete_main_branch',
    re: /\bgit\b(?:\s+-[cC]\s+\S+)*\s+branch\s+-[dD]\s+(?:main|master)\b/i,
    reason: 'Deleting main/master from a worktree slot is forbidden.',
  },
];

export function detectDestructiveGitCommand(
  command: string,
  mode: CollabDispatchMode,
  writeScope?: WriteScopeSpec,
  cwd?: string,
): { blocked: boolean; code?: ArbiterConflictCode; matchedRule?: string; reason?: string } {
  const clean = (command ?? '').trim();
  if (!clean) return { blocked: false };

  const hasGit = /\bgit\b/i.test(clean);

  if (mode === 'readonly') {
    if (hasGit && READONLY_GIT_MUTATION_RE.test(clean)) {
      return {
        blocked: true,
        code: 'DESTRUCTIVE_GIT_BLOCKED',
        matchedRule: 'readonly_git_mutation',
        reason: 'This agent is running in readonly mode; mutating git commands are blocked.',
      };
    }
    return detectShellMutationGuard(clean, mode, writeScope, evaluateWriteScope, 0, cwd);
  }

  if (mode === 'scoped_shared') {
    if (hasGit) {
      for (const rule of SHARED_DESTRUCTIVE_GIT_RULES) {
        if (rule.re.test(clean)) {
          return { blocked: true, code: 'DESTRUCTIVE_GIT_BLOCKED', matchedRule: rule.id, reason: rule.reason };
        }
      }
    }
    return detectShellMutationGuard(clean, mode, writeScope, evaluateWriteScope, 0, cwd);
  }

  if (!hasGit) return { blocked: false };
  for (const rule of WORKTREE_MAIN_MUTATION_RULES) {
    if (rule.re.test(clean)) {
      return { blocked: true, code: 'DESTRUCTIVE_GIT_BLOCKED', matchedRule: rule.id, reason: rule.reason };
    }
  }
  return { blocked: false };
}

export function formatStaleConflictFeedback(
  relPath: string,
  recentEntries: readonly FileChangeLedgerEntry[],
  currentDiskHash?: string,
): string {
  const norm = normalizeCollabRelPath(relPath);
  const latest = recentEntries.slice(0, 3);
  if (latest.length === 0) {
    return [
      `BLOCKED (STALE_READ_CONFLICT): "${norm}" changed on disk since your last read${currentDiskHash ? ` (current hash: ${currentDiskHash})` : ''}.`,
      'Action required: Re-read the latest file content first and merge your edit without reverting recent changes.',
    ].join('\n');
  }

  const lines = [
    `BLOCKED (STALE_READ_CONFLICT): "${norm}" was modified by another agent after your last read${currentDiskHash ? ` (current hash: ${currentDiskHash})` : ''}.`,
    'Recent intentional edits to preserve:',
  ];
  for (const entry of latest) {
    const stat = `+${entry.additions}/-${entry.deletions}`;
    const summaryPart = entry.changedSummary ? ` | ${entry.changedSummary}` : '';
    lines.push(
      `- [${entry.authorLabel} · ${entry.taskTitle}] (${stat}${summaryPart}) Intent: ${entry.intentSummary || 'Not specified'}`,
    );
  }
  lines.push(
    'Action required: Call read_file to inspect the latest version and apply your edit while PRESERVING the sibling agent\'s intentional changes. Reverting their work is forbidden.',
  );
  return lines.join('\n');
}

export function formatWorkspaceDecisionsDelta(
  decisions: readonly WorkspaceDecisionRecord[],
  activeLeases: readonly CollabWriteLease[] = [],
  maxItems = 12,
): string {
  const pinned = decisions.filter((d) => d.doNotRevert).slice(0, maxItems);
  const activeLines = activeLeases.slice(0, 6);
  if (pinned.length === 0 && activeLines.length === 0) return '';

  const parts: string[] = ['[Osmat Workspace Coordination Guard — Append-Only Context]'];
  if (activeLines.length > 0) {
    parts.push('Active parallel agents on this repo (do NOT clobber or revert their work):');
    for (const lease of activeLines) {
      const scope = lease.writeScope.allowGlobs.join(', ') || '(none)';
      parts.push(`- ${lease.agentLabel} (${lease.mode}) "${lease.taskTitle}" scope=[${scope}] intent: ${lease.intentSummary}`);
    }
  }
  if (pinned.length > 0) {
    parts.push('Confirmed workspace decisions (DO NOT REVERT unless user explicitly instructs):');
    for (const dec of pinned) {
      const scope = dec.scopeGlobs.length > 0 ? ` [${dec.scopeGlobs.join(', ')}]` : '';
      parts.push(`- ${dec.summary}${scope}`);
    }
  }
  return parts.join('\n');
}

export function recommendCollabDispatchMode(params: {
  isGitRepo: boolean;
  activeWriteLeases: readonly CollabWriteLease[];
  requestedScope?: WriteScopeSpec;
  preferredMode?: CollabDispatchMode;
}): CollabRecommendation {
  const writers = params.activeWriteLeases.filter((l) => l.mode !== 'readonly');
  if (params.preferredMode === 'readonly') {
    return {
      recommendedMode: 'readonly',
      reason: 'Read-only inspection requested; safe for unrestricted concurrency.',
      activeWriterCount: writers.length,
      conflictingRunIds: [],
    };
  }
  if (writers.length === 0) {
    return {
      recommendedMode: 'scoped_shared',
      reason: 'No other active writers on this repository; safe to run directly in the main workspace.',
      activeWriterCount: 0,
      conflictingRunIds: [],
    };
  }

  const overlapping = params.requestedScope
    ? writers.filter((w) => w.mode === 'scoped_shared' && doWriteScopesOverlap(w.writeScope, params.requestedScope!))
    : writers.filter((w) => w.mode === 'scoped_shared');

  if (
    params.preferredMode === 'scoped_shared' &&
    params.requestedScope &&
    params.requestedScope.allowGlobs.length > 0 &&
    overlapping.length === 0
  ) {
    return {
      recommendedMode: 'scoped_shared',
      reason: 'Requested writeScope is disjoint from active shared-tree leases; allowed on fast shared track with Intent-CAS.',
      activeWriterCount: writers.length,
      conflictingRunIds: [],
    };
  }

  if (params.isGitRepo) {
    return {
      recommendedMode: 'isolated_worktree',
      reason:
        overlapping.length > 0
          ? `${overlapping.length} active writer(s) overlap or occupy the main workspace; isolated Git Worktree prevents clobbering and ping-pong reverts.`
          : `${writers.length} active writer(s) detected on this repo; isolated Git Worktree keeps tests and working tree clean.`,
      activeWriterCount: writers.length,
      conflictingRunIds: overlapping.map((w) => w.runId),
    };
  }

  return {
    recommendedMode: 'scoped_shared',
    reason: 'Directory is not a Git repository; enforcing scoped_shared Intent-CAS guardrails.',
    activeWriterCount: writers.length,
    conflictingRunIds: overlapping.map((w) => w.runId),
  };
}

const OSC_7501_VALID_STATES = new Set<OscProgramStatusState>(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
const OSC_7501_VALID_KINDS = new Set<OscBlockedKind>(['permission', 'question', 'auth']);
const OSC_7501_MAX_BYTES = 4096;

function decodeBase64Utf8Strict(b64: string, maxDecodedBytes: number): string | null {
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return null;
  try {
    const bin = atob(b64);
    if (bin.length > maxDecodedBytes) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // Spec forbids control characters inside decoded title/msg
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

/**
 * Parses a single OSC 7501 (Program Status Protocol) payload or full escape sequence.
 * Drops malformed or oversized frames fail-closed per spec.
 */
export function parseOsc7501Status(rawInput: string): OscProgramStatus | null {
  if (typeof rawInput !== 'string' || rawInput.length === 0) return null;
  if (new TextEncoder().encode(rawInput).byteLength > OSC_7501_MAX_BYTES) return null;

  let body = rawInput;
  const prefixMatch = /^\x1b\]7501;([\s\S]*?)(?:\x1b\\|\x07)$/.exec(body);
  if (prefixMatch) {
    body = prefixMatch[1]!;
  } else if (body.startsWith('7501;')) {
    body = body.slice(5);
  }
  if (!body || body === '?') return null;

  const pairs = body.split(':');
  let state: OscProgramStatusState | undefined;
  let kind: OscBlockedKind | undefined;
  let progress: number | undefined;
  let id: string | undefined;
  let app: string | undefined;
  let title: string | undefined;
  let msg: string | undefined;

  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq <= 0) return null;
    const key = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (!val) return null;

    if (key === 'state') {
      if (!OSC_7501_VALID_STATES.has(val as OscProgramStatusState)) return null;
      state = val as OscProgramStatusState;
    } else if (key === 'kind') {
      if (!OSC_7501_VALID_KINDS.has(val as OscBlockedKind)) return null;
      kind = val as OscBlockedKind;
    } else if (key === 'progress') {
      if (!/^\d{1,3}$/.test(val)) return null;
      const num = Number.parseInt(val, 10);
      if (num < 0 || num > 100) return null;
      progress = num;
    } else if (key === 'id') {
      if (val.length > 128 || val.split('/').length > 8 || /[^A-Za-z0-9._/-]/.test(val)) return null;
      id = val;
    } else if (key === 'app') {
      if (val.length < 1 || val.length > 32 || /[^A-Za-z0-9._-]/.test(val)) return null;
      app = val;
    } else if (key === 'title') {
      const decoded = decodeBase64Utf8Strict(val, 192);
      if (decoded === null) return null;
      title = decoded;
    } else if (key === 'msg') {
      const decoded = decodeBase64Utf8Strict(val, 2048);
      if (decoded === null) return null;
      msg = decoded;
    }
  }

  if (!state) return null;
  if (kind && state !== 'blocked') return null;
  if (progress !== undefined && state !== 'working' && state !== 'blocked') return null;

  return {
    state,
    ...(kind ? { kind } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(id ? { id } : {}),
    ...(app ? { app } : {}),
    ...(title ? { title } : {}),
    ...(msg ? { msg } : {}),
  };
}
