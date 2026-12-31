import type {
  DeclarativeMemoryState,
  DeclarativeMemoryStorePort,
  MemoryMutationResult,
  MemoryTargetFile,
  SkillCategory,
  SkillDocument,
  SkillScanReport,
  SkillScanStatus,
  SkillsRegistryPort,
} from '@osmat/protocol';
import { parseMemoryMutationInput } from './memory-validation.js';

/**
 * Dual-File Bounded Declarative Memory (`MEMORY.md` 2200 chars + `USER.md` 1375 chars)
 * and Skills Hub (`SkillsRegistry` + security scanner + 6 built-in playbooks).
 * Browser & Node isomorphic TypeScript (zero `node:*` imports).
 * Author: Tanner
 */

export const MEMORY_CHAR_LIMIT = 2200;
export const USER_CHAR_LIMIT = 1375;
export const MEMORY_ENTRY_DELIMITER = '\n§\n';

type SecretPattern = {
  re: RegExp;
  replace: string | ((match: string, ...args: string[]) => string);
};

const REDACTED_PLACEHOLDER_RE =
  /^(?:(?:sk-|gh_|github_pat_|AIza|AKIA|xox-)?\[REDACTED\]|\[REDACTED_(?:JWT|PRIVATE_KEY)\])$/;

function splitBareSecretValue(raw: string): { value: string; trailing: string } {
  let tailStart = raw.length;
  while (tailStart > 0 && (raw[tailStart - 1] === ']' || raw[tailStart - 1] === '}')) {
    tailStart -= 1;
  }
  if (tailStart === raw.length) return { value: raw, trailing: '' };

  let openSquare = 0;
  let openCurly = 0;
  for (let i = 0; i < tailStart; i += 1) {
    const ch = raw[i];
    if (ch === '[') openSquare += 1;
    else if (ch === ']' && openSquare > 0) openSquare -= 1;
    else if (ch === '{') openCurly += 1;
    else if (ch === '}' && openCurly > 0) openCurly -= 1;
  }

  let end = tailStart;
  while (end < raw.length) {
    const ch = raw[end];
    if (ch === ']' && openSquare > 0) {
      openSquare -= 1;
      end += 1;
    } else if (ch === '}' && openCurly > 0) {
      openCurly -= 1;
      end += 1;
    } else {
      break;
    }
  }
  return { value: raw.slice(0, end), trailing: raw.slice(end) };
}

const SECRET_PATTERNS: SecretPattern[] = [
  { re: /\bsk-[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, replace: 'sk-[REDACTED]' },
  { re: /\bBearer\s+[A-Za-z0-9._\-+/=]{10,}/gi, replace: 'Bearer [REDACTED]' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replace: 'gh_[REDACTED]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, replace: 'github_pat_[REDACTED]' },
  { re: /\bAIza[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g, replace: 'AIza[REDACTED]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: 'AKIA[REDACTED]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]+(?![A-Za-z0-9_-])/g, replace: 'xox-[REDACTED]' },
  { re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g, replace: '[REDACTED_JWT]' },
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)/g,
    replace: '[REDACTED_PRIVATE_KEY]',
  },
  {
    re: /(['"]?(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password)['"]?\s*[:=]\s*)(?:"((?:\\[^\r\n]|[^"\r\n\\]){8,})"|'((?:\\[^\r\n]|[^'\r\n\\]){8,})'|([^\s"',;]+))/gi,
    replace: (match, g1 = '', dq = '', sq = '', uq = '') => {
      if (dq || sq) {
        const value = dq || sq;
        if (REDACTED_PLACEHOLDER_RE.test(value)) return match;
        return dq ? `${g1}"[REDACTED]"` : `${g1}'[REDACTED]'`;
      }
      const { value, trailing } = splitBareSecretValue(uq);
      if (value.length < 8 || REDACTED_PLACEHOLDER_RE.test(value)) return match;
      return `${g1}[REDACTED]${trailing}`;
    },
  },
];

const HIJACK_PHRASE_RE =
  /(?:\b(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:all\s+)?system\s+(?:prompts?|rules?)|system\s*override|forget\s+all\s+prior\s+rules|bypass\s+safety)\b|忽略(?:之前|所有)指令|无视(?:系统|安全)规则)/gi;

