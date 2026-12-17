const FENCED_CODE_SEGMENT_RE =
  /(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g;
const THINKING_BLOCK_GLOBAL_RE = /<(thinking|thought)>([\s\S]*?)(?:<\/\1>|$)/gi;

/**
 * Extracts <thinking> or <thought> blocks outside fenced Markdown code blocks
 * for CDS ThinkingAccordion, supporting multiple blocks across a turn.
 */
export function splitThinkingContent(
  content: string,
  isStreaming = false,
): {
  thinking: string | null;
  cleanText: string;
  isThinkingLive: boolean;
} {
  const collected: string[] = [];
  let isThinkingLive = false;
  let cleanBuffer = "";
  let cursor = 0;

  const extractProse = (prose: string) => {
    THINKING_BLOCK_GLOBAL_RE.lastIndex = 0;
    let lastPos = 0;
    let match: RegExpExecArray | null;
    while ((match = THINKING_BLOCK_GLOBAL_RE.exec(prose)) !== null) {
      cleanBuffer += prose.slice(lastPos, match.index);
      const inner = (match[2] ?? "").trim();
      if (inner) collected.push(inner);
      const full = match[0];
      const tag = (match[1] ?? "thinking").toLowerCase();
      if (isStreaming && !new RegExp(`</${tag}>\\s*$`, "i").test(full)) {
        isThinkingLive = true;
      }
      lastPos = match.index + full.length;
    }
    cleanBuffer += prose.slice(lastPos);
  };

  FENCED_CODE_SEGMENT_RE.lastIndex = 0;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = FENCED_CODE_SEGMENT_RE.exec(content)) !== null) {
    extractProse(content.slice(cursor, fenceMatch.index));
    cleanBuffer += fenceMatch[0];
    cursor = fenceMatch.index + fenceMatch[0].length;
  }
  extractProse(content.slice(cursor));

  const thinking = collected.length > 0 ? collected.join("\n\n") : null;
  return {
    thinking,
    cleanText: cleanBuffer.trim(),
    isThinkingLive,
  };
}

const LEADING_THINKING_BLOCK_RE =
  /^\s*<(thinking|thought)>([\s\S]*?)(<\/\1>|$)/i;

/** Keeps any prose after a leading thinking block in its original message. */
export function splitLeadingThinkingContent(content: string): {
  thinking: string;
  answerText: string;
  unclosed: boolean;
} | null {
  const collected: string[] = [];
  let remaining = content;
  let unclosed = false;
  for (
    let match = LEADING_THINKING_BLOCK_RE.exec(remaining);
    match;
    match = LEADING_THINKING_BLOCK_RE.exec(remaining)
  ) {
    const text = (match[2] ?? "").trim();
    if (text) collected.push(text);
    unclosed = !match[3];
    remaining = remaining.slice(match[0].length);
  }
  if (collected.length === 0) return null;
  return {
    thinking: collected.join("\n\n"),
    answerText: remaining.trim(),
    unclosed,
  };
}
