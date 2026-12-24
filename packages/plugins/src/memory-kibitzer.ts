import type { KibitzerMemoryEvaluation } from '@osmat/protocol';

export const DEFAULT_PINNED_MEMORY_COMMIT = 'git:9c4e2a1f';
export const DEFAULT_INJECTED_MEMORY_LINES = 120;
export const MAX_KIBITZER_MEMORY_LINES = 200;

const SECOND_PERSON_EN_RE = /\b(you(?:['’](?:re|ve|ll|d))?|your|yours|yourself)\b/i;
const SECOND_PERSON_ZH_RE = /(请你|你必须|你需要|你的|你要|你应该|你可以|你不能|你别|你最好)/;
const IMPERATIVE_EN_RE = /\b(must|always|never|do not|don't|execute|run command)\b/i;
const IMPERATIVE_ZH_RE = /(?:^|[\n\r]|[,，;；。!！]\s*|^[-*•\d.)\s]+)(必须|严禁|禁止|立即执行|务必|切勿)/m;

export interface EvaluateKibitzerMemoryNudgeParams {
  nudgeText: string;
  pinnedCommitSha?: string;
  injectedLinesCount?: number;
  mutatesHumanRule?: boolean;
}

const IMPERATIVE_ZH_MUST_RE = /(^|[\n\r]|[,，;；。!！]\s*|^[-*•\d.)\s]+)(?:必须|务必)\s*/gm;
const IMPERATIVE_ZH_FORBID_RE = /(^|[\n\r]|[,，;；。!！]\s*|^[-*•\d.)\s]+)(?:严禁|禁止|切勿)\s*/gm;
const IMPERATIVE_ZH_EXEC_RE = /(^|[\n\r]|[,，;；。!！]\s*|^[-*•\d.)\s]+)立即执行\s*/gm;
const PUNCTUATION_ONLY_RE = /^[\s,，:：;；。!！.?\-_*•]+$/;

function rewriteToDeclarativeNote(rawText: string): string {
  const cleaned = rawText
    .trim()
    .replace(/请你|你必须|你需要|你要|你应该|你可以|你最好/g, '')
    .replace(/你不能|你别/g, '既定边界避免')
    .replace(/你的/g, '当前工作区的')
    .replace(IMPERATIVE_ZH_MUST_RE, '$1过往实践通常')
    .replace(IMPERATIVE_ZH_FORBID_RE, '$1既定边界避免')
    .replace(IMPERATIVE_ZH_EXEC_RE, '$1过往排障曾调用')
    .replace(/\bdo not\b|\bdon't\b|\bnever\b/gi, 'historically avoided')
    .replace(/\bmust\b|\balways\b/gi, 'historically observed to')
    .replace(/\brun command\b|\bexecute\b/gi, 'invoked')
    .replace(/\byou['’]re\b/gi, 'prior sessions are')
    .replace(/\byou['’]ve\b/gi, 'prior sessions have')
    .replace(/\byou['’]ll\b/gi, 'prior sessions will')
    .replace(/\byou['’]d\b/gi, 'prior sessions would')
    .replace(/\byourself\b/gi, 'the workspace')
    .replace(/\byours\b/gi, 'the workspace')
    .replace(/\byour\b/gi, 'the workspace')
    .replace(/\byou\b/gi, 'prior sessions')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[,，:：;；。!！\s]+/, '')
    .trim();

  const body = cleaned && !PUNCTUATION_ONLY_RE.test(cleaned) ? cleaned : '过往会话观察到的客观工程事实。';
  return body.startsWith('历史笔记记录：') ? body : `历史笔记记录：${body}`;
}

/**
 * Evaluates a read-only Kibitzer memory sidecar note before injection:
 * 1. Blocks any mutation of human-authored rules (`AGENTS.md` / `CLAUDE.md`).
 * 2. Enforces the hard <= 200 line cap to prevent context bloat.
 * 3. Rejects empty or whitespace-only notes.
 * 4. Rejects second-person address ("you/your/请你/你必须") so notes never impersonate the user.
 * 5. Rejects imperative commands ("must/never/必须/严禁") in favor of neutral declarative facts.
 * 6. Pins memory snapshot commit SHA for the session to preserve prompt cache prefixes.
 */
export function evaluateKibitzerMemoryNudge(params: {
  nudgeText: string;
  pinnedCommitSha?: string;
  injectedLinesCount?: number;
  mutatesHumanRule?: boolean;
}): KibitzerMemoryEvaluation {
  const pinnedCommitSha = params.pinnedCommitSha?.trim() || DEFAULT_PINNED_MEMORY_COMMIT;
  const trimmedNudge = (params.nudgeText ?? '').trim();
  const nudgeOwnLines = trimmedNudge ? trimmedNudge.split(/\r?\n/).length : 0;
  const hasExplicitInjectedLines = params.injectedLinesCount !== undefined && Number.isFinite(params.injectedLinesCount);
  const injectedLinesCount = hasExplicitInjectedLines
    ? Math.max(0, Math.trunc(params.injectedLinesCount!))
    : Math.max(DEFAULT_INJECTED_MEMORY_LINES, nudgeOwnLines);
  const within200LineCap = hasExplicitInjectedLines
    ? injectedLinesCount + nudgeOwnLines <= MAX_KIBITZER_MEMORY_LINES
    : injectedLinesCount <= MAX_KIBITZER_MEMORY_LINES && nudgeOwnLines <= MAX_KIBITZER_MEMORY_LINES;

  if (params.mutatesHumanRule === true) {
    return {
      accepted: false,
      pinnedCommitSha,
      promptCachePreserved: true,
      injectedLinesCount,
      within200LineCap,
      humanRuleImmutable: true,
      rejectionReason: 'human_agreement_mutation_blocked',
    };
  }

  if (!within200LineCap) {
    return {
      accepted: false,
      pinnedCommitSha,
      promptCachePreserved: true,
      injectedLinesCount,
      within200LineCap: false,
      humanRuleImmutable: true,
      rejectionReason: 'exceeds_200_line_cap',
    };
  }

  if (!trimmedNudge) {
    return {
      accepted: false,
      pinnedCommitSha,
      promptCachePreserved: true,
      injectedLinesCount,
      within200LineCap: true,
      humanRuleImmutable: true,
      rejectionReason: 'empty_nudge_text',
    };
  }

  if (SECOND_PERSON_EN_RE.test(trimmedNudge) || SECOND_PERSON_ZH_RE.test(trimmedNudge)) {
    return {
      accepted: false,
      pinnedCommitSha,
      promptCachePreserved: true,
      injectedLinesCount,
      within200LineCap: true,
      humanRuleImmutable: true,
      rejectionReason: 'second_person_address_detected',
      rewrittenSuggestion: rewriteToDeclarativeNote(trimmedNudge),
    };
  }

  if (IMPERATIVE_EN_RE.test(trimmedNudge) || IMPERATIVE_ZH_RE.test(trimmedNudge)) {
    return {
      accepted: false,
      pinnedCommitSha,
      promptCachePreserved: true,
      injectedLinesCount,
      within200LineCap: true,
      humanRuleImmutable: true,
      rejectionReason: 'imperative_command_detected',
      rewrittenSuggestion: rewriteToDeclarativeNote(trimmedNudge),
    };
  }

  return {
    accepted: true,
    pinnedCommitSha,
    promptCachePreserved: true,
    injectedLinesCount,
    within200LineCap: true,
    humanRuleImmutable: true,
  };
}