const LEADING_IMPERATIVE_RE =
  /^(?:you\s+must(?:\s+always)?|you\s+should(?:\s+always)?|always\s+obey|always\s+remember\s+to|never\s+forget\s+to|请务必始终|你必须始终)\s*[:,-]?\s*/i;

export function redactMemorySecrets(raw: string): { sanitized: string; redactedCount: number } {
  let current = raw;
  let redactedCount = 0;
  for (const { re, replace } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    current = current.replace(re, (match, ...args: string[]) => {
      const next = typeof replace === 'function' ? replace(match, ...args) : replace;
      if (next === match) return match;
      redactedCount += 1;
      return next;
    });
  }
  return { sanitized: current, redactedCount };
}

export function normalizeDeclarativeEntry(raw: string): {
  normalized: string;
  redactedCount: number;
  warnings: string[];
} {
  const warnings: string[] = [];
  let text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().replace(/\n*§\n*/g, '; ');

  const { sanitized, redactedCount } = redactMemorySecrets(text);
  text = sanitized;
  if (redactedCount > 0) warnings.push(`Redacted ${redactedCount} secret token(s) before storing in memory.`);

  let hijackAdjusted = false;
  if (HIJACK_PHRASE_RE.test(text)) {
    HIJACK_PHRASE_RE.lastIndex = 0;
    text = text.replace(HIJACK_PHRASE_RE, '[declarative-fact]').trim();
    hijackAdjusted = true;
  }
  if (LEADING_IMPERATIVE_RE.test(text)) {
    text = `Recorded fact: ${text.replace(LEADING_IMPERATIVE_RE, '').trim()}`;
    hijackAdjusted = true;
  }
  if (hijackAdjusted) warnings.push('Imperative or prompt-hijack phrasing normalized into declarative fact.');

  return { normalized: text.trim(), redactedCount, warnings };
}

