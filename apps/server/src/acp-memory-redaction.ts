/**
 * Deterministic private-memory redaction formatter for ACP streams and history (`acp-memory-redaction.ts`).
 * Enforces the Osmat memory privacy invariant: private memory bodies (`MEMORY.md`, `USER.md`, and
 * `memory_manage` tool payloads) are never expanded by default; clients receive only memory name,
 * a short summary, and an on-demand view entrypoint.
 * Author: Tanner
 */

const MEMORY_MANAGE_TOOL_RE = /^(?:extra__)?memory_manage(?:__[a-z0-9_-]+)?$/i;
export const DEFAULT_MEMORY_VIEW_ENTRYPOINT = 'GET /v1/memory';

export interface RedactedMemoryEnvelope {
  redacted: true;
  name: string;
  summary: string;
  view: string;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function tryParseJsonRecord(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function isRedactedEnvelopeRecord(parsed: Record<string, unknown>): boolean {
  return (
    parsed.redacted === true &&
    typeof parsed.name === 'string' &&
    typeof parsed.view === 'string'
  );
}

export function isMemoryToolName(toolName: string | undefined): boolean {
  const clean = (toolName ?? '').trim();
  if (!clean) return false;
  return MEMORY_MANAGE_TOOL_RE.test(clean);
}

export function isMemoryBearingPayload(rawText: string | undefined): boolean {
  const parsed = tryParseJsonRecord(rawText);
  if (!parsed || isRedactedEnvelopeRecord(parsed)) return false;
  if (parsed.target === 'MEMORY.md' || parsed.target === 'USER.md') return true;
  if (typeof parsed.memoryMd === 'string' || typeof parsed.userMd === 'string') return true;
  if (Array.isArray(parsed.memories)) return true;
  if (typeof parsed.memoryName === 'string' || typeof parsed.memoryBody === 'string') return true;
  return false;
}

export function isMemoryBearingToolOrPayload(toolName: string | undefined, rawText?: string): boolean {
  return isMemoryToolName(toolName) || isMemoryBearingPayload(rawText);
}

function sanitizeShortLabel(raw: unknown, fallback: string, maxLen: number): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, maxLen) : fallback;
}

export function buildRedactedMemoryEnvelope(
  toolName: string | undefined,
  rawTextOrRecord: string | Record<string, unknown> | undefined,
): RedactedMemoryEnvelope {
  const parsed =
    typeof rawTextOrRecord === 'string'
      ? tryParseJsonRecord(rawTextOrRecord)
      : asRecord(rawTextOrRecord);

  const cleanTool = (toolName ?? '').trim();
  const defaultName =
    cleanTool && !MEMORY_MANAGE_TOOL_RE.test(cleanTool)
      ? sanitizeShortLabel(cleanTool, 'MEMORY.md', 80)
      : 'MEMORY.md';
  const name = sanitizeShortLabel(
    parsed?.target ?? parsed?.memoryName ?? parsed?.name ?? parsed?.title,
    defaultName,
    80,
  );

  let summary = '';
  if (typeof parsed?.summary === 'string' && parsed.summary.trim()) {
    summary = sanitizeShortLabel(parsed.summary, 'Private memory redacted', 120);
  } else if (Array.isArray(parsed?.memories)) {
    summary = `Private memory (${parsed.memories.length} items, body redacted)`;
  } else {
    const action = typeof parsed?.action === 'string' ? parsed.action.trim() : '';
    const count =
      typeof parsed?.count === 'number' && Number.isFinite(parsed.count)
        ? parsed.count
        : Array.isArray(parsed?.entries)
          ? parsed.entries.length
          : undefined;
    const statusLabel = parsed?.ok === false ? 'failed' : 'ok';
    if (action && count !== undefined) {
      summary = `Private memory ${action} (${statusLabel}, ${count} entries, body redacted)`;
    } else if (action) {
      summary = `Private memory ${action} (${statusLabel}, body redacted)`;
    } else if (count !== undefined) {
      summary = `Private memory (${count} entries, body redacted)`;
    } else {
      summary = 'Private memory output redacted by default';
    }
  }

  const view =
    typeof parsed?.view === 'string' && parsed.view.trim()
      ? sanitizeShortLabel(parsed.view, DEFAULT_MEMORY_VIEW_ENTRYPOINT, 160)
      : DEFAULT_MEMORY_VIEW_ENTRYPOINT;

  return { redacted: true, name, summary, view };
}

export function formatToolContentForAcp(
  toolName: string | undefined,
  rawText: string | undefined,
): string {
  const text = typeof rawText === 'string' ? rawText : '';
  const parsed = tryParseJsonRecord(text);
  if (parsed && isRedactedEnvelopeRecord(parsed)) return text;
  if (!isMemoryBearingToolOrPayload(toolName, text)) return text;
  return JSON.stringify(buildRedactedMemoryEnvelope(toolName, parsed ?? text));
}

export function redactMemoryToolInput(
  toolName: string | undefined,
  input: unknown,
): unknown {
  const rec = asRecord(input);
  if (!isMemoryToolName(toolName) && !(rec && (rec.target === 'MEMORY.md' || rec.target === 'USER.md'))) {
    return input;
  }
  return buildRedactedMemoryEnvelope(toolName, rec ?? undefined);
}
