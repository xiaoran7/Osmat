import type { SessionTreeEntry } from '@osmat/protocol';
import { isGuardNudgeEntry, isManualCompactMetaEntry } from './agent-loop-helpers.js';
import { compactSingleLine, selectRecentWholeItems } from './checkpoint-extractor.js';

/**
 * Deterministic carryover of standing user rules and work identifiers across compactions.
 * The approach (code finds the one-line mentions a summary drops) follows Alma (MIT)
 * `postmortem/357` and `postmortem/358`; this is an independent implementation without model calls.
 * Browser & Node isomorphic TypeScript ESM (zero `node:*` or DOM imports).
 * Author: Tanner
 */

const MAX_RULE_ITEMS = 12;
const MAX_RULE_CHARS = 1400;
const MAX_RULE_LENGTH = 200;
const MAX_IDENTIFIER_ITEMS = 16;
const MAX_IDENTIFIER_CHARS = 1200;
const MAX_IDENTIFIER_LENGTH = 160;

// Permissions are kept next to prohibitions so a later "现在可以合并了" can supersede an earlier ban.
const RULE_CUE_ZH = /不要|不许|不允许|不能|不准|不得|不用|不必|无需|禁止|严禁|只能|只许|只允许|必须|务必|一定要|始终|每次都|以后都|千万|(?:^|[，,；;、\s])(?:请)?别(?!人|的|处|名)|现在可以|允许|可以[^，,]{0,20}了/;
const RULE_CUE_EN = /\b(?:never|always|must|do not|don't|only|make sure|avoid|no longer|you may|you can now|allowed to)\b/i;
const QUESTION_END = /(?:[?？]|吗|呢)[\s。.!！]*$/;
const CODE_FENCE = /```[\s\S]*?(?:```|$)/g;

const hasRuleCue = (text: string): boolean => RULE_CUE_ZH.test(text) || RULE_CUE_EN.test(text);

export function extractUserRules(text: string): string[] {
  const rules: string[] = [];
  for (const rawLine of text.replace(CODE_FENCE, '\n').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('>')) continue;
    const parts = line.length <= MAX_RULE_LENGTH && !QUESTION_END.test(line)
      ? [line]
      : line.split(/(?<=[。！？!?；;])|(?<=\.)\s+/);
    for (const part of parts) {
      const rule = part.replace(/^(?:[-*•]|\d+[.)、])\s*/, '').trim();
      if (!rule || !hasRuleCue(rule)) continue;
      if (!QUESTION_END.test(rule)) {
        rules.push(compactSingleLine(rule, MAX_RULE_LENGTH));
        continue;
      }
      for (const clause of rule.split(/[，,]/)) {
        const clean = clause.trim();
        if (!clean || QUESTION_END.test(clean) || !hasRuleCue(clean)) continue;
        rules.push(compactSingleLine(clean, MAX_RULE_LENGTH));
      }
    }
  }
  return rules;
}

const CODE_SPAN = /`([^`\n]+)`/g;
const BARE_URL = /https?:\/\/[^\s`'"<>()[\]，。；：、（）」]+/g;

function looksLikeIdentifier(value: string): boolean {
  if (value.length < 3 || value.length > MAX_IDENTIFIER_LENGTH || /\s/.test(value)) return false;
  return /[/\\:]/.test(value)
    || /^(?=[0-9a-f]*\d)[0-9a-f]{7,40}$/i.test(value)
    || /\d{3,}/.test(value)
    || /^[A-Za-z0-9]+(?:[-_.][A-Za-z0-9]+)+$/.test(value);
}

export function extractIdentifiers(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const candidates = [
      ...[...line.matchAll(CODE_SPAN)].map((match) => ({ at: match.index, value: match[1]!.trim() })),
      ...[...line.matchAll(BARE_URL)].map((match) => ({ at: match.index, value: match[0].replace(/[.,;:!?]+$/, '') })),
    ].sort((a, b) => a.at - b.at);
    for (const { value } of candidates) if (looksLikeIdentifier(value)) found.push(value);
  }
  return found;
}

function keepLatestMentions(items: string[], maxItems: number, maxChars: number): string[] {
  const latest = [...new Set(items.slice().reverse())].reverse();
  return selectRecentWholeItems(latest, maxItems, maxChars);
}

export interface CompactionCarryover {
  userRules: string[];
  identifiers: string[];
}

export function collectCompactionCarryover(params: {
  oldEntries: SessionTreeEntry[];
  prior?: { userRules?: string[]; identifiers?: string[] };
  knownFiles: Iterable<string>;
}): CompactionCarryover {
  const userRules = [...(params.prior?.userRules ?? [])];
  const identifiers = [...(params.prior?.identifiers ?? [])];
  for (const entry of params.oldEntries) {
    if (isManualCompactMetaEntry(entry) || isGuardNudgeEntry(entry)) continue;
    if (entry.kind !== 'user' && entry.kind !== 'assistant') continue;
    const content = entry.content ?? '';
    if (entry.kind === 'user') userRules.push(...extractUserRules(content));
    identifiers.push(...extractIdentifiers(content));
  }
  const rules = keepLatestMentions(userRules, MAX_RULE_ITEMS, MAX_RULE_CHARS);
  const known = new Set(params.knownFiles);
  return {
    userRules: rules,
    identifiers: keepLatestMentions(
      identifiers.filter((value) => !known.has(value) && !rules.some((rule) => rule.includes(value))),
      MAX_IDENTIFIER_ITEMS,
      MAX_IDENTIFIER_CHARS,
    ),
  };
}