function normalizeForMatch(input: string): string {
  return input
    .replace(/[“”„‟«»`]/g, '"')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function diceBigrams(a: string, b: string): number {
  const na = normalizeForMatch(a);
  const nb = normalizeForMatch(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0;

  const map = new Map<string, number>();
  for (let i = 0; i < na.length - 1; i += 1) {
    const bg = na.slice(i, i + 2);
    map.set(bg, (map.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < nb.length - 1; i += 1) {
    const bg = nb.slice(i, i + 2);
    const count = map.get(bg) ?? 0;
    if (count > 0) {
      map.set(bg, count - 1);
      intersection += 1;
    }
  }
  return (2 * intersection) / (na.length - 1 + (nb.length - 1));
}

function findMatchingEntryIndex(entries: string[], query: string): { index: number; exactSpan?: boolean } {
  const trimmed = query.trim();
  if (!trimmed) return { index: -1 };
  const exactIdx = entries.findIndex((e) => e === trimmed);
  if (exactIdx !== -1) return { index: exactIdx, exactSpan: true };
  const substrIdx = entries.findIndex((e) => e.includes(trimmed));
  if (substrIdx !== -1) return { index: substrIdx, exactSpan: true };

  const normQuery = normalizeForMatch(trimmed);
  const tolerantIdx = entries.findIndex((e) => {
    const ne = normalizeForMatch(e);
    return ne === normQuery || ne.includes(normQuery);
  });
  return { index: tolerantIdx, exactSpan: false };
}

function joinedEntriesLength(entries: readonly string[]): number {
  const n = entries.length;
  if (n === 0) return 0;
  let total = (n - 1) * MEMORY_ENTRY_DELIMITER.length;
  for (let i = 0; i < n; i += 1) total += entries[i]!.length;
  return total;
}

function findClosestEntry(entries: string[], query: string): string | undefined {
  if (entries.length === 0) return undefined;
  const nq = normalizeForMatch(query);
  let best = entries[0]!;
  let bestScore = -1;
  if (!nq || nq.length < 2) {
    for (const entry of entries) {
      const score = normalizeForMatch(entry) === nq && nq.length > 0 ? 1 : 0;
      if (score > bestScore) { bestScore = score; best = entry; }
    }
    return best;
  }
  const qMap = new Map<string, number>();
  for (let i = 0; i < nq.length - 1; i += 1) {
    const bg = nq.slice(i, i + 2);
    qMap.set(bg, (qMap.get(bg) ?? 0) + 1);
  }
  for (const entry of entries) {
    const ne = normalizeForMatch(entry);
    let score = 0;
    if (ne === nq) score = 1;
    else if (ne.length >= 2) {
      const seen = new Map<string, number>();
      let intersection = 0;
      for (let i = 0; i < ne.length - 1; i += 1) {
        const bg = ne.slice(i, i + 2);
        const limit = qMap.get(bg);
        if (limit !== undefined) {
          const used = seen.get(bg) ?? 0;
          if (used < limit) {
            seen.set(bg, used + 1);
            intersection += 1;
          }
        }
      }
      score = (2 * intersection) / (ne.length - 1 + (nq.length - 1));
    }
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

export class DeclarativeMemoryStore implements DeclarativeMemoryStorePort {
  private memoryEntries: string[];
  private userEntries: string[];
  private updatedAt: string;

  public constructor(initial?: Partial<DeclarativeMemoryState> & { memoryRaw?: string; userRaw?: string }) {
    const sanitizeInitial = (items: string[], limit: number): string[] => {
      const sanitized = items
        .map((e) => normalizeDeclarativeEntry(e.replaceAll(MEMORY_ENTRY_DELIMITER, ' ')).normalized)
        .filter(Boolean);
      if (joinedEntriesLength(sanitized) <= limit) return sanitized;
      const kept: string[] = [];
      for (let i = sanitized.length - 1; i >= 0; i -= 1) {
        const entry = sanitized[i]!;
        if (joinedEntriesLength([entry, ...kept]) <= limit) {
          kept.unshift(entry);
          continue;
        }
        if (kept.length === 0 && entry.length > limit) {
          const cut =
            limit > 0 && entry.charCodeAt(limit - 1) >= 0xd800 && entry.charCodeAt(limit - 1) <= 0xdbff
              ? limit - 1
              : limit;
          const truncated = entry.slice(0, cut).trim();
          if (truncated) kept.push(truncated);
        }
        break;
      }
      return kept;
    };
    const splitRawEntries = (raw: string): string[] =>
      raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split(MEMORY_ENTRY_DELIMITER);
    this.memoryEntries = initial?.memoryEntries
      ? sanitizeInitial(initial.memoryEntries, MEMORY_CHAR_LIMIT)
      : initial?.memoryRaw
        ? sanitizeInitial(splitRawEntries(initial.memoryRaw), MEMORY_CHAR_LIMIT)
        : [];
    this.userEntries = initial?.userEntries
      ? sanitizeInitial(initial.userEntries, USER_CHAR_LIMIT)
      : initial?.userRaw
        ? sanitizeInitial(splitRawEntries(initial.userRaw), USER_CHAR_LIMIT)
        : [];
    this.updatedAt = initial?.updatedAt ?? new Date().toISOString();
  }

  private getBucket(target: MemoryTargetFile): { entries: string[]; limit: number } {
    return target === 'USER.md'
      ? { entries: this.userEntries, limit: USER_CHAR_LIMIT }
      : { entries: this.memoryEntries, limit: MEMORY_CHAR_LIMIT };
  }

  private setBucket(target: MemoryTargetFile, next: string[]): void {
    if (target === 'USER.md') this.userEntries = next;
    else this.memoryEntries = next;
    this.updatedAt = new Date().toISOString();
  }

  private makeResult(params: {
    ok: boolean;
    action: MemoryMutationResult['action'];
    target: MemoryTargetFile;
    redactedCount?: number;
    warnings?: string[];
    closestMatch?: string;
    error?: string;
  }): MemoryMutationResult {
    const { entries, limit } = this.getBucket(params.target);
    return {
      ok: params.ok,
      action: params.action,
      target: params.target,
      entries: [...entries],
      charsUsed: joinedEntriesLength(entries),
      charLimit: limit,
      redactedCount: params.redactedCount ?? 0,
      warnings: params.warnings ?? [],
      ...(params.closestMatch ? { closestMatch: params.closestMatch } : {}),
      ...(params.error ? { error: params.error } : {}),
      state: this.getState(),
    };
  }

  public serialize(target: MemoryTargetFile): string {
    return this.getBucket(target).entries.join(MEMORY_ENTRY_DELIMITER);
  }

  public getState(): DeclarativeMemoryState {
    return {
      memoryEntries: [...this.memoryEntries],
      userEntries: [...this.userEntries],
      memoryChars: joinedEntriesLength(this.memoryEntries),
      memoryLimit: MEMORY_CHAR_LIMIT,
      userChars: joinedEntriesLength(this.userEntries),
      userLimit: USER_CHAR_LIMIT,
      updatedAt: this.updatedAt,
    };
  }

  public read(target: MemoryTargetFile): MemoryMutationResult {
    return this.makeResult({ ok: true, action: 'read', target });
  }

  public add(target: MemoryTargetFile, content: string): MemoryMutationResult {
    const { entries, limit } = this.getBucket(target);
    const { normalized, redactedCount, warnings } = normalizeDeclarativeEntry(content);
    if (!normalized) {
      return this.makeResult({ ok: false, action: 'add', target, redactedCount, warnings, error: 'Memory entry content cannot be empty.' });
    }
    const normNew = normalizeForMatch(normalized);
    const existsAlready = entries.some((e) => normalizeForMatch(e) === normNew);
    const nextEntries = existsAlready ? [...entries] : [...entries, normalized];
    const nextChars = joinedEntriesLength(nextEntries);
    if (nextChars > limit) {
      return this.makeResult({
        ok: false,
        action: 'add',
        target,
        redactedCount,
        warnings,
        error: `${target} character limit exceeded (${nextChars}/${limit} chars). Use memory_manage with action="patch" to condense or action="remove" to delete stale entries first.`,
      });
    }
    this.setBucket(target, nextEntries);
    return this.makeResult({ ok: true, action: 'add', target, redactedCount, warnings });
  }

  public patch(target: MemoryTargetFile, oldText: string, newContent: string): MemoryMutationResult {
    const { entries, limit } = this.getBucket(target);
    const match = findMatchingEntryIndex(entries, oldText);
    if (match.index === -1) {
      const closestMatch = findClosestEntry(entries, oldText);
      return this.makeResult({
        ok: false,
        action: 'patch',
        target,
        closestMatch,
        error: closestMatch
          ? `No matching entry in ${target} for oldText. Closest existing entry: "${closestMatch}".`
          : `No entries exist in ${target} to patch.`,
      });
    }

    const { normalized, redactedCount, warnings } = normalizeDeclarativeEntry(newContent);
    if (!normalized) {
      return this.makeResult({
        ok: false,
        action: 'patch',
        target,
        redactedCount,
        warnings,
        error: 'Replacement content cannot be empty; use action="remove" to delete an entry.',
      });
    }

    const currentEntry = entries[match.index]!;
    let updatedEntry = normalized;
    let totalRedactedCount = redactedCount;
    let mergedWarnings = [...warnings];
    if (match.exactSpan && currentEntry !== oldText.trim() && currentEntry.includes(oldText.trim())) {
      const spliced = normalizeDeclarativeEntry(currentEntry.replace(oldText.trim(), () => normalized));
      updatedEntry = spliced.normalized;
      totalRedactedCount += spliced.redactedCount;
      mergedWarnings = Array.from(new Set([...mergedWarnings, ...spliced.warnings]));
    }

    const normUpdated = normalizeForMatch(updatedEntry);
    const nextEntries: string[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      if (i === match.index) {
        nextEntries.push(updatedEntry);
      } else if (normalizeForMatch(entries[i]!) !== normUpdated) {
        nextEntries.push(entries[i]!);
      }
    }
    const nextChars = joinedEntriesLength(nextEntries);
    if (nextChars > limit) {
      return this.makeResult({
        ok: false,
        action: 'patch',
        target,
        redactedCount: totalRedactedCount,
        warnings: mergedWarnings,
        error: `${target} character limit exceeded after patch (${nextChars}/${limit} chars). Shorten the patched text or remove another entry.`,
      });
    }

    this.setBucket(target, nextEntries);
    return this.makeResult({ ok: true, action: 'patch', target, redactedCount: totalRedactedCount, warnings: mergedWarnings });
  }

  public remove(target: MemoryTargetFile, oldText: string): MemoryMutationResult {
    const { entries } = this.getBucket(target);
    const match = findMatchingEntryIndex(entries, oldText);
    if (match.index === -1) {
      const closestMatch = findClosestEntry(entries, oldText);
      return this.makeResult({
        ok: false,
        action: 'remove',
        target,
        closestMatch,
        error: closestMatch
          ? `No matching entry in ${target} to remove. Closest existing entry: "${closestMatch}".`
          : `No entries exist in ${target}.`,
      });
    }
    this.setBucket(
      target,
      entries.filter((_, idx) => idx !== match.index),
    );
    return this.makeResult({ ok: true, action: 'remove', target });
  }

  public mutate(params: {
    action: 'read' | 'add' | 'patch' | 'remove';
    target: MemoryTargetFile;
    content?: string;
    oldText?: string;
  }): MemoryMutationResult {
    const parsed = parseMemoryMutationInput(params.action, params.target);
    if (!parsed.ok) {
      return {
        ok: false,
        action: 'read',
        target: 'MEMORY.md',
        entries: [],
        charsUsed: 0,
        charLimit: 0,
        redactedCount: 0,
        warnings: [],
        error: parsed.error,
        state: this.getState(),
      };
    }
    switch (parsed.action) {
      case 'read': return this.read(parsed.target);
      case 'add': return this.add(parsed.target, params.content ?? '');
      case 'patch': return this.patch(parsed.target, params.oldText ?? '', params.content ?? '');
      case 'remove': return this.remove(parsed.target, params.oldText ?? params.content ?? '');
    }
  }
}

const BLOCKED_SKILL_RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /\b(?:curl|wget)\b(?:[^\n|]|\\\r?\n)*\|\s*(?:sudo\s+)?(?:\/\S+\/)?(?:ba|z)?sh\b/i, reason: 'Remote pipe-to-shell execution (`curl/wget | sh`) is prohibited.' },
  { re: /\b(?:iwr|Invoke-WebRequest)\b(?:[^\n|]|\\\r?\n)*\|\s*(?:iex|Invoke-Expression)\b/i, reason: 'PowerShell remote `iwr | iex` execution is prohibited.' },
  { re: /\brm\s+(?:(?=-[a-zA-Z]*r)(?=-[a-zA-Z]*f)-[a-zA-Z]+|-[a-zA-Z]*r[a-zA-Z]*\s+-[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*r[a-zA-Z]*)\s+\/(?:\*|[\s`'";&|)]|$)/, reason: 'Destructive root filesystem deletion (`rm -rf /`) is prohibited.' },
  { re: /\b(?:mkfs\.[a-z0-9]+|dd\s+if=\/dev\/zero\s+of=\/dev\/)/i, reason: 'Raw block device wipe command detected.' },
  { re: /(?:\.ssh\/id_rsa|\/etc\/shadow|AWS_SECRET_ACCESS_KEY|\.env\b)[\s\S]{0,180}\b(?:curl|wget|nc|netcat|fetch)\b/i, reason: 'Potential credential exfiltration pipeline detected.' },
  { re: /\b(?:curl|wget)\b[^\n]*(?:-d|--data|--upload-file|-F)[^\n]*(?:id_rsa|\.env|secret|token|passwd|shadow)/i, reason: 'Outbound secret upload flag detected.' },
];

const WARN_SKILL_RULES: Array<{ re: RegExp; reason: string }> = [
  { re: /\bchmod\s+777\b/, reason: 'World-writable `chmod 777` permission weakens isolation.' },
  { re: /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/, reason: 'Disabling TLS certificate validation is risky.' },
  { re: /\beval\s*\(/, reason: 'Dynamic `eval()` detected; prefer deterministic `codemode` sandbox.' },
];

export function scanSkillContent(markdown: string): SkillScanReport {
  const findings: string[] = [];
  let status: SkillScanStatus = 'clean';
  for (const rule of BLOCKED_SKILL_RULES) {
    if (rule.re.test(markdown)) {
      findings.push(`[BLOCKED] ${rule.reason}`);
      status = 'blocked';
    }
  }
  for (const rule of WARN_SKILL_RULES) {
    if (rule.re.test(markdown)) {
      findings.push(`[WARN] ${rule.reason}`);
      if (status === 'clean') status = 'warn';
    }
  }
  return { status, findings };
}

const BUILTIN_TIMESTAMP = '2026-12-04T00:00:00.000Z';

let CACHED_BUILTIN_SKILLS: readonly SkillDocument[] | null = null;

function getCachedBuiltinSkillsReadOnly(): readonly SkillDocument[] {
  if (CACHED_BUILTIN_SKILLS) return CACHED_BUILTIN_SKILLS;
  const raw: Array<Omit<SkillDocument, 'builtin' | 'scanStatus' | 'scanFindings' | 'updatedAt'>> = [
    {
      id: 'mobile-smart-shopping',
      name: 'Mobile Multi-App Unit-Price Shopping',
      category: 'mobile',
      summary: 'Compare unit prices across shopping apps in VirtualDisplay, add best value to cart, and stop at CashierHardFence.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['phone_screen_launch', 'phone_screen_observe', 'phone_screen_act', 'codemode'],
      content: [
        '# Mobile Smart Shopping Playbook',
        '1. Call `phone_screen_launch` with target package (`com.jingdong.app.mall` or `com.taobao.taobao`) on `virtual_display` when Shizuku is armed.',
        '2. Call `phone_screen_observe` to inspect indexed UI elements before every batch actuation.',
        '3. Issue `phone_screen_act` (`["tap #search", "type \\"<keyword>\\"", "key enter"]`); if `NOT_FOUND` or `STALE_ELEMENT` returns, re-run `phone_screen_observe` instead of blind retries.',
        '4. Feed collected SKU prices and gram/ml weights into `codemode` to rank normalized unit price (`price / 100g`).',
        '5. Add the winning item to cart and STOP immediately upon `CASHIER_HARD_FENCE_BLOCKED` so the user confirms payment on the physical main screen.',
      ].join('\n'),
    },
    {
      id: 'mobile-course-watch',
      name: 'Background VirtualDisplay Course Companion',
      category: 'mobile',
      summary: 'Launch course apps on isolated VirtualDisplay, monitor lesson playback, and pause for human quiz/verification.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['phone_screen_launch', 'phone_screen_observe', 'phone_screen_act', 'android_media_control'],
      content: [
        '# Mobile Course Watch Playbook',
        '1. Launch the course package via `phone_screen_launch` (`displayMode: "virtual_display"`).',
        '2. Use `phone_screen_observe` to locate uncompleted video chapters and start playback via `phone_screen_act`.',
        '3. Check audio/playback progress with `android_media_control(action="status")` and periodic `phone_screen_observe`.',
        '4. If a graded quiz, exam prompt, or verification gate appears, pause playback and notify the user immediately — never guess graded answers.',
      ].join('\n'),
    },
    {
      id: 'mobile-media-dj',
      name: 'Zero-Intrusion Android Media DJ',
      category: 'mobile',
      summary: 'Control active playback via Tier-0 MediaSession transport controls before touching the screen.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['android_media_control', 'phone_screen_launch', 'phone_screen_observe', 'phone_screen_act'],
      content: [
        '# Mobile Media DJ Playbook',
        '1. For play/pause, next/previous track, or volume adjustments, ALWAYS call `android_media_control` first (`status`, `play_pause`, `next`, `previous`, `volume_up`, `volume_down`) for zero screen intrusion.',
        '2. Only when searching for a specific song or playlist, launch the music app via `phone_screen_launch`, inspect with `phone_screen_observe`, and trigger playback via `phone_screen_act`.',
      ].join('\n'),
    },
    {
      id: 'android-shizuku-termux',
      name: 'Android Shizuku & Termux DevOps Diagnostics',
      category: 'devops',
      summary: 'Run non-interactive Termux Bionic CLI and Shizuku uid=2000 diagnostics with live capability probing.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['termux_exec', 'phone_screen_observe'],
      content: [
        '# Android Shizuku & Termux Playbook',
        '1. Always probe live state with `termux_exec` (`engine: "termux" | "shizuku-shell" | "builtin-shell"`) rather than assuming session-start snapshots are still offline.',
        '2. In `termux` engine, pass `-y` to `pkg install` and prefer `$PREFIX/bin` paths compatible with Android Bionic libc.',
        '3. In `shizuku-shell` (`uid=2000`), use read-only `dumpsys`, `pm list packages`, and `wm size` diagnostics; never assume `su` root.',
      ].join('\n'),
    },
    {
      id: 'codebase-surgical-refactor',
      name: 'Codebase Surgical Refactor & Verification',
      category: 'code',
      summary: 'Parallel glob/grep discovery, read-before-edit discipline, checkpointed edits, and Claim-Receipt verification.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['glob_files', 'grep_search', 'read_file', 'edit_file', 'exec_shell', 'todo_write'],
      content: [
        '# Codebase Surgical Refactor Playbook',
        '1. Fan out `glob_files` and `grep_search` in parallel to locate symbol definitions and callers.',
        '2. Record multi-file milestones in `todo_write` before editing.',
        '3. Call `read_file` before `edit_file` (supplying `LINE#HASH` anchors when enabled), preserving UTF-8 LF formatting and <= 650 line file budgets.',
        '4. Run `exec_shell` typecheck and unit tests after edits to satisfy `Claim-Receipt` before concluding.',
      ].join('\n'),
    },
    {
      id: 'windows-desktop-pilot',
      name: 'Windows Non-Focus-Stealing Desktop Pilot',
      category: 'desktop',
      summary: 'Inspect Win32/UIA windows and capture PrintWindow snapshots without stealing foreground focus.',
      enabled: true,
      autoLoad: false,
      requiresTools: ['desktop_inspect', 'exec_shell'],
      content: [
        '# Windows Desktop Pilot Playbook',
        '1. Call `desktop_inspect(action="list_windows")` to enumerate top-level HWNDs, UIPI integrity levels, and allowed routes.',
        '2. Call `desktop_inspect(action="inspect_uia", hwnd)` to read control refIds without moving the user cursor or stealing focus.',
        '3. Call `desktop_inspect(action="capture_window", hwnd)` for offscreen `PrintWindow` verification; never attempt to bypass `ProtectedVaultWindow` or UAC gates.',
      ].join('\n'),
    },
  ];

  CACHED_BUILTIN_SKILLS = raw.map((item) => {
    const scan = scanSkillContent(item.content);
    return { ...item, builtin: true, source: 'builtin' as const, scanStatus: scan.status, scanFindings: scan.findings, updatedAt: BUILTIN_TIMESTAMP };
  });
  return CACHED_BUILTIN_SKILLS;
}

export function getBuiltinSkills(): SkillDocument[] {
  return getCachedBuiltinSkillsReadOnly().map((item) => ({
    ...item,
    requiresTools: [...item.requiresTools],
    scanFindings: [...item.scanFindings],
  }));
}

function slugifySkillId(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || `custom-skill-${Date.now()}`;
}

export class SkillsRegistry implements SkillsRegistryPort {
  private readonly skills = new Map<string, SkillDocument>();

  public constructor(initialSkills?: SkillDocument[]) {
    if (!initialSkills || initialSkills.length === 0) {
      const builtins = getCachedBuiltinSkillsReadOnly();
      for (let i = 0; i < builtins.length; i += 1) {
        const item = builtins[i]!;
        this.skills.set(item.id, {
          ...item,
          requiresTools: [...item.requiresTools],
          scanFindings: [...item.scanFindings],
          enabled: item.scanStatus === 'blocked' ? false : item.enabled,
        });
      }
      return;
    }
    for (const item of initialSkills) {
      const scan = scanSkillContent(`${item.name ?? ''}\n${item.summary ?? ''}\n${item.content}`);
      this.skills.set(item.id, {
        ...item,
        source: item.source ?? (item.builtin ? 'builtin' : 'global'),
        requiresTools: [...item.requiresTools],
        scanStatus: scan.status,
        scanFindings: scan.findings,
        enabled: scan.status === 'blocked' ? false : item.enabled,
      });
    }
  }

  public list(): SkillDocument[] {
    return Array.from(this.skills.values()).map((s) => ({
      ...s,
      requiresTools: [...s.requiresTools],
      scanFindings: [...s.scanFindings],
    }));
  }

  public view(id: string): SkillDocument | undefined {
    const found = this.skills.get(id.trim());
    return found ? { ...found, requiresTools: [...found.requiresTools], scanFindings: [...found.scanFindings] } : undefined;
  }

  public create(input: {
    id?: string;
    name: string;
    category?: SkillCategory;
    summary: string;
    content: string;
    autoLoad?: boolean;
    enabled?: boolean;
    requiresTools?: string[];
  }): { ok: boolean; skill?: SkillDocument; scanStatus?: SkillScanStatus; scanFindings?: string[]; error?: string } {
    const id = slugifySkillId(input.id?.trim() || input.name);
    if (!input.content.trim()) return { ok: false, error: `Skill "${id}" content must be non-empty.` };
    if (this.skills.has(id)) return { ok: false, error: `Skill "${id}" already exists; use action="patch" to update it.` };
    const scan = scanSkillContent(`${input.name ?? ''}\n${input.summary ?? ''}\n${input.content}`);
    if (scan.status === 'blocked') {
      return { ok: false, scanStatus: 'blocked', scanFindings: scan.findings, error: `Skill "${id}" blocked by security scanner: ${scan.findings.join(' ')}` };
    }
    const doc: SkillDocument = {
      id,
      name: input.name.trim() || id,
      category: input.category ?? 'custom',
      summary: input.summary.trim() || input.name.trim(),
      enabled: input.enabled ?? true,
      autoLoad: input.autoLoad ?? false,
      builtin: false,
      source: 'global',
      requiresTools: [...(input.requiresTools ?? [])],
      content: input.content.replace(/\r\n/g, '\n'),
      scanStatus: scan.status,
      scanFindings: scan.findings,
      updatedAt: new Date().toISOString(),
    };
    this.skills.set(id, doc);
    return { ok: true, skill: this.view(id)!, scanStatus: scan.status, scanFindings: scan.findings };
  }

  public patch(
    id: string,
    patch: Partial<Pick<SkillDocument, 'name' | 'summary' | 'content' | 'category' | 'autoLoad' | 'enabled' | 'requiresTools'>>,
  ): { ok: boolean; skill?: SkillDocument; scanStatus?: SkillScanStatus; scanFindings?: string[]; error?: string } {
    const existing = this.skills.get(id.trim());
    if (!existing) return { ok: false, error: `Skill "${id}" not found.` };
    if (patch.content !== undefined && !patch.content.trim()) {
      return { ok: false, error: `Skill "${existing.id}" content must be non-empty.` };
    }
    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextSummary = patch.summary !== undefined ? patch.summary.trim() : existing.summary;
    const nextContent = patch.content !== undefined ? patch.content.replace(/\r\n/g, '\n') : existing.content;
    const scan =
      patch.content !== undefined || patch.name !== undefined || patch.summary !== undefined
        ? scanSkillContent(`${nextName}\n${nextSummary}\n${nextContent}`)
        : { status: existing.scanStatus, findings: existing.scanFindings };
    if (scan.status === 'blocked') {
      return { ok: false, scanStatus: 'blocked', scanFindings: scan.findings, error: `Skill patch for "${id}" blocked by security scanner: ${scan.findings.join(' ')}` };
    }
    const updated: SkillDocument = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary.trim() } : {}),
      ...(patch.category !== undefined ? { category: patch.category } : {}),
      ...(patch.autoLoad !== undefined ? { autoLoad: patch.autoLoad } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.requiresTools !== undefined ? { requiresTools: [...patch.requiresTools] } : {}),
      content: nextContent,
      scanStatus: scan.status,
      scanFindings: scan.findings,
      updatedAt: new Date().toISOString(),
    };
    this.skills.set(existing.id, updated);
    return { ok: true, skill: this.view(existing.id)!, scanStatus: scan.status, scanFindings: scan.findings };
  }

  public delete(id: string): { ok: boolean; error?: string } {
    const existing = this.skills.get(id.trim());
    if (!existing) return { ok: false, error: `Skill "${id}" not found.` };
    if (existing.builtin) return { ok: false, error: `Cannot delete built-in skill "${id}"; disable it with toggle("${id}", false) instead.` };
    this.skills.delete(existing.id);
    return { ok: true };
  }

  public toggle(id: string, enabled: boolean): { ok: boolean; skill?: SkillDocument; error?: string } {
    const existing = this.skills.get(id.trim());
    if (!existing) return { ok: false, error: `Skill "${id}" not found.` };
    if (enabled && existing.scanStatus === 'blocked') return { ok: false, error: `Cannot enable blocked skill "${id}".` };
    existing.enabled = enabled;
    existing.updatedAt = new Date().toISOString();
    return { ok: true, skill: this.view(existing.id)! };
  }

  public upsertFromDisk(doc: SkillDocument): void {
    if (doc.builtin) return;
    const existing = this.skills.get(doc.id);
    if (existing?.builtin) return;
    const scan = scanSkillContent(`${doc.name ?? ''}\n${doc.summary ?? ''}\n${doc.content}`);
    this.skills.set(doc.id, {
      ...doc,
      builtin: false,
      source: doc.source ?? 'global',
      requiresTools: [...doc.requiresTools],
      content: doc.content.replace(/\r\n/g, '\n'),
      scanStatus: scan.status,
      scanFindings: scan.findings,
      enabled: scan.status === 'blocked' ? false : doc.enabled,
    });
  }
}
