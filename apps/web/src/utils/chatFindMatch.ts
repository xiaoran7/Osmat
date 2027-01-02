/**
 * Shared case-insensitive find-in-chat matcher (`chatFindMatch.ts`).
 * Single source of truth for occurrence counting, hit detection, and `<mark>` highlighting
 * so Unicode case-folding edge cases (e.g. `İ` U+0130 vs `i`, `K` U+212A vs `k`) never
 * diverge between indexed match counts and rendered `<mark class="chat-find-mark">` elements.
 * Author: Tanner
 */

const FIND_REGEX_CACHE = new Map<string, RegExp>();

function getFindRegex(trimmedQuery: string): RegExp {
  let cached = FIND_REGEX_CACHE.get(trimmedQuery);
  if (!cached) {
    const escaped = trimmedQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cached = new RegExp(escaped, 'gi');
    if (FIND_REGEX_CACHE.size >= 16) {
      const oldest = FIND_REGEX_CACHE.keys().next().value;
      if (oldest !== undefined) FIND_REGEX_CACHE.delete(oldest);
    }
    FIND_REGEX_CACHE.set(trimmedQuery, cached);
  }
  return cached;
}

export function forEachChatFindMatch(
  text: string,
  query: string,
  visit: (start: number, end: number) => void,
): void {
  const q = query.trim();
  if (!text || !q) return;
  const re = getFindRegex(q);
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (end <= start) {
      re.lastIndex = start + 1;
      continue;
    }
    visit(start, end);
  }
}

export function countChatFindMatches(text: string, query: string): number {
  let count = 0;
  forEachChatFindMatch(text, query, () => {
    count += 1;
  });
  return count;
}

export function hasChatFindMatch(text: string, query: string): boolean {
  const q = query.trim();
  if (!text || !q) return false;
  const re = getFindRegex(q);
  re.lastIndex = 0;
  return re.test(text);
}

export function mayMatchMarkdown(markdown: string, query: string): boolean {
  return markdown.includes('\\') || query.includes('\n') || query.includes('\r') || hasChatFindMatch(markdown, query);
}
